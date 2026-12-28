// Official MrManager enrollment keeper. One small per-repository process that keeps a repository
// enrolled: deterministic timers only (NO model calls), discovery re-read every cycle, atomic
// single-instance lock per project id, bounded backoff while the daemon is down.
//
// Hard rule: a keeper proves a repository is REGISTERED and its service is REACHABLE. It never proves
// that an AI session exists or that work is executing, so it never earns council seats, votes or
// compute. classify() and councilEligible() encode that rule and are the only place that decides it.
import * as realFs from 'node:fs'
import {join, basename} from 'node:path'
import {randomBytes, createHash} from 'node:crypto'
import {VERSION} from './paths.mjs'

export const KEEPER_KIND = 'keeper'
export const INTERVAL_MS = 60_000
export const BACKOFF_START_MS = 5_000
export const BACKOFF_CAP_MS = 60_000
export const LOCK_STALE_MS = 5 * INTERVAL_MS      // a live pid whose last cycle is older than this is wedged / pid-reused
export const SESSION_FRESH_MS = 180_000           // matches the daemon session TTL
export const WORKLOAD_FRESH_MS = 15 * 60_000
export const keeperSession = projectId => `keeper-${projectId}`.slice(0, 64)

const lockFile = (dir, id) => join(dir, `keeper-${id}.lock`)
const stateFile = (dir, id) => join(dir, `keeper-${id}.json`)

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function readJson(fs, file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
function writeAtomic(fs, file, data) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data) + '\n')
  fs.renameSync(tmp, file)
}

// ---------------------------------------------------------------- locking
// acquire() never blocks. Result: {acquired:true, release, takeover?} or {acquired:false, holder, reason}.
export function acquireLock({lockDir, projectId, root, version = VERSION, pid = process.pid, now = Date.now, fs = realFs, alive = processAlive, staleMs = LOCK_STALE_MS}) {
  fs.mkdirSync(lockDir, {recursive: true})
  const file = lockFile(lockDir, projectId)
  const mine = {pid, started: new Date(now()).toISOString(), version, root, nonce: randomBytes(6).toString('hex')}
  const release = () => {
    const cur = readJson(fs, file)
    if (cur?.nonce === mine.nonce) { try { fs.rmSync(file) } catch {} }
  }
  try {
    const fd = fs.openSync(file, 'wx')            // atomic: exactly one creator wins
    try { fs.writeSync(fd, JSON.stringify(mine) + '\n') } finally { fs.closeSync(fd) }
    return {acquired: true, release, lock: mine}
  } catch (e) { if (e.code !== 'EEXIST') throw e }

  const holder = readJson(fs, file)
  // Creator may be between open('wx') and its first write: an unreadable but brand-new file is not stale.
  if (!holder) { try { if (Math.abs(now() - fs.statSync(file).mtimeMs) < 5000) return {acquired: false, holder: null, reason: 'running'} } catch {} }
  const st = readJson(fs, stateFile(lockDir, projectId))
  const lastCycle = st?.last_cycle_ms ?? Date.parse(holder?.started ?? '') ?? 0
  const live = holder && holder.pid !== pid && alive(holder.pid)
  const fresh = now() - (Number.isFinite(lastCycle) ? lastCycle : 0) <= staleMs
  if (live && fresh) return {acquired: false, holder, reason: 'running'}
  // Stale: dead pid, unreadable lock, or a live pid that stopped cycling. Take over by atomic rename
  // (never delete-then-create, which two contenders could both win), then confirm we are the owner.
  // Takeovers are serialised by an exclusive takeover mutex: without it two contenders can each rename and each read back its own
  // nonce (both "acquire"), and on Windows a rename over a lock another contender has open throws EPERM and crashes the keeper.
  const takeFile = file + '.takeover'
  const lost = () => ({acquired: false, holder: readJson(fs, file), reason: 'lost-takeover-race'})
  try { fs.closeSync(fs.openSync(takeFile, 'wx')) } catch (e) {
    if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e
    // A mutex left by a contender that died mid-takeover must not wedge the lock forever.
    try { if (now() - fs.statSync(takeFile).mtimeMs > 10000) fs.rmSync(takeFile, {force: true}) } catch {}
    return lost()
  }
  const tmp = `${file}.${pid}.${mine.nonce}.tmp`
  try {
    const cur = readJson(fs, file)   // re-judge under the mutex: another contender may already have taken over
    if ((cur?.nonce ?? null) !== (holder?.nonce ?? null)) return lost()
    fs.writeFileSync(tmp, JSON.stringify(mine) + '\n')
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); break } catch (e) {
        if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { try { fs.rmSync(tmp, {force: true}) } catch {} if (i >= 20) return lost(); throw e }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)   // a reader briefly holds the lock open on Windows
      }
    }
    const after = readJson(fs, file)
    if (after?.nonce !== mine.nonce) return {acquired: false, holder: after, reason: 'lost-takeover-race'}
    return {acquired: true, release, lock: mine, takeover: {from: holder?.pid ?? null, why: !holder ? 'unreadable' : !alive(holder.pid) ? 'dead-pid' : 'stale-heartbeat'}}
  } finally { try { fs.rmSync(takeFile, {force: true}) } catch {} }
}

// ---------------------------------------------------------------- legacy keepers
// The earlier ad-hoc tool (a per-repo script) wrote <localAppData>/<Name>/keeper/mrm-keeper.pid containing a
// bare pid, plus mrm-keeper.json with {session, project}. We refuse to start a second keeper while one is alive.
export function detectLegacyKeepers(root, {localAppData = process.env.LOCALAPPDATA, projectId = null, fs = realFs, alive = processAlive} = {}) {
  const found = []
  if (!localAppData) return found
  let names = []
  try { names = fs.readdirSync(localAppData) } catch { return found }
  for (const name of names) {
    const dir = join(localAppData, name, 'keeper')
    const pidFile = join(dir, 'mrm-keeper.pid')
    let raw
    try { raw = fs.readFileSync(pidFile, 'utf8') } catch { continue }
    const pid = Number(String(raw).trim())
    if (!Number.isInteger(pid) || pid <= 0) continue
    const st = readJson(fs, join(dir, 'mrm-keeper.json')) ?? {}
    const byProject = !!projectId && st.project === projectId
    const byName = !!root && name.toLowerCase() === basename(String(root).replace(/[\\/]+$/, '')).toLowerCase()
    if (!byProject && !byName) continue
    found.push({kind: 'legacy', pidFile, pid, alive: alive(pid), project: st.project ?? null, matched: byProject ? 'project' : 'name'})
  }
  return found
}
export const liveLegacyKeepers = (root, opts) => detectLegacyKeepers(root, opts).filter(k => k.alive)

// ---------------------------------------------------------------- classification (the "never by itself" rule)
const ms = v => (v == null ? null : v < 1e11 ? v * 1000 : v)   // accept epoch seconds or ms
const isKeeperRecord = s => s?.kind === KEEPER_KIND || s?.client === KEEPER_KIND || String(s?.id ?? s?.session ?? '').startsWith('keeper-')

// sessions: [{id, kind?, client?, seen, ended?}]   keeper: {seen}   workloads: [{active, seen, source?}]
export function classify({project, sessions = [], keeper = null, workloads = [], now = Date.now()} = {}) {
  const t = typeof now === 'function' ? now() : now
  const registered = !!project && ['REGISTERED', 'APPROVED', 'approved', 'registered'].includes(project.status ?? 'REGISTERED') && project.status !== 'DENIED'
  const ks = ms(keeper?.seen)
  const keeperFresh = ks != null && t - ks <= SESSION_FRESH_MS
  const realSessions = sessions.filter(s => !isKeeperRecord(s) && !s.ended && ms(s.seen) != null && t - ms(s.seen) <= SESSION_FRESH_MS)
  const keeperOnly = sessions.filter(s => isKeeperRecord(s) && !s.ended).length
  const work = workloads.filter(w => w.active && !isKeeperRecord(w) && w.source !== KEEPER_KIND && ms(w.seen) != null && t - ms(w.seen) <= WORKLOAD_FRESH_MS)
  return {
    registered,
    service_reachable: keeperFresh,
    active_session: realSessions.length > 0,
    executing_workload: realSessions.length > 0 && work.length > 0,
    reasons: {
      registered: registered ? 'project is registered' : 'project missing or not registered',
      service_reachable: keeperFresh ? 'keeper heartbeat is fresh (proves the service, nothing else)' : 'no fresh keeper heartbeat',
      active_session: realSessions.length ? `${realSessions.length} non-keeper session(s) seen within ${SESSION_FRESH_MS / 1000}s`
        : keeperOnly || keeperFresh ? 'only keeper heartbeats present; they never count as an AI session' : 'no fresh AI session',
      executing_workload: work.length && realSessions.length ? `${work.length} workload report(s) from a live AI session` : 'no fresh workload report from a live AI session',
    },
  }
}

// Council seat / vote / compute eligibility requires an actual AI session. Keeper heartbeats are ignored.
export function councilEligible(args) {
  const c = classify(args)
  const eligible = c.registered && c.active_session
  return {eligible, reason: eligible ? 'registered with a live AI session' : !c.registered ? c.reasons.registered : c.reasons.active_session}
}
export const votingWeight = (args, baseWeight) => (councilEligible(args).eligible ? baseWeight : 0)
export const computeGrant = (args, requested) => (councilEligible(args).eligible ? requested : 0)

// ---------------------------------------------------------------- Windows login recovery
export function autostartEntry(root, {app = '%LOCALAPPDATA%\\Programs\\MrManager\\current', node = 'node', name} = {}) {
  // Value name is unique per canonical root (folder name alone collides across repos and could be hijacked).
  const r = String(root).replace(/[\\/]+$/, '') || String(root)
  const base = basename(r).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || 'repo'
  const suffix = name ?? base + '-' + createHash('sha256').update(r.toLowerCase().replace(/\//g, '\\')).digest('hex').slice(0, 8)
  const rootArg = /[\\/]$/.test(String(root)) ? String(root) + '.' : String(root) // a trailing backslash would escape the closing quote
  const entry = `${app.replace(/[\\/]+$/, '')}\\mr.mjs`
  return {
    key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
    name: `MrManagerKeeper-${suffix}`,
    command: `conhost.exe --headless ${node} "${entry}" keeper run --root "${rootArg}"`,
  }
}

// ---------------------------------------------------------------- status (API / CLI / MCP visibility)
export function status(lockDir, {now = Date.now, fs = realFs, alive = processAlive} = {}) {
  let names = []
  try { names = fs.readdirSync(lockDir) } catch { return {keepers: []} }
  const keepers = []
  for (const n of names.filter(n => /^keeper-.+\.json$/.test(n)).sort()) {
    const st = readJson(fs, join(lockDir, n))
    if (!st?.project) continue
    const lock = readJson(fs, lockFile(lockDir, st.project))
    const pid = lock?.pid ?? st.pid ?? null
    const age = st.last_cycle_ms ? now() - st.last_cycle_ms : null
    keepers.push({project: st.project, root: st.root ?? lock?.root ?? null, pid, alive: !!lock && alive(pid), last_cycle: st.last_cycle ?? null,
      last_cycle_age_s: age == null ? null : Math.round(age / 1000), last_result: st.last_result ?? null, registered: !!st.registered, version: st.version ?? lock?.version ?? null,
      backoff_ms: st.backoff_ms ?? 0, kind: KEEPER_KIND})
  }
  return {keepers}
}

// ---------------------------------------------------------------- default client (real daemon)
// Interface used by the cycle (and faked in tests):
//   discovery() -> object|null     read discovery.json fresh
//   ping(d) -> bool                GET /version against d.api.endpoint
//   register(d, {session}) -> {status, ...}       throws {code}
//   heartbeat(d, {session, kind}) -> object       throws {code}
export function defaultClient(paths, project, {fs = realFs} = {}) {
  const post = async (d, op, args, token) => {
    const url = `${d.api.endpoint}/${op}`
    const headers = {Connection: 'close', 'Content-Type': 'application/json'}   // no pooled sockets: see lib/client.mjs
    if (token) headers.Authorization = 'Bearer ' + token
    if (op === 'heartbeat') headers['Idempotency-Key'] = randomBytes(12).toString('hex')
    let res
    try { res = await fetch(url, {method: 'POST', redirect: 'error', headers, body: JSON.stringify(args), signal: AbortSignal.timeout(10000)}) }
    catch { throw Object.assign(Error('daemon not reachable'), {code: 'E_UNAVAILABLE'}) }
    const body = await res.json().catch(() => ({ok: false, error: {code: 'E_INTERNAL', message: 'malformed response'}}))
    if (!body.ok) throw Object.assign(Error(body.error?.message ?? 'request failed'), {code: body.error?.code ?? 'E_INTERNAL'})
    return body.data
  }
  return {
    // Only a loopback endpoint is ever used: the project key is sent to whatever this file names, so a torn or tampered file must not redirect it.
    discovery: () => { const d = readJson(fs, paths.discovery); const m = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/v1$/.exec(d?.api?.endpoint ?? ''); return m && Number(m[1]) > 0 && Number(m[1]) < 65536 ? d : null },
    ping: async d => { try { await post(d, 'version', {}); return true } catch { return false } },
    heartbeat: async (d, a) => { const {readSecret} = await import('./secrets.mjs'); const {projectSecret} = await import('./client.mjs')
      const key = readSecret(paths, projectSecret(project.id)); if (!key) throw Object.assign(Error('no project key'), {code: 'E_NOT_REGISTERED'})
      return post(d, 'heartbeat', a, key) },
    register: async (d, a) => { const {registerHere} = await import('./client.mjs')
      return registerHere(paths, {root: project.worktree ?? project.root, provider: 'claude', session: a.session, client: KEEPER_KIND}) },
  }
}

// ---------------------------------------------------------------- one reconciliation cycle
// Returns {ok, action, code?, session_state}. Mutates `st` (keeper memory) but never throws.
export async function cycle(st, {client, now = Date.now, session, version = VERSION}) {
  const d = client.discovery()
  if (!d?.api?.endpoint) return {ok: false, action: 'discovery', code: 'no-discovery'}
  const sig = `${d.version ?? ''}|${d.api.endpoint}`
  if (st.sig && st.sig !== sig) { st.registered = false; st.upgrade = {from: st.sig, to: sig} }   // upgrade/port change: rejoin
  st.sig = sig
  if (!(await client.ping(d))) { st.registered = false; return {ok: false, action: 'ping', code: 'E_UNAVAILABLE'} }
  const register = async () => {
    try {
      const r = await client.register(d, {session})
      st.registered = ['REGISTERED', 'QUEUED', 'DEGRADED'].includes(r?.status)
      return {ok: st.registered, action: 'register', code: st.registered ? undefined : String(r?.status ?? 'unknown'), project_status: r?.status}
    } catch (e) { st.registered = false; return {ok: false, action: 'register', code: e.code ?? 'E_INTERNAL'} }
  }
  if (!st.registered) return register()
  try { await client.heartbeat(d, {session, kind: KEEPER_KIND}); return {ok: true, action: 'heartbeat'} }
  catch (e) {
    if (['E_NOT_REGISTERED', 'E_AUTH'].includes(e.code)) return register()
    if (e.code === 'E_UNAVAILABLE') { st.registered = false }
    return {ok: false, action: 'heartbeat', code: e.code ?? 'E_INTERNAL'}
  }
}

export const nextDelay = (ok, backoff) => ok ? {wait: INTERVAL_MS, backoff: BACKOFF_START_MS} : {wait: backoff, backoff: Math.min(backoff * 2, BACKOFF_CAP_MS)}

// ---------------------------------------------------------------- long-running loop (`mr keeper run`)
// deps: {lockDir, project:{id,root}, client, now, sleep(ms, signal), fs, alive, signal, maxCycles, legacy:()=>[]}
export async function run({lockDir, project, client, now = Date.now, sleep = defaultSleep, fs = realFs, alive = processAlive, signal, maxCycles = Infinity, version = VERSION, legacy = () => []}) {
  const live = legacy().filter(k => k.alive)
  if (live.length) return {started: false, reason: 'legacy-keeper-running', legacy: live}
  const lock = acquireLock({lockDir, projectId: project.id, root: project.root, version, now, fs, alive})
  if (!lock.acquired) return {started: false, reason: lock.reason, holder: lock.holder}
  const st = {registered: false, sig: null}
  let backoff = BACKOFF_START_MS, n = 0, last = null
  const session = keeperSession(project.id)
  try {
    while (!signal?.aborted && n < maxCycles) {
      // Lost the lock (taken over while we were wedged)? Step aside instead of fighting.
      if (readJson(fs, lockFile(lockDir, project.id))?.nonce !== lock.lock.nonce) return {started: true, stopped: 'lock-lost', cycles: n}
      const t = now()
      last = await cycle(st, {client, now, session, version})
      n++
      const next = nextDelay(last.ok, backoff)
      backoff = next.backoff
      writeAtomic(fs, stateFile(lockDir, project.id), {project: project.id, root: project.root, pid: lock.lock.pid, version, kind: KEEPER_KIND, session,
        last_cycle: new Date(t).toISOString(), last_cycle_ms: t, last_result: last.ok ? 'ok' : (last.code ?? 'failed'), last_action: last.action,
        registered: !!st.registered, backoff_ms: last.ok ? 0 : next.wait, upgrade: st.upgrade ?? null})
      if (n >= maxCycles) break
      await sleep(next.wait, signal)
    }
  } finally { lock.release() }
  return {started: true, stopped: 'done', cycles: n, last}
}

function defaultSleep(msec, signal) {
  return new Promise(res => {
    const t = setTimeout(res, msec)
    signal?.addEventListener('abort', () => { clearTimeout(t); res() }, {once: true})
  })
}
