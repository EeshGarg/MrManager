// node --test test.mjs   (synthetic projects only; sandboxed under a temp MR_ROOT; never touches live paths)
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync} from 'node:fs'
import {createServer} from 'node:net'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {apply, start, close, baseline, reroster, phase} from './council.mjs'
import {snapshot} from './monitor.mjs'
import {validate} from './lib/schema.mjs'
import {OPS} from './lib/ops.mjs'
import {parseCodexLine} from './lib/telemetry.mjs'
import {redactRemote} from './lib/identity.mjs'

// Raw HTTP for the wire-level checks, one connection per request (agent: false sends Connection: close). Global fetch pools
// keep-alive sockets, and the synchronous CLI calls between requests block this event loop for seconds: the daemon closes the
// idle socket (5 s default) without fetch noticing, the next request reuses it and fails with ECONNRESET under load.
const rawFetch = (url, {method = 'GET', headers = {}, body} = {}) => new Promise((resolve, reject) => {
  const r = request(url, {method, headers, agent: false}, resp => {
    let d = ''; resp.setEncoding('utf8'); resp.on('data', c => { d += c })
    resp.on('end', () => resolve({status: resp.statusCode, json: async () => JSON.parse(d)}))
  })
  r.on('error', reject)
  if (body != null) r.write(body)
  r.end()
})

const roster = {a: {weight: 60, floor: 30}, b: {weight: 25, floor: 10}, c: {weight: 15, floor: 5}}
const plan = {epoch: 0, shares: {a: 40, b: 40, c: 20}, reason: 'test'}

test('both chambers required, ballot frozen, one ballot per project, plan governs next hour', () => {
  for (const order of ['abc', 'bca']) {
    const s = start(roster, 0)
    apply(s, 'b', 'propose', plan, 0)
    assert.throws(() => apply(s, 'b', 'propose', plan, 10))
    apply(s, 'b', 'propose', plan, 1200)
    assert.throws(() => apply(s, 'a', 'propose', plan, 2400))
    for (const [i, id] of [...order].entries()) {
      const vote = () => apply(s, id, 'vote', {epoch: 0, choice: 'b'}, 2550)
      if (!s.passed) vote()
      assert.throws(vote)
      assert.equal(s.passed, i >= (order === 'abc' ? 1 : 2) ? 'b' : null)
    }
    assert.deepEqual(s.shares, {a: 60, b: 25, c: 15}, 'current hour unchanged')
    const next = start(roster, 1, close(s))
    assert.deepEqual(next.shares, plan.shares)
    assert.equal(next.source, 'carried')
    assert.deepEqual(start(roster, 2, close(next)).shares, plan.shares, 'carries over while nothing new passes')
  }
})
test('invalid floor, total, stale epoch and unknown identity fail', () => {
  const s = start(roster, 0)
  for (const shares of [{a: 20, b: 60, c: 20}, {a: 50, b: 30, c: 30}]) assert.throws(() => apply(s, 'a', 'propose', {...plan, shares}, 100))
  assert.throws(() => apply(s, 'z', 'propose', plan, 10))
  assert.throws(() => apply(s, 'a', 'propose', plan, 3600))
  assert.throws(() => apply(s, 'a', 'propose', {...plan, reason: 'x '.repeat(151)}, 10))
})
test('transfer lifecycle: request, counter, accept, reject, cancel, expire, protected reserve', () => {
  const s = start(roster, 0)
  apply(s, 'b', 'request', {epoch: 0, from: 'a', points: 40}, 10)
  const r = (actor, a) => apply(s, actor, 'respond', {epoch: 0, id: '1', ...a}, 11)
  assert.throws(() => r('b', {action: 'ACCEPT'}), /donor/)
  assert.throws(() => r('a', {action: 'ACCEPT'}), /protected reserve/)
  r('a', {action: 'COUNTER', points: 10})
  assert.throws(() => r('a', {action: 'ACCEPT'}), /requester/)
  r('b', {action: 'ACCEPT'})
  assert.deepEqual(s.shares, {a: 50, b: 35, c: 15})
  assert.throws(() => r('a', {action: 'ACCEPT'}), /closed/)
  apply(s, 'c', 'request', {epoch: 0, from: 'b', points: 5}, 12)
  apply(s, 'c', 'cancel', {epoch: 0, id: '2'}, 13)
  apply(s, 'c', 'request', {epoch: 0, from: 'b', points: 5}, 14)
  close(s)
  assert.equal(s.requests['2'].status, 'CANCELLED')
  assert.equal(s.requests['3'].status, 'EXPIRED')
})
test('baseline normalises arbitrary weights; roster open until first action', () => {
  assert.deepEqual(baseline({x: {weight: 1, floor: 0}, y: {weight: 1, floor: 0}, z: {weight: 1, floor: 0}}), {x: 34, y: 33, z: 33})
  let s = start({x: {weight: 10, floor: 0}}, 0)
  s = reroster(s, {x: {weight: 10, floor: 0}, y: {weight: 10, floor: 0}}, null)
  assert.deepEqual(s.shares, {x: 50, y: 50})
  apply(s, 'x', 'propose', {epoch: 0, shares: {x: 60, y: 40}, reason: 'go'}, 5)
  assert.equal(reroster(s, {x: {weight: 10, floor: 0}}, null), s, 'frozen after first proposal')
  assert.equal(phase(2400), 'vote')
})
test('telemetry: windows independent, resets invalidate rate, Codex log parsing', () => {
  const w = {used_percentage: 5, captured_at: 900, resets_at: 2000}
  const first = snapshot({windows: {five_hour: w, seven_day: w}}, 1000)
  assert.equal(first.ready, true)
  const mixed = snapshot({windows: {five_hour: {...w, captured_at: 1300, resets_at: 3000, used_percentage: 10}, seven_day: w}}, 1300, first)
  assert.equal(mixed.ready, false)
  assert.equal(mixed.windows.five_hour.pointsPerHour, null)
  assert.equal(snapshot({}, 10).ready, false)
  const line = JSON.stringify({timestamp: '2026-12-09T03:22:56.849Z', payload: {type: 'token_count', rate_limits: {primary: {used_percent: 17, window_minutes: 300, resets_at: 1796804308}, secondary: {used_percent: 12, window_minutes: 10080, resets_at: 1797372701}}}})
  const c = parseCodexLine(line)
  assert.equal(c.windows.five_hour.used_percentage, 17)
  assert.equal(c.windows.seven_day.used_percentage, 12)
})
test('schema validation and redaction', () => {
  assert.throws(() => validate(OPS.vote.input, {epoch: 1, choice: 'a', extra: 1}))
  assert.throws(() => validate(OPS.heartbeat.input, {session: 'bad session!'}))
  validate(OPS.propose.input, {epoch: 1, shares: {a: 100}, reason: 'ok'})
  assert.equal(redactRemote('https://user:tok@github.com/x/y.git'), 'https://github.com/x/y.git')
})

test('sandboxed install, registration, MCP, live council, transfers, restart, uninstall', {timeout: 900000}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-it-'))
  // Ask the OS for a bindable port. A fixed random range hits Windows excluded port ranges (EACCES) a few percent of the time.
  const port = await new Promise((res, rej) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }).on('error', rej) })
  const clock = join(root, 'clock')
  const home = join(root, 'home')
  const T0 = 1800000000 - 1800000000 % 3600 + 3600 * 10   // aligned synthetic hour
  const setClock = t => writeFileSync(clock, String(t))
  setClock(T0 + 10)
  const env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file', MR_TEST_CLOCK_FILE: clock, MR_HOME_OVERRIDE: home}
  mkdirSync(join(root, 'config'), {recursive: true})
  writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({port, approval: {auto_approve_under: [join(root, 'repos')]}, compartments: {default_disclosure: 'public'}, telemetry: {claude: {reader: null}, codex: {}}}))
  mkdirSync(join(home, '.claude', 'state'), {recursive: true})
  writeFileSync(join(home, '.claude', 'state', 'usage.json'), JSON.stringify({updated_at: T0, windows: {five_hour: {used_percentage: 20, captured_at: T0, resets_at: T0 + 9000}, seven_day: {used_percentage: 30, captured_at: T0, resets_at: T0 + 400000}}}))
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']})
  const repo = (base, name) => { const d = join(root, base, name); mkdirSync(d, {recursive: true}); git(d, 'init', '-q'); git(d, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'); return d }
  const [A, B, Cr] = ['alpha', 'beta', 'gamma'].map(n => repo('repos', n))
  const OUT = repo('outside', 'delta')
  const mr = (cwd, ...args) => {
    try { return JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'mr.mjs'), ...args], {cwd, env, encoding: 'utf8', timeout: 300000})) }
    catch (e) { if (e.stdout) return JSON.parse(e.stdout); throw e }
  }
  const callLog = []   // diagnostics only: printed when the test fails (see the catch below)
  const installed = (cwd, ...args) => {
    let out
    try { out = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'app', 'current', 'mr.mjs'), ...args], {cwd, env, encoding: 'utf8', timeout: 300000})) }
    catch (e) { if (e.stdout) out = JSON.parse(e.stdout); else throw e }
    callLog.push(`${new Date().toISOString()} ${cwd.split(/[\\/]/).pop()} ${args.join(' ').slice(0, 80)} -> ${JSON.stringify(out).slice(0, 300)}`)
    return out
  }
  let mcpProc = null
  try {
    const ins = mr(root, 'install')
    assert.equal(ins.installed, '0.18.9', JSON.stringify(ins))
    // Readiness, not a point-in-time read: install reports whether the daemon answered within its start window and
    // discovery.json is published by the daemon itself after it listens (see docs/KNOWN-ISSUES.md). Bounded wait.
    let disc
    for (let i = 0; i < 600; i++) {
      disc = JSON.parse(readFileSync(join(root, 'state', 'discovery.json'), 'utf8'))
      if (disc.daemon.running === true) break
      await new Promise(r => setTimeout(r, 100))
    }
    assert.equal(disc.daemon.running, true, 'daemon never published itself within 60 s; install steps: ' + JSON.stringify(ins.steps))
    assert.ok(!/[a-f0-9]{64}/.test(JSON.stringify(disc)), 'discovery has no secrets')
    assert.equal(mr(root, 'verify').ok, true)

    const ids = {}
    for (const [d, n] of [[A, 'a'], [B, 'b'], [Cr, 'c']]) {
      const r = installed(d, 'register', '--root', '.', '--provider', 'claude')
      assert.ok(['REGISTERED', 'QUEUED'].includes(r.status), JSON.stringify(r))
      ids[n] = r.project
    }
    const stA = installed(A, 'status')
    assert.equal(stA.caller?.pools?.claude, 'REGISTERED', 'status: ' + JSON.stringify(stA))
    // Same logical project across worktrees; second session does not add a voter.
    git(A, 'worktree', 'add', '-q', join(root, 'wt-alpha'))
    assert.equal(installed(join(root, 'wt-alpha'), 'register', '--provider', 'claude').project, ids.a)
    // Outside the approved root: pending until the owner approves.
    const pend = installed(OUT, 'register')
    assert.equal(pend.status, 'PENDING_APPROVAL')
    assert.equal(installed(OUT, 'allocation').error.code, 'E_NOT_REGISTERED')
    assert.equal(installed(root, 'approve', pend.project).status, 'APPROVED')

    // Telemetry from the (synthetic) monitor cache, provider-reported.
    const usage = installed(A, 'usage')
    assert.equal(usage.pools.claude.windows.five_hour.used, 20)
    assert.equal(usage.pools.claude.ready, true)

    // MCP: tools exclude owner operations; calls act as the repo's project; auto-registration.
    const mcp = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'app', 'current', 'mr.mjs'), 'mcp', '--provider', 'claude'], {cwd: B, env})
    let buf = ''
    const replies = []
    mcp.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { replies.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) } })
    const rpc = (id, method, params) => mcp.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n')
    rpc(1, 'initialize', {protocolVersion: '2025-06-18'}); rpc(2, 'tools/list'); rpc(3, 'tools/call', {name: 'allocation', arguments: {}})
    mcpProc = mcp
    for (let i = 0; i < 3000 && replies.length < 3 && mcp.exitCode === null; i++) await new Promise(r => setTimeout(r, 100))   // bounded 300 s: a loaded host starts node slowly
    const byId = Object.fromEntries(replies.map(r => [r.id, r.result]))
    assert.equal(byId[1].protocolVersion, '2025-06-18')
    assert.ok(!byId[2].tools.some(t => ['approve', 'deny', 'projects', 'shutdown'].includes(t.name)))
    assert.equal(byId[3]?.structuredContent?.project, ids.b, JSON.stringify(byId[3]))
    const mcpExit = new Promise(r => mcp.on('exit', r))
    mcp.stdin.end()
    await mcpExit

    // Council: roster = the three active projects (delta approved but has no live session yet).
    const c0 = installed(A, 'council')
    assert.deepEqual(Object.keys(c0.roster).sort(), [ids.a, ids.b, ids.c].sort())
    installed(A, 'statement', '--task', 'release', '--requested', '50', '--minimum', '30')
    const shares = `${ids.a}=50,${ids.b}=30,${ids.c}=20`
    installed(A, 'propose', '--shares', shares, '--reason', 'Release tests need capacity')
    setClock(T0 + 2450)
    const v1 = installed(A, 'vote', ids.a)
    assert.equal(v1.council?.passed, null, 'vote: ' + JSON.stringify(v1))
    // Restart the daemon mid-vote: state must survive.
    const restarted = installed(root, 'daemon', 'restart')
    assert.equal(restarted.running, true, 'restart: ' + JSON.stringify(restarted))
    const v2 = installed(B, 'vote', ids.a)
    assert.equal(v2.council?.passed, ids.a, 'vote after restart: ' + JSON.stringify(v2))
    assert.equal(installed(Cr, 'vote', ids.a).error.code, 'E_CONFLICT')
    // Transfers within the current hour.
    const req = installed(Cr, 'request', ids.b, '5')
    installed(B, 'respond', req.id, 'counter', '3')
    assert.equal(installed(Cr, 'respond', req.id, 'accept').council.shares[ids.c], 36)
    // Next hour: passed plan governs the full hour.
    setClock(T0 + 3600 + 10)
    const al = installed(A, 'allocation')
    assert.equal(al.pools.claude.share, 50, JSON.stringify(al))
    assert.equal(al.pools.claude.source, 'carried')
    assert.ok(existsSync(join(root, 'data', 'councils', 'claude')), 'transcripts written to data folder')

    // Idempotent mutation replay over raw HTTP, on the port the daemon published: if another process took the configured one
    // after it was picked above, the daemon is on a fallback port.
    const livePort = JSON.parse(readFileSync(join(root, 'state', 'discovery.json'), 'utf8')).daemon.port
    const key = readFileSync(join(root, 'config', 'credentials', `project-${ids.a}.secret`), 'utf8')
    const tok = JSON.parse(key).value
    const post = () => rawFetch(`http://127.0.0.1:${livePort}/v1/report`, {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + tok, 'Idempotency-Key': 'k1'}, body: JSON.stringify({event: 'e1', tokens: 100, tasks: 2})}).then(r => r.json())
    const p1 = await post()
    assert.equal(p1.data?.recorded, true, 'report: ' + JSON.stringify(p1))
    assert.equal((await post()).data.replayed, true)
    // Review regressions: same key + different arguments conflicts; enrollment cannot rotate an existing key.
    const post2 = await rawFetch(`http://127.0.0.1:${livePort}/v1/report`, {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + tok, 'Idempotency-Key': 'k1'}, body: JSON.stringify({event: 'e2', tokens: 7})}).then(r => r.json())
    assert.equal(post2.error?.code, 'E_CONFLICT', 'report2: ' + JSON.stringify(post2))
    const enroll = JSON.parse(readFileSync(join(root, 'config', 'credentials', 'enroll.secret'), 'utf8')).value
    const hijack = await rawFetch(`http://127.0.0.1:${livePort}/v1/register`, {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + enroll}, body: JSON.stringify({root: A, provider: 'claude', session: 'x1'})}).then(r => r.json())
    assert.equal(hijack.data?.status, 'KEY_EXISTS', 'hijack: ' + JSON.stringify(hijack))
    assert.equal(hijack.data.key, null)
    const hA = installed(A, 'health')
    assert.equal(hA.project, ids.a, 'original key still valid: ' + JSON.stringify(hA))
    const unc = await rawFetch(`http://127.0.0.1:${livePort}/v1/register`, {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + enroll}, body: JSON.stringify({root: '\\\\server\\share', provider: 'claude', session: 'x2'})}).then(r => r.json())
    assert.equal(unc.error.code, 'E_INVALID')
    assert.equal((await rawFetch(`http://127.0.0.1:${livePort}/v1/health`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'})).status, 401)
    assert.equal(installed(A, 'economics').self_reported.rows[0].tokens_per_task, 50)
    assert.ok(installed(A, 'checkpoint', '--label', 'pause', '--summary', 'halfway').id)
    assert.equal(installed(A, 'channel').configured, false)
    assert.ok(Array.isArray(installed(A, 'staffing').productivity.hours))
    const hwx = installed(A, 'hardware')
    assert.ok(hwx.cpu_count > 0 && hwx.mem_free_ratio > 0, JSON.stringify(hwx))
    const st = installed(A, 'staffing', '--level', '3', '--active', 'development=4', '--queue', 'development=20')
    assert.equal(st.level, 3, JSON.stringify(st))
    // Sandbox clock is in 2027, after the Rapid Fire policy window: falls back to the 1x ceiling by design.
    assert.equal(st.per_role.development.authorized, 10, JSON.stringify(st.per_role))
    assert.ok(st.reasons.some(r => r.startsWith('rapid_fire_inactive')))
    assert.ok(st.per_role.development.recommended <= st.per_role.development.authorized)
    assert.equal(installed(A, 'staffing', '--level', '2').error.code, 'E_INVALID')

    const stopped = installed(root, 'daemon', 'stop')
    assert.equal(stopped.stopped, true)
    assert.equal(stopped.forced, undefined, 'graceful shutdown, no forced kill')
    const un = installed(root, 'uninstall')
    assert.equal(un.uninstalled, true)
    assert.ok(!existsSync(join(root, 'app')) && existsSync(join(root, 'data', 'manager.sqlite')) && existsSync(join(root, 'config', 'config.json')))
  } catch (e) {
    console.error('DIAG last calls:\n' + callLog.slice(-8).join('\n'))
    try { console.error('DIAG daemon.log tail:\n' + readFileSync(join(root, 'state', 'logs', 'daemon.log'), 'utf8').split('\n').slice(-15).join('\n')) } catch {}
    throw e
  } finally {
    // A failed assertion must not leak the MCP child: it holds the sandbox open and hangs the whole test run.
    try { if (mcpProc && mcpProc.exitCode === null) mcpProc.kill() } catch {}
    try { execFileSync(process.execPath, [join(import.meta.dirname, 'mr.mjs'), 'daemon', 'stop'], {env, stdio: 'ignore', timeout: 60000}) } catch {}
    try { rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}) } catch (e) { console.error('cleanup left', root, e.code) }
  }
})
