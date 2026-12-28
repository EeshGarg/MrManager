// Sandbox harness for the adversarial council suite. Everything lives under a temp MR_ROOT:
// no live port, no %APPDATA%/%LOCALAPPDATA% paths, no real credentials, synthetic git repos only.
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {execFileSync, spawn} from 'node:child_process'
import {request} from 'node:http'
import {createServer} from 'node:net'
import {resolvePaths} from '../../lib/paths.mjs'
import {createCore} from '../../lib/daemon.mjs'
import {hashToken, newToken} from '../../lib/secrets.mjs'

export const REPO = resolve(import.meta.dirname, '..', '..')
export const T0 = 1800000000 - 1800000000 % 3600 + 3600 * 10   // aligned synthetic hour
export const HOUR = 3600
export const DEBATE = 10, REVISION = 1300, VOTE = 2450          // seconds into the hour

const LIVE_PORT = 48740
function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer()
    s.on('error', fail)
    s.listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => ok(port === LIVE_PORT ? freePort() : port)) })
  })
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
// For the losing side of a race only: unref'd, so a generous bound does not keep the test process alive after the event arrived.
const bound = ms => new Promise(r => setTimeout(r, ms).unref())

export const codeOf = fn => { try { fn(); return null } catch (e) { return e.code ?? 'THROWN:' + e.message } }

// Raw HTTP so tests control Host, Origin and body bytes exactly.
export function raw(port, {method = 'POST', path = '/v1/version', headers = {}, body, host = `127.0.0.1:${port}`} = {}) {
  return new Promise((ok, fail) => {
    const h = {Host: host, ...headers}
    const buf = body === undefined ? null : Buffer.from(body)
    if (buf && h['Content-Length'] === undefined) h['Content-Length'] = buf.length
    const req = request({host: '127.0.0.1', port, method, path, headers: h, agent: false}, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        ok({status: res.statusCode, json, text, headers: res.headers})
      })
    })
    req.on('error', fail)
    req.setTimeout(120000, () => req.destroy(new Error('request timeout')))
    req.end(buf)
  })
}

// disclosure: legacy suites run with every project public (they address each other by real id); tests/compartments.test.mjs passes 'restricted'.
export async function sandbox({council = {}, telemetry = {}, tag = 'mr-adv-', disclosure = 'public', config = {}, port: chosen} = {}) {
  const root = mkdtempSync(join(tmpdir(), tag))
  const home = join(root, 'home'), clockFile = join(root, 'clock')
  const owner = newToken(), enroll = newToken()
  const port = chosen ?? await freePort()
  mkdirSync(join(root, 'config'), {recursive: true})
  mkdirSync(join(root, 'data'), {recursive: true})
  mkdirSync(join(home, '.claude', 'state'), {recursive: true})
  writeFileSync(join(root, 'config', 'paths.json'), JSON.stringify({data: join(root, 'data')}))
  writeFileSync(join(root, 'config', 'auth.json'), JSON.stringify({owner: hashToken(owner), enroll: hashToken(enroll)}))
  writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({
    port, approval: {auto_approve_under: [join(root, 'repos')]}, council, compartments: {default_disclosure: disclosure},
    telemetry: {claude: {reader: null, cache: join(home, '.claude', 'state', 'usage.json')}, codex: {sessions: join(root, 'codex')}, ...telemetry}, ...config}))
  writeFileSync(clockFile, String(T0 + DEBATE))
  const env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file', MR_TEST_CLOCK_FILE: clockFile, MR_HOME_OVERRIDE: home,
    CODEX_HOME: join(root, 'codexhome'), APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata')}
  delete env.MR_TEST_SPEED
  const paths = resolvePaths(env)
  if (!paths.sandbox || !paths.db.startsWith(root) || port === LIVE_PORT) throw Error('sandbox escaped')
  const cores = [], daemons = []
  const sb = {
    root, home, port, livePort: port, paths, env, owner, enroll, T0,
    setClock: t => writeFileSync(clockFile, String(t)),
    hour: (h, sec = DEBATE) => sb.setClock(T0 + h * HOUR + sec),
    epoch: (h = 0) => T0 / HOUR + h,
    core(opts) { const c = createCore(paths, env, opts); cores.push(c); return c },
    closeCore(c) { c.close(); cores.splice(cores.indexOf(c), 1) },
    git(cwd, ...a) { return execFileSync('git', ['-C', cwd, ...a], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}) },
    repo(name, base = 'repos', {commit = false} = {}) {
      const d = join(root, base, name)
      mkdirSync(d, {recursive: true})
      sb.git(d, 'init', '-q')
      if (commit) sb.git(d, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
      return d
    },
    // Registers a synthetic project through the enrollment token and returns an actor handle.
    project(core, name, {provider = 'claude', dir = null, token = enroll, session = 's-' + name} = {}) {
      dir ??= sb.repo(name)
      const r = core.handle(token, 'register', {root: dir, worktree: dir, provider, session})
      return sb.actor(core, r.project, r.key, dir, r)
    },
    actor(core, id, key, dir, reg) {
      const a = {id, key, dir, reg, core}
      a.call = (op, args = {}, idem) => core.handle(a.key, op, args, {idempotencyKey: idem})
      a.code = (op, args = {}, idem) => codeOf(() => a.call(op, args, idem))
      return a
    },
    // n projects named app1..appN; optional owner weights/floors applied before the council freezes.
    fleet(core, n, {weights = [], floors = [], provider = 'claude'} = {}) {
      const list = Array.from({length: n}, (_, i) => sb.project(core, 'app' + (i + 1), {provider}))
      list.forEach((p, i) => {
        if (weights[i] !== undefined || floors[i] !== undefined)
          core.handle(owner, 'approve', {project: p.id, ...(weights[i] !== undefined ? {weight: weights[i]} : {}), ...(floors[i] !== undefined ? {floor: floors[i]} : {})})
      })
      return list
    },
    ownerCall: (core, op, args = {}) => core.handle(owner, op, args),
    councilRows: (core) => core.db.prepare('SELECT pool,epoch,state FROM councils ORDER BY pool,epoch').all(),
    storedState: (core, epoch, pool = 'claude') => { const r = core.db.prepare('SELECT state FROM councils WHERE pool=? AND epoch=?').get(pool, epoch); return r ? JSON.parse(r.state) : null },
    writeClaudeCache: obj => writeFileSync(join(home, '.claude', 'state', 'usage.json'), typeof obj === 'string' ? obj : JSON.stringify(obj)),
    writeCodexLog: lines => {
      const t = new Date(), d = join(root, 'codex', String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0'))
      mkdirSync(d, {recursive: true})
      writeFileSync(join(d, 'rollout-test.jsonl'), lines.join('\n') + '\n')
    },
    async startDaemon() {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'daemon', 'run'], {env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
      let out = '', err = ''
      child.stdout.on('data', d => out += d)
      child.stderr.on('data', d => err += d)
      const exited = new Promise(r => child.once('exit', (code, sig) => r({code, sig})))
      const d = {child, get port() { return sb.livePort }, exited, out: () => out, err: () => err,
        api: (token, op, args = {}, o = {}) => sb.api(token, op, args, o),
        async stop() {
          if (child.exitCode === null && child.signalCode === null) {
            try { await sb.api(owner, 'shutdown', {}) } catch {}
            await Promise.race([exited, bound(30000)])
            if (child.exitCode === null && child.signalCode === null) child.kill()
          }
          await Promise.race([exited, bound(5000)])
        },
        async kill() { child.kill('SIGKILL'); await Promise.race([exited, bound(5000)]) }}
      daemons.push(d)
      // Waits for the ready line or an exit; the bound only separates a hang from a slow host.
      for (const deadline = Date.now() + 120000; Date.now() < deadline;) {
        const ready = /daemon on http:\/\/127\.0\.0\.1:(\d+)\//.exec(out)
        // Another process can take the port between freePort() and the daemon's bind; the daemon then falls back, so follow it.
        if (ready) { sb.livePort = Number(ready[1]); return d }
        if (child.exitCode !== null) throw Error('daemon exited early: ' + out + err)
        await sleep(100)
      }
      throw Error('daemon did not start: ' + out + err)
    },
    async api(token, op, args = {}, {key, headers = {}, method = 'POST'} = {}) {
      const h = {'Content-Type': 'application/json', ...headers}
      if (token) h.Authorization = 'Bearer ' + token
      if (key) h['Idempotency-Key'] = key
      const r = await raw(sb.livePort, {method, path: '/v1/' + op, headers: h, body: method === 'POST' ? JSON.stringify(args) : undefined})
      return {status: r.status, ok: r.json?.ok, data: r.json?.data, error: r.json?.error, json: r.json}
    },
    async cleanup() {
      for (const d of daemons) { try { await d.stop() } catch {} }
      for (const c of cores) { try { c.close() } catch {} }
      try { rmSync(root, {recursive: true, force: true, maxRetries: 8, retryDelay: 250}) } catch (e) { console.error('cleanup left', root, e.code) }
    },
  }
  return sb
}
export {existsSync, readFileSync}
