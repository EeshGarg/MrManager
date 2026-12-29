// Thin client used by the CLI and the MCP server. It resolves the right credential for the caller's
// repository and never prints tokens.
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {openSync, readFileSync, mkdirSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {OPS} from './ops.mjs'
import {loadConfig} from './config.mjs'
import {readSecret, writeSecret} from './secrets.mjs'
import {discoverProject} from './identity.mjs'
import {coded} from './schema.mjs'

const ENTRY = fileURLToPath(new URL('../mr.mjs', import.meta.url))
export const projectSecret = id => 'project-' + id

// Null only when the directory is genuinely not a Git repository; a git timeout is surfaced, not mistaken for "unregistered".
export function tryProject(root) { try { return discoverProject(root) } catch (e) { if (e.code === 'E_UNAVAILABLE') throw e; return null } }

export function tokenFor(paths, op, project) {
  const auth = OPS[op]?.auth
  if (auth === 'none') return null
  if (auth === 'owner') {
    const t = readSecret(paths, 'owner')
    if (!t) throw coded('E_AUTH', 'owner credential not found; run the installer')
    return t
  }
  const key = project ? readSecret(paths, projectSecret(project.id)) : null
  if (key) return key
  if (auth === 'project') throw coded('E_NOT_REGISTERED', project ? `register first: mr register --root "${project.root}" --provider claude` : 'run inside a registered Git repository or pass --root')
  const enroll = readSecret(paths, 'enroll')
  if (!enroll) throw coded('E_AUTH', 'enrollment credential not found; run mr repair')
  return enroll
}

// Port the running daemon published in discovery.json (re-read on every call, never cached), or null.
export function discoveryPort(paths) {
  try {
    const d = JSON.parse(readFileSync(paths.discovery, 'utf8'))
    const m = d?.daemon?.running && /^http:\/\/127\.0\.0\.1:(\d{1,5})\/v1$/.exec(d.api?.endpoint ?? '')
    const p = m ? Number(m[1]) : null
    return p > 0 && p < 65536 ? p : null
  } catch { return null }
}

// Ops that walk every registered repository (git calls per repo) or call out to gh: on a loaded machine they legitimately take
// longer than the default, and a timeout used to be reported as "daemon not reachable".
// register: the daemon runs several git processes for it, one caller after another.
export const SLOW_OP_TIMEOUT_MS = {register: 60000, org_reconcile: 180000, org_reconcile_ack: 60000, repo_health: 120000, ci_usage: 120000, blockers_rollup: 60000}
export const DEFAULT_TIMEOUT_MS = 10000

export async function call(paths, op, args = {}, opts = {}) {
  const cfgPort = loadConfig(paths).port, dPort = discoveryPort(paths)
  const ports = dPort && dPort !== cfgPort ? [dPort, cfgPort] : [cfgPort]
  for (let i = 0; i < ports.length; i++) {
    // A timeout means a daemon accepted the request and is still working: trying the other port would only run the op again.
    try { return await callPort(ports[i], op, args, opts) } catch (e) { if (e.code !== 'E_UNAVAILABLE' || e.timed_out || i === ports.length - 1) throw e }
  }
}

async function callPort(port, op, args, {token, idempotencyKey, timeout = SLOW_OP_TIMEOUT_MS[op] ?? DEFAULT_TIMEOUT_MS} = {}) {
  const url = `http://127.0.0.1:${port}/v1/${op}`
  // One connection per request. The callers block the event loop between requests (git, DPAPI through PowerShell); a pooled socket the
  // daemon has meanwhile closed as idle is not noticed, and reusing it fails the request with ECONNRESET.
  const headers = {Connection: 'close', 'Content-Type': 'application/json', 'X-Request-Id': randomBytes(8).toString('hex')}
  if (token) headers.Authorization = 'Bearer ' + token
  if (idempotencyKey ?? (OPS[op]?.mutation && op !== 'register')) headers['Idempotency-Key'] = idempotencyKey ?? randomBytes(12).toString('hex')
  let res
  try {
    res = await fetch(url, {method: 'POST', redirect: 'error', headers, body: JSON.stringify(args), signal: AbortSignal.timeout(timeout)})
  } catch (e) {
    if (e?.name === 'TimeoutError') {
      const t = coded('E_UNAVAILABLE', `daemon did not answer ${op} within ${Math.round(timeout / 1000)} s (it is running but busy or the machine is loaded; try again later)`)
      t.timed_out = true; throw t
    }
    throw coded('E_UNAVAILABLE', `daemon not reachable at ${url} (try: mr daemon start, or mr doctor)`)
  }
  const body = await res.json().catch(() => ({ok: false, error: {code: 'E_INTERNAL', message: 'malformed response'}}))
  if (!body.ok) throw coded(body.error?.code ?? 'E_INTERNAL', body.error?.message ?? 'request failed')
  return body.data
}

export async function ping(paths, timeout = 1500) {
  try { return await call(paths, 'version', {}, {timeout}) } catch { return null }
}

// How long a started daemon that is still running may take to answer. An exit is reported as soon as it happens, whatever this is.
export const START_WAIT_MS = 60000

export async function startDaemon(paths, env = process.env) {
  if (await ping(paths)) return {started: false, running: true}
  mkdirSync(paths.logs, {recursive: true})
  const log = openSync(join(paths.logs, 'daemon.log'), 'a')
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, 'daemon', 'run'], {detached: true, windowsHide: true, stdio: ['ignore', log, log], env})
  child.unref()
  let exited = null
  child.on('exit', code => { exited = code })
  const logFile = join(paths.logs, 'daemon.log')
  const lastLog = () => { try { return readFileSync(logFile, 'utf8').trim().split('\n').pop().slice(0, 300) } catch { return '' } }
  for (const deadline = Date.now() + START_WAIT_MS; Date.now() < deadline;) {
    await new Promise(r => setTimeout(r, 250))
    if (await ping(paths, 1000)) return {started: true, running: true, pid: child.pid}
    // The daemon process ended (for example the port is owned by another program or is in an OS-excluded range):
    // report why now instead of waiting out the window.
    if (exited !== null) return {started: false, running: false, exit_code: exited, note: `daemon exited with code ${exited}: ${lastLog()} (see ${logFile})`}
  }
  return {started: false, running: false, note: `daemon did not answer within ${START_WAIT_MS / 1000} s; see ${logFile}`}
}

export async function stopDaemon(paths) {
  if (!(await ping(paths))) return {stopped: false, running: false}
  try { await call(paths, 'shutdown', {}, {token: tokenFor(paths, 'shutdown')}) } catch {}
  for (let i = 0; i < 40; i++) { await new Promise(r => setTimeout(r, 250)); if (!(await ping(paths, 500))) return {stopped: true} }
  // Bounded fallback: only the pid recorded by our own daemon file.
  try { const {pid} = JSON.parse(readFileSync(paths.daemonFile, 'utf8')); process.kill(pid); return {stopped: true, forced: true} } catch {}
  return {stopped: false, note: 'daemon still running'}
}

// Deterministic registration used by `mr register` and MCP auto-registration.
export async function registerHere(paths, {root = '.', provider = 'claude', session, client = 'cli', clientVersion} = {}) {
  const project = discoverProject(resolve(root))
  session ??= `${client}-${provider}-${randomBytes(4).toString('hex')}`
  const args = {root: project.root, worktree: project.worktree, provider, session, client}
  if (clientVersion) args.client_version = clientVersion
  if (project.remote) args.remote = project.remote.slice(0, 1024)
  let token = readSecret(paths, projectSecret(project.id)), out
  try { out = await call(paths, 'register', args, {token: token ?? tokenFor(paths, 'register', null)}) }
  catch (e) {
    if (e.code !== 'E_AUTH' || !token) throw e
    out = await call(paths, 'register', args, {token: tokenFor(paths, 'register', null)})   // stale key: re-enroll
  }
  // Concurrent first start: another session holds the fresh key and is writing it. Wait briefly, then use it.
  for (let i = 0; out.status === 'KEY_EXISTS' && i < 12; i++) {
    await new Promise(r => setTimeout(r, 250))
    const k = readSecret(paths, projectSecret(project.id))
    if (k) out = await call(paths, 'register', args, {token: k})
  }
  if (out.key) { writeSecret(paths, projectSecret(out.project), out.key); out.key = '(issued; stored with OS protection)' }
  return out
}
