// Gated, deterministic per-user provisioning executor (docs/PROVISION.md). Turns one owner-allowlist entry (`mrm-installers/1`) into a fully
// pinned step list, derives a confirm token from that exact list, and (owner only, dryRun=false, matching token) runs it on THIS machine.
// No free-form commands, no shell, no elevation, no network or filesystem access unless a real run is confirmed. fetch/fs/spawn are injected.
// Remote worker execution is out of scope: the step list is plain data that a worker-side runner could consume; nothing here dispatches it.
import {createHash, timingSafeEqual} from 'node:crypto'
import {join, resolve, dirname, sep, isAbsolute} from 'node:path'
import {inflateRawSync, crc32} from 'node:zlib'
import * as nodeFs from 'node:fs'
import {spawnSync} from 'node:child_process'
import {provisioning_plan, validateInstallers, INSTALLERS_SCHEMA, relPathOk} from './testdeps.mjs'

export const STEPS_SCHEMA = 'mrm-provision/1'
export const MAX_DOWNLOAD = 256 * 1024 * 1024
export const MAX_UNPACKED = 1024 * 1024 * 1024
export const MAX_ENTRIES = 20000
// Known installer types and their fixed per-user argv. The allowlist entry only names the type (argv: ["inno"]); it never supplies flags.
export const INSTALLER_PROFILES = {
  inno: dir => ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CURRENTUSER', '/DIR=' + dir],
  nsis: dir => ['/S', '/D=' + dir],   // NSIS requires /D last and unquoted
}
const coded = (code, message) => Object.assign(new Error(message), {code})
const sha = b => createHash('sha256').update(b).digest('hex')
const canon = v => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v)
const inside = (root, p) => { const r = resolve(root), q = resolve(p); return q === r || q.startsWith(r.endsWith(sep) ? r : r + sep) }
const VERSION_SAFE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/

// confirm token: SHA-256 over the canonical JSON of the whole step list, so the owner approves exactly what runs.
export const confirmToken = list => sha('mrm-provision-confirm/1\n' + canon(list))

// buildStepList(entry, {env, platform, planStep}) -> {ok, errors, list, confirm}. Rejects anything not fully pinned.
export function buildStepList(entry, {env = process.env, platform = process.platform, planStep = null} = {}) {
  const errors = [], bad = m => { errors.push(m); return {ok: false, errors, list: null, confirm: null} }
  const v = validateInstallers({schema: INSTALLERS_SCHEMA, installers: [entry]})
  if (!v.ok) return bad('allowlist entry invalid: ' + v.errors.slice(0, 3).join('; '))
  if (platform !== 'win32' || entry.os !== 'windows') return bad('per-user provisioning is supported for local Windows targets only')
  if (!/^[a-f0-9]{64}$/.test(entry.sha256 ?? '')) return bad('sha256 is mandatory')
  const u = new URL(entry.url)
  if (u.protocol !== 'https:' || !u.hostname || u.username || u.password || u.port) return bad('url must be plain https')
  if (planStep) {
    let pu; try { pu = new URL(planStep.url) } catch { return bad('plan step url is invalid') }
    if (pu.protocol !== 'https:') return bad('plan step url must be https')
    if (pu.hostname !== u.hostname) return bad('plan step host is not the allowlisted host')
    for (const k of ['url', 'sha256', 'name', 'version', 'method']) if (planStep[k] !== entry[k]) return bad(`plan step ${k} differs from the allowlist entry`)
  }
  if (!VERSION_SAFE.test(entry.version) || !VERSION_SAFE.test(entry.name)) return bad('name/version are not path-safe')
  const lad = env.LOCALAPPDATA
  if (typeof lad !== 'string' || !isAbsolute(lad)) return bad('LOCALAPPDATA is not available')
  if (!entry.verify || !entry.verify.exe) return bad('verify (post-install version check) is mandatory')
  if (!relPathOk(entry.verify.exe)) return bad('verify.exe must be a relative path inside the target directory')
  const programs = join(lad, 'Programs')
  const target = join(programs, 'MrmTools', entry.name, entry.version)
  const stagingDir = join(programs, 'MrmTools', '.staging')
  if (!inside(programs, target)) return bad('target escapes the per-user Programs directory')
  const ext = entry.method === 'zip' ? '.zip' : '.exe'
  const file = join(stagingDir, `${entry.name}-${entry.version}-${entry.sha256.slice(0, 12)}${ext}`)
  const steps = [
    {id: 1, op: 'download', url: entry.url, host: u.hostname, dest: file, expect_sha256: entry.sha256, max_bytes: MAX_DOWNLOAD},
    {id: 2, op: 'verify_sha256', file, expect_sha256: entry.sha256},
  ]
  if (entry.method === 'zip') {
    if (entry.argv.length) return bad('zip entries take no argv')
    steps.push({id: 3, op: 'extract_zip', file, dir: target, via: target + '.partial', max_entries: MAX_ENTRIES, max_bytes: MAX_UNPACKED})
  } else if (entry.method === 'exe') {
    const kind = entry.argv.length === 1 ? entry.argv[0] : null
    if (!kind || !Object.hasOwn(INSTALLER_PROFILES, kind)) return bad('exe entries must name a known installer type in argv: ' + Object.keys(INSTALLER_PROFILES).join(', '))
    steps.push({id: 3, op: 'run_installer', kind, exe: file, argv: INSTALLER_PROFILES[kind](target), elevated: false, timeout_s: 900})
  } else return bad('method must be zip or exe for per-user provisioning')
  const vexe = join(target, entry.verify.exe)
  if (!inside(target, vexe)) return bad('verify.exe escapes the target directory')
  steps.push({id: 4, op: 'verify_version', exe: vexe, argv: entry.verify.args ?? [], expect_output_contains: entry.version, timeout_s: 30})
  steps.push({id: 5, op: 'remove_staging', file})
  const list = {schema: STEPS_SCHEMA, name: entry.name, version: entry.version, os: entry.os, arch: entry.arch, target, local_only: true, steps}
  return {ok: true, errors, list, confirm: confirmToken(list)}
}

// ---------- minimal, defensive zip reader (stored/deflate, no zip64, no encryption, no symlinks) ----------
export function unzip(buf, destDir, fs, {maxEntries = MAX_ENTRIES, maxBytes = MAX_UNPACKED} = {}) {
  const fail = m => { throw coded('E_INVALID', 'zip: ' + m) }
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  if (eocd < 0) fail('end of central directory not found')
  const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdOff === 0xffffffff) fail('zip64 is not supported')
  if (count > maxEntries) fail('too many entries')
  const seen = new Set(), files = []
  let p = cdOff, total = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) fail('bad central directory')
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24)
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), ext = buf.readUInt32LE(p + 38), lo = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nl)
    p += 46 + nl + el + cl
    if (flags & 1) fail('encrypted entries are not supported')
    if (((ext >>> 16) & 0xf000) === 0xa000) fail('symlink entries are refused')
    if (!name || /[\0:\\]/.test(name) || name.startsWith('/') || name.split('/').includes('..')) fail('unsafe entry name')
    const key = name.toLowerCase()
    if (seen.has(key)) fail('duplicate entry name')
    seen.add(key)
    total += usize
    if (total > maxBytes) fail('unpacked size limit exceeded')
    if (name.endsWith('/')) { files.push({name, dir: true}); continue }
    if (method !== 0 && method !== 8) fail('unsupported compression method')
    if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) fail('bad local header')
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28)
    if (start + csize > buf.length) fail('truncated entry')
    files.push({name, method, crc, csize, usize, start})
  }
  const out = []
  for (const f of files) {
    const dest = resolve(destDir, f.name)
    if (!inside(destDir, dest)) fail('entry escapes the target')
    if (f.dir) { out.push({dest, dir: true}); continue }
    const raw = buf.subarray(f.start, f.start + f.csize)
    let data
    try { data = f.method === 0 ? Buffer.from(raw) : inflateRawSync(raw, {maxOutputLength: f.usize}) } catch { fail('corrupt entry data') }
    if (data.length !== f.usize || crc32(data) !== f.crc) fail('entry failed its CRC check')
    out.push({dest, data})
  }
  // Nothing is written until the whole archive validated.
  fs.mkdirSync(destDir, {recursive: true})
  for (const o of out) {
    if (o.dir) fs.mkdirSync(o.dest, {recursive: true})
    else { fs.mkdirSync(dirname(o.dest), {recursive: true}); fs.writeFileSync(o.dest, o.data, {flag: 'wx'}) }
  }
  return out.filter(o => !o.dir).length
}

async function download(fetchFn, url, max) {
  const res = await fetchFn(url, {redirect: 'manual', credentials: 'omit', headers: {'user-agent': 'mrm-provision/1'}})
  if (res.status < 200 || res.status > 299) throw coded('E_UNAVAILABLE', `download refused: HTTP ${res.status} (redirects are not followed)`)
  const declared = Number(res.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > max) throw coded('E_INVALID', 'download exceeds the size limit')
  const chunks = []
  let n = 0
  const reader = res.body.getReader()
  for (;;) {
    const {done, value} = await reader.read()
    if (done) break
    n += value.length
    if (n > max) { try { await reader.cancel() } catch {} throw coded('E_INVALID', 'download exceeds the size limit') }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

const defaultSpawn = (cmd, args, {timeout, env}) => {
  const r = spawnSync(cmd, args, {shell: false, windowsHide: true, timeout, env, encoding: 'utf8', maxBuffer: 1 << 20, stdio: ['ignore', 'pipe', 'pipe']})
  return {status: r.status, stdout: (r.stdout ?? '') + (r.stderr ?? ''), error: r.error ? String(r.error.code ?? 'ERR') : null}
}

// executeSteps(list, {confirm, dryRun = true, fetch, fs, spawn, audit, env}).
// dryRun (default) returns the list and token and performs no I/O at all. A real run needs `dryRun === false` and a token equal to confirmToken(list).
export async function executeSteps(list, {confirm = null, dryRun = true, fetch: fetchFn = globalThis.fetch, fs = nodeFs, spawn = defaultSpawn, audit = () => {}, env = process.env} = {}) {
  const token = confirmToken(list)
  const base = {schema: STEPS_SCHEMA, name: list.name, version: list.version, confirm: token, steps: list.steps}
  if (dryRun !== false) { try { audit('provision.dry_run', {name: list.name, version: list.version, confirm: token}) } catch {} return {...base, dry_run: true, executed: false, results: []} }
  if (typeof confirm !== 'string' || !/^[a-f0-9]{64}$/.test(confirm) || !timingSafeEqual(Buffer.from(confirm), Buffer.from(token))) {
    try { audit('provision.refused', {name: list.name, version: list.version, reason: 'confirm_mismatch'}) } catch {}
    throw coded('E_FORBIDDEN', 'confirm does not match the exact step list; review it and pass its confirm token')
  }
  if (fs.existsSync(list.target)) throw coded('E_CONFLICT', 'target already exists; refusing to overwrite')
  const results = []
  const rec = (s, status, extra = {}) => { results.push({id: s.id, op: s.op, status, ...extra}); try { audit('provision.step', {name: list.name, version: list.version, id: s.id, op: s.op, status, ...extra}) } catch {} }
  const minEnv = {SystemRoot: env.SystemRoot, LOCALAPPDATA: env.LOCALAPPDATA, TEMP: env.TEMP, TMP: env.TMP}
  let data = null
  try { audit('provision.start', {name: list.name, version: list.version, confirm: token}) } catch {}
  for (const s of list.steps) {
    rec(s, 'start')
    try {
      if (s.op === 'download') {
        data = await download(fetchFn, s.url, s.max_bytes)
        fs.mkdirSync(dirname(s.dest), {recursive: true})
        fs.writeFileSync(s.dest, data, {flag: 'wx'})
      } else if (s.op === 'verify_sha256') {
        const got = sha(fs.readFileSync(s.file))
        if (got !== s.expect_sha256) { try { fs.rmSync(s.file, {force: true}) } catch {} throw coded('E_INVALID', 'sha256 mismatch; aborting before anything is extracted or run') }
      } else if (s.op === 'extract_zip') {
        fs.rmSync(s.via, {recursive: true, force: true})
        const n = unzip(fs.readFileSync(s.file), s.via, fs, {maxEntries: s.max_entries, maxBytes: s.max_bytes})
        fs.mkdirSync(dirname(s.dir), {recursive: true})
        fs.renameSync(s.via, s.dir)
        results[results.length - 1].files = n
      } else if (s.op === 'run_installer') {
        const r = spawn(s.exe, s.argv, {timeout: s.timeout_s * 1000, env: minEnv})
        if (r.error || r.status !== 0) throw coded('E_UNAVAILABLE', `installer failed (exit ${r.status ?? 'none'}${r.error ? ', ' + r.error : ''})`)
      } else if (s.op === 'verify_version') {
        const r = spawn(s.exe, s.argv, {timeout: s.timeout_s * 1000, env: minEnv})
        if (r.error || r.status !== 0 || !String(r.stdout).includes(s.expect_output_contains)) throw coded('E_INVALID', 'post-install version check failed')
      } else if (s.op === 'remove_staging') {
        fs.rmSync(s.file, {force: true})
      } else throw coded('E_INTERNAL', 'unknown step')
      rec(s, 'ok')
    } catch (e) {
      rec(s, 'failed', {code: e.code ?? 'E_INTERNAL', message: String(e.message).slice(0, 160)})
      try { fs.rmSync(list.steps[0].dest, {force: true}); fs.rmSync(list.steps.find(x => x.op === 'extract_zip')?.via ?? list.target + '.partial', {recursive: true, force: true}) } catch {}
      return {...base, dry_run: false, executed: true, ok: false, error: {code: e.code ?? 'E_INTERNAL', message: String(e.message).slice(0, 160)}, results}
    }
  }
  try { audit('provision.done', {name: list.name, version: list.version, confirm: token}) } catch {}
  return {...base, dry_run: false, executed: true, ok: true, results}
}

// ---------- ops ----------
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const target = {name: {type: 'string', maxLength: 64, pattern: '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$'}, need: {type: 'string', maxLength: 64}}
export const OPS_FRAGMENT = {
  provision_plan_steps: {auth: 'owner', desc: 'Owner only (not on MCP): the fully pinned per-user step list (download, SHA-256, extract or fixed installer argv, version check) for one owner-allowlist tool on THIS machine, plus the confirm token for exactly that list. Read-only; executes nothing.',
    input: obj(target, ['name'])},
  provision_execute: {auth: 'owner', mutation: true, desc: 'Owner only (not on MCP): execute the pinned step list locally. dryRun defaults to true (no network, no filesystem). A real run needs dryRun:false and confirm equal to the token of the exact step list. Per-user, no elevation, SHA-256 verified before extraction, every step audited.',
    input: obj({...target, dryRun: {type: 'boolean'}, confirm: {type: 'string', maxLength: 64, pattern: '^[a-f0-9]{64}$'}}, ['name'])},
}

export function createHandlers({readInstallers = () => null, audit = () => {}, env = process.env, platform = process.platform, arch = process.arch, fetch: fetchFn, fs, spawn} = {}) {
  const A = {ia32: 'x86', x64: 'x64', arm64: 'arm64'}[arch] ?? arch
  function resolveList(a) {
    const raw = readInstallers()
    if (!raw) throw coded('E_NOT_FOUND', 'no owner installer allowlist')
    const v = validateInstallers(Array.isArray(raw) ? {schema: INSTALLERS_SCHEMA, installers: raw} : raw)
    if (!v.ok) throw coded('E_INVALID', 'owner installer allowlist is invalid')
    const plan = provisioning_plan([{name: a.name, need: a.need ?? '*'}], v.installers, {os: 'windows', arch: A})
    const step = plan.steps[0]
    if (!step) throw coded('E_NOT_FOUND', 'no approved pinned installer satisfies the request on this machine')
    const entry = v.installers.find(x => x.name === step.name && x.version === step.version && x.url === step.url && x.sha256 === step.sha256 && x.os === step.os && x.arch === step.arch)
    const b = buildStepList(entry, {env, platform, planStep: step})
    if (!b.ok) throw coded('E_INVALID', 'not fully pinned: ' + b.errors[0])
    return b
  }
  return {
    provision_plan_steps: (ctx, a) => { const b = resolveList(a); return {executes: false, local_only: true, ...b.list, confirm: b.confirm, note: 'Pass this confirm token to provision_execute with dryRun:false to run exactly these steps.'} },
    provision_execute: (ctx, a, rid) => {
      const b = resolveList(a)
      return executeSteps(b.list, {confirm: a.confirm ?? null, dryRun: a.dryRun ?? true, env, ...(fetchFn ? {fetch: fetchFn} : {}), ...(fs ? {fs} : {}), ...(spawn ? {spawn} : {}), audit: (op, detail) => audit('owner', op, rid, detail)})
    },
  }
}
