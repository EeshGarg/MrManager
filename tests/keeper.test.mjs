// Enrollment continuity regression tests. Temp dirs, fake clock, fake client: no real daemon, no model calls.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {acquireLock, cycle, run, nextDelay, classify, councilEligible, votingWeight, computeGrant, detectLegacyKeepers, autostartEntry, status,
  keeperSession, INTERVAL_MS, BACKOFF_CAP_MS, BACKOFF_START_MS, LOCK_STALE_MS} from '../lib/keeper.mjs'

const T0 = Date.parse('2030-01-01T00:00:00Z')
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'keeper-')); return {d, done: () => rmSync(d, {recursive: true, force: true})} }
const P = {id: 'demo-abc123', root: '/work/demo'}
const DISC = (o = {}) => ({version: '1.0.0', api: {endpoint: 'http://127.0.0.1:48740/v1'}, ...o})

// Fake daemon: tracks registered sessions; restart() wipes them; discovery can change.
function fakeDaemon() {
  const s = {up: true, sessions: new Set(), disc: DISC(), calls: [], discSeen: [], token: 't1', discOk: true}
  s.client = {
    discovery: () => (s.discOk ? s.disc : null),
    ping: async d => { s.discSeen.push(d); return s.up },
    register: async (d, {session}) => { s.calls.push('register'); if (!s.up) throw Object.assign(Error('x'), {code: 'E_UNAVAILABLE'}); s.sessions.add(session); return {status: 'REGISTERED'} },
    heartbeat: async (d, a) => { s.calls.push('heartbeat:' + a.kind); if (!s.up) throw Object.assign(Error('x'), {code: 'E_UNAVAILABLE'})
      if (!s.sessions.has(a.session)) throw Object.assign(Error('x'), {code: 'E_NOT_REGISTERED'}); return {}} ,
  }
  s.restart = () => { s.sessions.clear() }
  return s
}
const mkLock = (dir, o = {}) => acquireLock({lockDir: dir, projectId: P.id, root: P.root, now: () => T0, ...o})

test('lock is exclusive: second keeper for same project is refused, other project is not', () => {
  const t = tmp()
  try {
    const a = mkLock(t.d, {pid: 1111, alive: () => true})
    assert.equal(a.acquired, true)
    const b = mkLock(t.d, {pid: 2222, alive: () => true})
    assert.equal(b.acquired, false); assert.equal(b.reason, 'running'); assert.equal(b.holder.pid, 1111)
    assert.equal(acquireLock({lockDir: t.d, projectId: 'other-000000', root: '/x', pid: 3333, now: () => T0, alive: () => true}).acquired, true)
    const body = JSON.parse(readFileSync(join(t.d, `keeper-${P.id}.lock`), 'utf8'))
    assert.deepEqual(['pid', 'started', 'version', 'root'].every(k => k in body), true)
    a.release(); assert.equal(existsSync(join(t.d, `keeper-${P.id}.lock`)), false)
  } finally { t.done() }
})

test('stale takeover: dead pid is replaced atomically; live pid with a stale heartbeat too; live fresh pid is not', () => {
  const t = tmp()
  try {
    mkLock(t.d, {pid: 1111, alive: () => true})
    const dead = mkLock(t.d, {pid: 2222, alive: p => p !== 1111})
    assert.equal(dead.acquired, true); assert.equal(dead.takeover.why, 'dead-pid'); assert.equal(dead.takeover.from, 1111)
    // wedged: pid alive but its last cycle is older than LOCK_STALE_MS
    writeFileSync(join(t.d, `keeper-${P.id}.json`), JSON.stringify({project: P.id, last_cycle_ms: T0 - LOCK_STALE_MS - 1}))
    const wedged = acquireLock({lockDir: t.d, projectId: P.id, root: P.root, pid: 3333, now: () => T0, alive: () => true})
    assert.equal(wedged.acquired, true); assert.equal(wedged.takeover.why, 'stale-heartbeat')
    writeFileSync(join(t.d, `keeper-${P.id}.json`), JSON.stringify({project: P.id, last_cycle_ms: T0 - 1000}))
    const fresh = acquireLock({lockDir: t.d, projectId: P.id, root: P.root, pid: 4444, now: () => T0, alive: () => true})
    assert.equal(fresh.acquired, false)
    // takeover leaves exactly one lock file with the winner's pid
    assert.equal(JSON.parse(readFileSync(join(t.d, `keeper-${P.id}.lock`), 'utf8')).pid, 3333)
  } finally { t.done() }
})

test('crash recovery: a crashed keeper (lock left behind) is replaced and registration resumes', async () => {
  const t = tmp()
  try {
    mkLock(t.d, {pid: 1111, alive: () => true})          // "crashed": lock remains, process gone
    const d = fakeDaemon()
    const r = await run({lockDir: t.d, project: P, client: d.client, now: () => T0, sleep: async () => {}, alive: p => p !== 1111, maxCycles: 2})
    assert.equal(r.started, true); assert.deepEqual(d.calls, ['register', 'heartbeat:keeper'])
    assert.equal(existsSync(join(t.d, `keeper-${P.id}.lock`)), false, 'released on exit')
  } finally { t.done() }
})

test('daemon restart: lapsed session re-registers on the next cycle; daemon down backs off then recovers', async () => {
  const d = fakeDaemon(), st = {}, sess = keeperSession(P.id)
  assert.equal((await cycle(st, {client: d.client, session: sess})).action, 'register')
  assert.equal((await cycle(st, {client: d.client, session: sess})).action, 'heartbeat')
  d.restart()                                              // sessions lost, daemon up
  const r = await cycle(st, {client: d.client, session: sess})
  assert.equal(r.action, 'register'); assert.equal(r.ok, true)
  d.up = false
  const down = await cycle(st, {client: d.client, session: sess})
  assert.equal(down.ok, false); assert.equal(down.code, 'E_UNAVAILABLE'); assert.equal(st.registered, false)
  d.up = true
  assert.equal((await cycle(st, {client: d.client, session: sess})).action, 'register')
})

test('discovery is re-read every cycle: port/token change is picked up, missing discovery is survivable', async () => {
  const d = fakeDaemon(), st = {}, sess = keeperSession(P.id)
  await cycle(st, {client: d.client, session: sess})
  d.disc = DISC({api: {endpoint: 'http://127.0.0.1:50000/v1'}})
  const r = await cycle(st, {client: d.client, session: sess})
  assert.equal(d.discSeen.at(-1).api.endpoint, 'http://127.0.0.1:50000/v1')
  assert.equal(r.action, 'register', 'port change forces rejoin')
  d.discOk = false
  const none = await cycle(st, {client: d.client, session: sess})
  assert.deepEqual([none.ok, none.code], [false, 'no-discovery'])
  d.discOk = true
  assert.equal((await cycle(st, {client: d.client, session: sess})).ok, true)
})

test('upgrade (version change in discovery) forces re-registration; E_AUTH also re-registers', async () => {
  const d = fakeDaemon(), st = {}, sess = keeperSession(P.id)
  await cycle(st, {client: d.client, session: sess}); await cycle(st, {client: d.client, session: sess})
  d.disc = DISC({version: '1.1.0'})
  const r = await cycle(st, {client: d.client, session: sess})
  assert.equal(r.action, 'register'); assert.ok(st.upgrade)
  let first = true
  d.client.heartbeat = async () => { if (first) { first = false; throw Object.assign(Error('k'), {code: 'E_AUTH'}) } return {} }
  assert.equal((await cycle(st, {client: d.client, session: sess})).action, 'register')
})

test('backoff doubles from 5 s, is capped at 60 s, and resets after success; healthy cadence is 60 s', async () => {
  let b = BACKOFF_START_MS; const waits = []
  for (let i = 0; i < 8; i++) { const n = nextDelay(false, b); waits.push(n.wait); b = n.backoff }
  assert.deepEqual(waits, [5000, 10000, 20000, 40000, 60000, 60000, 60000, 60000])
  assert.ok(Math.max(...waits) <= BACKOFF_CAP_MS)
  assert.deepEqual(nextDelay(true, 60000), {wait: INTERVAL_MS, backoff: BACKOFF_START_MS})
  // end-to-end through run(): sleeps observed
  const t = tmp()
  try {
    const d = fakeDaemon(); d.up = false; const sleeps = []
    await run({lockDir: t.d, project: P, client: d.client, now: () => T0, sleep: async ms => sleeps.push(ms), maxCycles: 7})
    assert.deepEqual(sleeps, [5000, 10000, 20000, 40000, 60000, 60000])
  } finally { t.done() }
})

test('duplicate-legacy refusal: a live legacy keeper blocks start; a dead one does not; other repos are ignored', async () => {
  const t = tmp()
  try {
    const local = join(t.d, 'local'), kd = join(local, 'demo', 'keeper'); mkdirSync(kd, {recursive: true})
    writeFileSync(join(kd, 'mrm-keeper.pid'), '4242'); writeFileSync(join(kd, 'mrm-keeper.json'), JSON.stringify({project: P.id}))
    const live = detectLegacyKeepers('/work/demo', {localAppData: local, projectId: P.id, alive: () => true})
    assert.equal(live.length, 1); assert.equal(live[0].pid, 4242); assert.equal(live[0].alive, true)
    assert.deepEqual(detectLegacyKeepers('/work/unrelated', {localAppData: local, projectId: 'zzz-000000', alive: () => true}), [])
    const d = fakeDaemon()
    const refused = await run({lockDir: join(t.d, 'locks'), project: P, client: d.client, now: () => T0, sleep: async () => {}, maxCycles: 1,
      legacy: () => detectLegacyKeepers('/work/demo', {localAppData: local, projectId: P.id, alive: () => true})})
    assert.equal(refused.started, false); assert.equal(refused.reason, 'legacy-keeper-running'); assert.deepEqual(d.calls, [])
    const ok = await run({lockDir: join(t.d, 'locks'), project: P, client: d.client, now: () => T0, sleep: async () => {}, maxCycles: 1,
      legacy: () => detectLegacyKeepers('/work/demo', {localAppData: local, projectId: P.id, alive: () => false})})
    assert.equal(ok.started, true)
  } finally { t.done() }
})

test('keeper-only heartbeats are never an AI session, council eligibility, voting weight or compute grant', () => {
  const project = {id: P.id, status: 'REGISTERED'}
  const sessions = [{id: keeperSession(P.id), client: 'keeper', seen: T0 - 5000}, {id: 'k2', kind: 'keeper', seen: T0 - 1000}]
  const keeper = {seen: T0 - 1000}
  const c = classify({project, sessions, keeper, workloads: [{active: true, seen: T0, source: 'keeper'}], now: T0})
  assert.equal(c.registered, true); assert.equal(c.service_reachable, true)
  assert.equal(c.active_session, false); assert.equal(c.executing_workload, false)
  assert.match(c.reasons.active_session, /only keeper/)
  assert.equal(councilEligible({project, sessions, keeper, now: T0}).eligible, false)
  assert.equal(votingWeight({project, sessions, keeper, now: T0}, 10), 0)
  assert.equal(computeGrant({project, sessions, keeper, now: T0}, 50), 0)
  // no sessions at all, fresh keeper
  assert.equal(councilEligible({project, sessions: [], keeper, now: T0}).eligible, false)
})

test('classify separates the four states; a real session grants eligibility, a stale one does not', () => {
  const project = {id: P.id, status: 'REGISTERED'}
  const real = {id: 'mcp-claude-1', client: 'mcp', seen: T0 - 10_000}
  const c = classify({project, sessions: [real], keeper: null, workloads: [{active: true, seen: T0 - 60_000}], now: T0})
  assert.deepEqual([c.registered, c.service_reachable, c.active_session, c.executing_workload], [true, false, true, true])
  assert.equal(councilEligible({project, sessions: [real], now: T0}).eligible, true)
  assert.equal(votingWeight({project, sessions: [real], now: T0}, 10), 10)
  const stale = classify({project, sessions: [{...real, seen: T0 - 10 * 60_000}], now: T0})
  assert.equal(stale.active_session, false)
  // workload reports without a live session do not count as executing
  assert.equal(classify({project, sessions: [], workloads: [{active: true, seen: T0}], now: T0}).executing_workload, false)
  // pending projects are not registered, so never eligible even with a session
  assert.equal(councilEligible({project: {id: P.id, status: 'PENDING_APPROVAL'}, sessions: [real], now: T0}).eligible, false)
  // epoch-seconds timestamps are accepted
  assert.equal(classify({project, sessions: [{id: 'a', seen: Math.floor(T0 / 1000) - 5}], now: T0}).active_session, true)
})

test('autostartEntry produces the HKCU Run command without touching the registry', () => {
  const e = autostartEntry('/work/demo', {app: 'C:\\Apps\\MrManager\\current'})
  assert.equal(e.key, 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run')
  assert.equal(e.command, 'conhost.exe --headless node "C:\\Apps\\MrManager\\current\\mr.mjs" keeper run --root "/work/demo"')
  assert.match(e.name, /^MrManagerKeeper-demo-[0-9a-f]{8}$/)
  const other = autostartEntry('/elsewhere/demo', {app: 'C:\\Apps\\MrManager\\current'})
  assert.notEqual(other.name, e.name, 'same folder name in different roots must not collide')
  assert.equal(autostartEntry('/work/demo/').name, e.name, 'trailing separator does not change identity')
  assert.match(autostartEntry('C:\\').command, /--root "C:\\\."$/, 'drive root does not escape the closing quote')
})

test('status lists keepers with pid, alive, last_cycle, last_result, version; heartbeat declares kind keeper', async () => {
  const t = tmp()
  try {
    const d = fakeDaemon()
    await run({lockDir: t.d, project: P, client: d.client, now: () => T0, sleep: async () => {}, maxCycles: 2, version: '9.9.9'})
    assert.ok(d.calls.includes('heartbeat:keeper'))
    // lock released at exit => alive false; simulate a live keeper by re-acquiring
    const lock = mkLock(t.d, {pid: 5555, alive: () => true, version: '9.9.9'})
    const s = status(t.d, {now: () => T0 + 30_000, alive: () => true})
    assert.equal(s.keepers.length, 1)
    const k = s.keepers[0]
    assert.deepEqual([k.project, k.pid, k.alive, k.last_result, k.version, k.last_cycle_age_s, k.registered], [P.id, 5555, true, 'ok', '9.9.9', 30, true])
    lock.release()
    assert.equal(status(t.d, {now: () => T0, alive: () => true}).keepers[0].alive, false)
    assert.deepEqual(status(join(t.d, 'missing')).keepers, [])
  } finally { t.done() }
})
