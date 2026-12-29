// Federation job kinds: a closed list, no shell and no commands. A task names a root ALIAS; the path behind it exists only in the
// owner's local config, so the shared ledger never carries paths or file names. Source files are only ever read, never changed or removed.
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads'
import {createHash} from 'node:crypto'
import {constants, copyFileSync, createReadStream, createWriteStream, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync} from 'node:fs'
import {readdir, stat} from 'node:fs/promises'
import {dirname, isAbsolute, join, relative, sep} from 'node:path'
import {pipeline} from 'node:stream/promises'
import zlib from 'node:zlib'
import {CLASSES} from './fedledger.mjs'

export const KINDS = ['hash_tree', 'verify_tree', 'compress_tree', 'fetch_tree']
export const MIN_FREE_GIB = 25
const ZSTD = typeof zlib.createZstdCompress === 'function'
const EXT = ZSTD ? '.zst' : '.gz'
const aliasRe = /^[a-z0-9][a-z0-9_-]{0,31}$/, taskRe = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/
export const EXTENSION = EXT
const bad = m => Object.assign(Error(m), {code: 'E_INVALID'})
const safeName = id => id.replace(/[^A-Za-z0-9_-]/g, '_')
const digest = (...streams) => { const h = createHash('sha256'); return pipeline(...streams, h).then(() => h.digest('hex')) }
const hashFile = f => digest(createReadStream(f, {highWaterMark: 1 << 20}))
const hashPacked = f => digest(createReadStream(f, {highWaterMark: 1 << 20}), ZSTD ? zlib.createZstdDecompress() : zlib.createGunzip())

// Checks a task against the local config BEFORE anything runs. Returns the resolved plan.
export function plan(task, cfg) {
  const p = task.params ?? {}
  if (!KINDS.includes(task.kind)) throw bad('unknown job kind')
  for (const k of Object.keys(p)) if (!['root', 'out', 'manifest', 'shard', 'shards', 'limit', 'largest', 'from'].includes(k)) throw bad('unknown parameter')
  const root = a => { if (typeof a !== 'string' || !aliasRe.test(a) || !Object.hasOwn(cfg.roots ?? {}, a)) throw bad('root alias is not configured on this machine'); const r = cfg.roots[a]; if (!isAbsolute(r.path)) throw bad('root path must be absolute'); return r }
  if (p.limit !== undefined && (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > 1e6)) throw bad('limit')
  if (p.largest !== undefined && typeof p.largest !== 'boolean') throw bad('largest')
  if (task.kind === 'fetch_tree') {   // `root` belongs to the machine named in `from`; it decides there whether to share it
    if (typeof p.from !== 'string' || !aliasRe.test(p.from) || !aliasRe.test(p.root ?? '') || p.shards !== undefined) throw bad('fetch_tree needs from, root and out')
    const o = root(p.out)
    if (o.write !== true) throw bad('the output root is not writable by config')
    if (CLASSES.indexOf(o.cls) < CLASSES.indexOf(task.cls)) throw Object.assign(Error('the output root is not cleared for this classification'), {code: 'E_CLASSIFIED'})
    return {kind: task.kind, from: p.from, root: p.root, out: o.path, cls: task.cls, limit: p.limit, largest: p.largest, minFree: Math.max(1, o.min_free_gib ?? MIN_FREE_GIB)}
  }
  const src = root(p.root)
  if (CLASSES.indexOf(src.cls ?? 'L4') < 0) throw Object.assign(Error('this root is above the ledger ceiling'), {code: 'E_CLASSIFIED'})
  if (CLASSES.indexOf(src.cls) > CLASSES.indexOf(task.cls)) throw Object.assign(Error('the task declares a lower classification than its root'), {code: 'E_CLASSIFIED'})
  const shards = p.shards ?? 1, shard = p.shard ?? 0
  if (!Number.isInteger(shards) || shards < 1 || shards > 1024 || !Number.isInteger(shard) || shard < 0 || shard >= shards) throw bad('shard')
  const out = {kind: task.kind, src: src.path, shard, shards, limit: p.limit, largest: p.largest}
  if (task.kind === 'verify_tree') { if (!taskRe.test(p.manifest ?? '')) throw bad('manifest must name a finished hash_tree task'); out.manifest = p.manifest }
  if (task.kind === 'compress_tree') {
    const o = root(p.out)
    if (o.write !== true) throw bad('the output root is not writable by config')
    const inside = (a, b) => { const r = relative(a, b); return r === '' || (!r.startsWith('..' + sep) && r !== '..' && !isAbsolute(r)) }
    if (inside(src.path, o.path) || inside(o.path, src.path)) throw bad('source and output must not contain each other')
    out.out = o.path; out.minFree = Math.max(1, o.min_free_gib ?? MIN_FREE_GIB)
  }
  return out
}

// Regular files only: links and junctions are never followed. Order is stable, so shards never overlap.
async function* walk(dir, root = dir) {
  const list = (await readdir(dir, {withFileTypes: true})).sort((a, b) => a.name < b.name ? -1 : 1)
  for (const e of list) {
    const f = join(dir, e.name)
    if (e.isSymbolicLink()) continue
    if (e.isDirectory()) yield* walk(f, root)
    else if (e.isFile()) yield relative(root, f).split(sep).join('/')
  }
}
// Every readable file with its size; optionally the largest first and only the first `limit`. Chosen before sharding, so shards agree.
export async function select(dir, {limit, largest} = {}) {
  const l = []
  for await (const f of walk(dir)) l.push({f, size: limit || largest ? (await stat(join(dir, ...f.split('/')))).size : 0})
  if (largest) l.sort((a, b) => b.size - a.size || (a.f < b.f ? -1 : 1))
  return limit ? l.slice(0, limit) : l
}
export const roomFor = (dir, bytes, minFree) => { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize) - bytes >= minFree * 2 ** 30 }
// Gives a finished file its name only if that name is still free. A hard link fails if it exists; rename would replace it.
export function placeNew(tmp, out) {
  try { linkSync(tmp, out) } catch (e) {
    if (e.code === 'EEXIST') throw Object.assign(Error('a file with this name appeared meanwhile'), {code: 'E_CONFLICT'})
    copyFileSync(tmp, out, constants.COPYFILE_EXCL)   // volumes without hard links
  }
  rmSync(tmp, {force: true})
}
// Creates the folder for `out` only if every existing part of the way stays inside `base`: a junction or link must not lead elsewhere.
export function insideDir(base, out) {
  const top = realpathSync(base); let d = dirname(out)
  while (!existsSync(d)) d = dirname(d)
  const real = realpathSync(d), rel = relative(top, real)
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Object.assign(Error('the output folder leads outside its root'), {code: 'E_FORBIDDEN'})
  mkdirSync(dirname(out), {recursive: true})
}
export function writeManifest(dir, id, rows, problems = []) {
  mkdirSync(dir, {recursive: true})
  rows.sort((a, b) => a.f < b.f ? -1 : 1)
  const text = rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), put = (f, s) => { writeFileSync(f + '.tmp', s); renameSync(f + '.tmp', f) }
  put(manifestFile(dir, id), text)
  if (problems.length) put(join(dir, safeName(id) + '.problems.jsonl'), problems.map(r => JSON.stringify(r)).join('\n') + '\n')
  return createHash('sha256').update(text).digest('hex')
}
const inShard = (rel, shard, shards) => shards === 1 || createHash('sha256').update(rel).digest().readUInt32BE(0) % shards === shard

const manifestFile = (dir, id) => join(dir, safeName(id) + '.manifest.jsonl')

// Runs a planned job on up to `threads` worker threads. Returns counts and hashes only; names stay in the local manifest.
export async function run(plan, {id, dir, threads = 1, signal, onProgress = () => {}, workerFile = import.meta.filename}) {
  mkdirSync(dir, {recursive: true})
  let files = [], expected = null
  if (plan.kind === 'verify_tree') {
    expected = new Map(readFileSync(manifestFile(dir, plan.manifest), 'utf8').split('\n').filter(Boolean).map(l => { const o = JSON.parse(l); return [o.f, o] }))
    files = [...expected.keys()].filter(f => inShard(f, plan.shard, plan.shards))
  } else files = (await select(plan.src, plan)).map(x => x.f).filter(f => inShard(f, plan.shard, plan.shards))
  const res = {files: files.length, done: 0, bytes: 0, errors: 0, ...(plan.kind === 'compress_tree' ? {packed_bytes: 0, already: 0} : {}), ...(expected ? {mismatched: 0} : {})}
  const rows = [], problems = []
  let next = 0
  const n = Math.min(Math.max(1, threads), files.length)
  await Promise.all(Array.from({length: n}, () => new Promise((ok, fail) => {
    const w = new Worker(workerFile, {workerData: {plan}})
    const stop = () => w.terminate().then(() => fail(Object.assign(Error('aborted'), {code: 'E_ABORTED'})))
    if (signal?.aborted) return stop()
    signal?.addEventListener('abort', stop, {once: true})
    const give = () => { if (next < files.length) w.postMessage(files[next++]); else w.postMessage(null) }
    w.on('message', r => {
      res.done++
      if (r.error) { res.errors++; problems.push({f: r.f, error: r.error}); if (r.fatal) next = files.length }
      else {
        res.bytes += r.size; rows.push({f: r.f, size: r.size, sha256: r.sha256})
        if (r.packed != null) { res.packed_bytes += r.packed; if (r.already) res.already++ }
        if (expected && expected.get(r.f).sha256 !== r.sha256) { res.mismatched++; problems.push({f: r.f, error: 'mismatch'}) }
      }
      onProgress({done: res.done, total: res.files, bytes: res.bytes, errors: res.errors}); give()
    })
    w.on('error', e => { signal?.removeEventListener('abort', stop); fail(e) })
    w.on('exit', () => { signal?.removeEventListener('abort', stop); ok() })
    give()
  })))
  if (signal?.aborted) throw Object.assign(Error('aborted'), {code: 'E_ABORTED'})
  res.manifest_sha256 = writeManifest(dir, id, rows, problems)
  return {success: res.errors === 0 && !res.mismatched && res.done === res.files, result: res}
}

async function one(plan, rel) {
  const f = join(plan.src, ...rel.split('/')), before = await stat(f)
  if (plan.kind !== 'compress_tree') return {f: rel, size: before.size, sha256: await hashFile(f)}
  const out = join(plan.out, ...rel.split('/')) + EXT, tmp = out + '.' + process.pid + '-' + Math.random().toString(36).slice(2) + '.tmp'
  const sha256 = await hashFile(f)
  if (existsSync(out)) {   // never overwrite: an existing archive must already hold exactly this file
    if (await hashPacked(out) !== sha256) throw Error('an existing archive has different content')
    return {f: rel, size: before.size, sha256, packed: (await stat(out)).size, already: true}
  }
  insideDir(plan.out, out)
  const s = statfsSync(plan.out)
  if (Number(s.bavail) * Number(s.bsize) - before.size < plan.minFree * 2 ** 30) throw Object.assign(Error('free space floor'), {fatal: true})
  try {
    await pipeline(createReadStream(f, {highWaterMark: 1 << 20}), ZSTD ? zlib.createZstdCompress() : zlib.createGzip(), createWriteStream(tmp, {flags: 'wx'}))
    if (await hashPacked(tmp) !== sha256) throw Error('verification failed')   // proven restorable before it gets its final name
    placeNew(tmp, out)
  } finally { rmSync(tmp, {force: true}) }
  return {f: rel, size: before.size, sha256, packed: (await stat(out)).size}
}
if (!isMainThread && workerData?.plan && parentPort) {
  parentPort.on('message', async rel => {
    if (rel === null) return parentPort.close()
    try { parentPort.postMessage(await one(workerData.plan, rel)) } catch (e) { parentPort.postMessage({f: rel, error: String(e.code ?? e.message).slice(0, 80), fatal: !!e.fatal}) }
  })
}
