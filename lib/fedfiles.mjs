// File transfer between members over the signed peer channel. The receiving machine pulls. The machine that owns the files decides: a root is
// readable by a peer only if the owner listed that peer in the root's `share`. Names and contents go directly between the two machines, never
// through the ledger. Sources are only read; an existing destination file is never overwritten.
import {createHash} from 'node:crypto'
import {createReadStream, existsSync} from 'node:fs'
import {lstat, mkdir, open, realpath, rename, rm, stat} from 'node:fs/promises'
import {dirname, isAbsolute, join, relative, sep} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {performance} from 'node:perf_hooks'
import {CLASSES} from './fedledger.mjs'
import {roomFor, select, writeManifest} from './fedjobs.mjs'

export const CHUNK = 4 * 2 ** 20
const PAGE = 5000
const err = (code, m) => Object.assign(Error(m ?? code), {code})
// A relative, forward-slash name whose parts are ordinary on Windows and Linux.
export function safeRel(f) {
  const ok = typeof f === 'string' && f.length > 0 && f.length <= 1024 && f.split('/').every(p => p && p !== '.' && p !== '..' && !/[\\:*?"<>|\u0000-\u001f]/.test(p) && !/[. ]$/.test(p) && !/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(p))
  if (!ok) throw err('E_INVALID', 'unsafe file name')
  return f.split('/')
}
const sha = f => { const h = createHash('sha256'); return pipeline(createReadStream(f, {highWaterMark: 1 << 20}), h).then(() => h.digest('hex')) }

export async function serve(node, from, m) {
  const r = Object.hasOwn(node.cfg.roots ?? {}, m.root ?? '') ? node.cfg.roots[m.root] : null
  if (!r || !Array.isArray(r.share) || !r.share.includes(from) || !CLASSES.includes(r.cls)) throw err('E_NOT_FOUND', 'no such shared root')   // same answer for missing and not shared
  if (m.type === 'files') {
    const key = [from, m.root, m.limit, m.largest].join('|')
    let l = node.listings.get(key)
    if (!l || !m.after) { l = await select(r.path, {limit: m.limit, largest: m.largest}); node.listings.clear(); node.listings.set(key, l) }
    const at = Number.isInteger(m.after) && m.after > 0 ? m.after : 0
    return {cls: r.cls, files: l.slice(at, at + PAGE).map(x => x.f), next: at + PAGE < l.length ? at + PAGE : null}
  }
  const f = join(r.path, ...safeRel(m.f)), base = await realpath(r.path), real = await realpath(f).catch(() => null), rel = real && relative(base, real)
  if (!real || !rel || rel.startsWith('..' + sep) || isAbsolute(rel) || !(await lstat(f)).isFile()) throw err('E_NOT_FOUND', 'no such file')
  if (m.type === 'filehash') return {sha256: await sha(f)}
  if (!Number.isInteger(m.offset) || m.offset < 0) throw err('E_INVALID')
  const h = await open(f, 'r')
  try { const b = Buffer.alloc(CHUNK), {bytesRead} = await h.read(b, 0, CHUNK, m.offset); return {size: (await h.stat()).size, data: b.toString('base64', 0, bytesRead)} } finally { await h.close() }
}

export async function fetchTree(node, plan, {id, dir, threads, signal, onProgress = () => {}}) {
  const names = [], rows = [], problems = [], stop = () => { if (signal?.aborted) throw err('E_ABORTED') }
  // A short network interruption resumes at the same chunk. The lease guard aborts the task if the interruption lasts too long.
  const ask = async m => {
    for (let wait = 250, until = performance.now() + 300000; ; wait = Math.min(5000, wait * 2)) {
      stop()
      try { return await node.call(plan.from, {root: plan.root, ...m}, 60000) } catch (e) { if (!['E_TIMEOUT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(e.code) || performance.now() > until) throw e }
      await new Promise(r => setTimeout(r, wait))
    }
  }
  for (let after = 0; after !== null;) {
    const p = await ask({type: 'files', after, limit: plan.limit, largest: plan.largest})
    if (CLASSES.indexOf(p.cls) < 0 || CLASSES.indexOf(p.cls) > CLASSES.indexOf(plan.cls)) throw err('E_CLASSIFIED', 'the shared root is above this task')
    names.push(...p.files); after = p.next; stop()
  }
  const res = {files: names.length, done: 0, bytes: 0, errors: 0, already: 0}
  let next = 0
  const one = async f => {
    const out = join(plan.out, ...safeRel(f)), tmp = `${out}.${id.replace(/[^A-Za-z0-9_-]/g, '_')}.part`
    if (existsSync(out)) {
      const [a, b] = await Promise.all([sha(out), ask({type: 'filehash', f})])
      if (a !== b.sha256) throw err('E_CONFLICT', 'a different file already exists')
      res.already++; return {f, size: (await stat(out)).size, sha256: a}
    }
    await mkdir(dirname(out), {recursive: true})
    const h = createHash('sha256'); let off = 0, w
    try {
      w = await open(tmp, 'w')
      for (;;) {
        stop()
        const c = await ask({type: 'chunk', f, offset: off}), b = Buffer.from(c.data, 'base64')
        if (off === 0 && !roomFor(plan.out, c.size, plan.minFree)) throw err('E_LIMIT', 'free space floor')
        h.update(b); await w.write(b); off += b.length
        if (off >= c.size || !b.length) break
      }
      await w.close(); w = null
      const sha256 = h.digest('hex')
      if ((await ask({type: 'filehash', f})).sha256 !== sha256 || await sha(tmp) !== sha256) throw err('E_CORRUPT', 'content differs after transfer')
      await rename(tmp, out); return {f, size: off, sha256}
    } finally { await w?.close(); await rm(tmp, {force: true}) }
  }
  await Promise.all(Array.from({length: Math.min(8, Math.max(1, threads), names.length)}, async () => {
    while (next < names.length) {
      stop()
      const f = names[next++]
      try { const r = await one(f); rows.push(r); res.bytes += r.size } catch (e) { if (e.code === 'E_ABORTED' || e.code === 'ECONNREFUSED') throw e; res.errors++; problems.push({f, error: e.code ?? 'E_INTERNAL'}) }
      res.done++; onProgress({done: res.done, total: res.files, bytes: res.bytes, errors: res.errors})
    }
  }))
  res.manifest_sha256 = writeManifest(dir, id, rows, problems)
  return {success: res.errors === 0, result: res}
}
