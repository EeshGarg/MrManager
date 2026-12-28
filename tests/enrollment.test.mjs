// Enrollment-continuity regression tests against the REAL daemon (child process) in a sandbox.
// Sandbox only: temp MR_ROOT, random free port, fake clock via MR_TEST_CLOCK_FILE, file secret backend.
// node --disable-warning=ExperimentalWarning --test tests/enrollment.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {sandbox, T0, HOUR} from './helpers/sandbox.mjs'
import {call, registerHere, tokenFor, projectSecret} from '../lib/client.mjs'
import {readSecret, writeSecret, removeSecret} from '../lib/secrets.mjs'

process.env.MR_SECRET_BACKEND = 'file'   // client-side secret store: plain files, sandbox only
const sleep = ms => new Promise(r => setTimeout(r, ms))
// For the losing side of a race only: unref'd, so a generous bound does not keep the test process alive after the event arrived.
const bound = ms => new Promise(r => setTimeout(r, ms).unref())
const freePort = () => new Promise((ok, fail) => { const s = createServer(); s.on('error', fail); s.listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => ok(port)) }) })

async function setup(opts) {
  const sb = await sandbox({tag: 'mr-enroll-', ...opts})
  writeSecret(sb.paths, 'enroll', sb.enroll)   // what the installer provisions for the client
  const d = await sb.startDaemon()
  const c = (op, args, token) => call(sb.paths, op, args, {token: token ?? tokenFor(sb.paths, op, null), timeout: WAIT_MS})
  return {sb, d, c}
}
const WAIT_MS = 120000   // hang guard: how fast the daemon answers is not what these tests check
const keyOf = (sb, id) => readSecret(sb.paths, projectSecret(id))
const projCall = (sb, id, op, args = {}) => call(sb.paths, op, args, {token: keyOf(sb, id), timeout: WAIT_MS})
const owner = (sb, op, args = {}) => call(sb.paths, op, args, {token: sb.owner, timeout: WAIT_MS})
const list = async sb => (await owner(sb, 'projects')).projects
async function stopOwn(sb, d) { try { await owner(sb, 'shutdown') } catch {} ; await Promise.race([d.exited, bound(60000)]); if (d.child.exitCode === null) d.child.kill() ; await d.exited }
const errCode = async p => { try { await p; return null } catch (e) { return e.code } }

test('(1) daemon restart: same project id, still approved, key survives, expired session re-registers', async () => {
  const {sb, d} = await setup()
  let d2
  try {
    const dir = sb.repo('keep')
    const r1 = await registerHere(sb.paths, {root: dir, session: 's-one', client: 'cli'})
    assert.equal(r1.status === 'REGISTERED' || r1.status === 'DEGRADED' || r1.status === 'QUEUED', true, r1.status)
    const id = r1.project, key = keyOf(sb, id)
    assert.ok(key, 'project key stored by the client')
    await projCall(sb, id, 'heartbeat', {session: 's-one'})

    await d.stop()
    assert.notEqual(d.child.exitCode ?? d.child.signalCode, null, 'first daemon exited')
    assert.equal(await errCode(call(sb.paths, 'version', {}, {timeout: 1000})), 'E_UNAVAILABLE')

    // Daemon is down for longer than 4 x the session TTL (300 s): the first tick ends the silent session.
    sb.setClock(T0 + 10 + 1300)
    d2 = await sb.startDaemon()
    assert.equal(await errCode(projCall(sb, id, 'heartbeat', {session: 's-one'})), 'E_NOT_REGISTERED', 'expired session must be re-registered, not silently resurrected')
    const r2 = await registerHere(sb.paths, {root: dir, session: 's-one', client: 'cli'})   // what the MCP heartbeat loop does on E_NOT_REGISTERED
    assert.equal(r2.project, id, 'same project id')
    assert.notEqual(r2.status, 'KEY_EXISTS')
    assert.equal(r2.key, null, 'no new key issued')
    assert.equal(keyOf(sb, id), key, 'key unchanged across restart')
    await projCall(sb, id, 'heartbeat', {session: 's-one'})
    const ps = await list(sb)
    assert.equal(ps.length, 1)
    assert.equal(ps[0].id, id); assert.equal(ps[0].status, 'APPROVED'); assert.equal(ps[0].active, 1)
  } finally { await sb.cleanup() }
})

test('(1b) restart with live session: heartbeat works unchanged against the new daemon process', async () => {
  const {sb, d} = await setup()
  try {
    const r = await registerHere(sb.paths, {root: sb.repo('live'), session: 's-live', client: 'cli'})
    await d.stop()
    sb.setClock(T0 + 40)
    await sb.startDaemon()
    const hb = await projCall(sb, r.project, 'heartbeat', {session: 's-live'})
    assert.equal(hb.project, r.project)
  } finally { await sb.cleanup() }
})

test('(2) upgrade: new daemon on a new port rewrites discovery.json; client follows config; rotated key re-enrolls', async () => {
  const {sb, d} = await setup()
  try {
    const dir = sb.repo('upg')
    const r = await registerHere(sb.paths, {root: dir, session: 's-up'})
    const disc1 = JSON.parse(readFileSync(sb.paths.discovery, 'utf8'))
    assert.equal(disc1.daemon.running, true)
    assert.ok(disc1.api.endpoint.includes(':' + sb.port))
    assert.doesNotMatch(JSON.stringify(disc1), /[a-f0-9]{64}/, 'discovery never carries tokens')

    await stopOwn(sb, d)
    assert.equal(JSON.parse(readFileSync(sb.paths.discovery, 'utf8')).daemon.running, false, 'discovery marks daemon stopped')

    // "Upgrade": new process on a new port. A stale discovery file advertising the old pid/port is left behind.
    const port2 = await freePort()
    const cfg = JSON.parse(readFileSync(sb.paths.configFile, 'utf8'))
    writeFileSync(sb.paths.configFile, JSON.stringify({...cfg, port: port2}))
    const stale = {...disc1, daemon: {running: true, pid: 1, started_at: 'stale'}}
    writeFileSync(sb.paths.discovery, JSON.stringify(stale))
    const d2 = await sb.startDaemon()
    try {
      const disc2 = JSON.parse(readFileSync(sb.paths.discovery, 'utf8'))
      assert.ok(disc2.api.endpoint.includes(':' + port2), 'daemon republishes discovery with the new port')
      assert.equal(disc2.daemon.pid, d2.child.pid)
      assert.notEqual(disc2.daemon.started_at, 'stale')
      assert.equal((await call(sb.paths, 'version', {})).version, disc2.version)
      const hb = await call(sb.paths, 'register', {root: r.root, worktree: r.worktree, provider: 'claude', session: 's-up'}, {token: keyOf(sb, r.project)})
      assert.equal(hb.project, r.project, 'same project through the upgraded daemon')

      // Key change: owner rotates the key; the client's stale key must fall back to enrollment and obtain the new one.
      const old = keyOf(sb, r.project)
      await owner(sb, 'approve', {project: r.project, rotate: true})
      const r3 = await registerHere(sb.paths, {root: dir, session: 's-up'})
      assert.equal(r3.project, r.project)
      assert.notEqual(keyOf(sb, r.project), old, 'new key stored after rotation')
      await projCall(sb, r.project, 'heartbeat', {session: 's-up'})
      await stopOwn(sb, d2)
    } finally { if (d2.child.exitCode === null) d2.child.kill() }
  } finally { await sb.cleanup() }
})

test('(2b) client reaches a daemon advertised only in discovery.json when config port is stale', async () => {
  const {sb, d} = await setup()
  try {
    const r = await registerHere(sb.paths, {root: sb.repo('disc'), session: 's-d'})
    await stopOwn(sb, d)
    const port2 = await freePort()
    const cfg = JSON.parse(readFileSync(sb.paths.configFile, 'utf8'))
    // Daemon moves (e.g. keeper/upgrade picks a new port); only discovery.json is authoritative about it.
    writeFileSync(sb.paths.configFile, JSON.stringify({...cfg, port: port2}))
    await sb.startDaemon()
    writeFileSync(sb.paths.configFile, JSON.stringify({...cfg, port: sb.port}))   // client's config still points at the old port
    const hb = await projCall(sb, r.project, 'heartbeat', {session: 's-d'})
    assert.equal(hb.project, r.project)
  } finally { await sb.cleanup() }
})

test('(3) session heartbeats keep the project in eligibleRoster across an hour boundary; silence drops it', async () => {
  const {sb} = await setup({council: {eligible_minutes: 5}})
  try {
    const a = await registerHere(sb.paths, {root: sb.repo('alpha'), session: 's-a'})
    const b = await registerHere(sb.paths, {root: sb.repo('bravo'), session: 's-b'})
    const rosterAt = async id => Object.keys((await projCall(sb, id, 'council')).roster)
    const before = await rosterAt(a.project)
    assert.deepEqual(before.sort(), [a.project, b.project].sort())
    // Both heartbeat every 60 s up to 2 minutes past the boundary.
    let t = T0 + 10
    for (; t < T0 + HOUR + 130; t += 60) {
      sb.setClock(t)
      await projCall(sb, a.project, 'heartbeat', {session: 's-a'})
      await projCall(sb, b.project, 'heartbeat', {session: 's-b'})
    }
    const view = await projCall(sb, a.project, 'council')
    assert.equal(view.epoch, T0 / HOUR + 1, 'a new council epoch has started')
    assert.ok(view.roster[a.project] && view.roster[b.project], 'both heartbeating projects are in the new hour roster')
    assert.equal((await list(sb)).filter(p => p.active === 1).length, 2)
    // Control: only b keeps beating for 10 minutes; a falls out of the eligible roster (>5 min silent, session expired).
    for (let i = 0; i < 10; i++) { t += 60; sb.setClock(t); await projCall(sb, b.project, 'heartbeat', {session: 's-b'}) }
    const roster = await rosterAt(b.project)
    assert.ok(roster.includes(b.project))
    assert.ok(!roster.includes(a.project), 'silent project is not eligible')
  } finally { await sb.cleanup() }
})

test('(4) CLI one-shot ops with no session: project stays eligible only while ops continue (last_active), has 0 active sessions', async () => {
  const {sb} = await setup({council: {eligible_minutes: 5}})
  try {
    const a = await registerHere(sb.paths, {root: sb.repo('oneshot'), session: 's-os'})
    const b = await registerHere(sb.paths, {root: sb.repo('anchor'), session: 's-an'})
    await projCall(sb, a.project, 'deregister', {session: 's-os'})   // no session at all from here on
    let t = T0 + 10
    for (let i = 0; i < 4; i++) {   // one-shot `mr status` every 2 minutes; anchor keeps its session alive
      t += 120; sb.setClock(t)
      await projCall(sb, b.project, 'heartbeat', {session: 's-an'})
      await projCall(sb, a.project, 'status')
    }
    assert.equal((await list(sb)).find(p => p.id === a.project).active, 0, 'zero live sessions')
    assert.ok(Object.hasOwn((await projCall(sb, b.project, 'council')).roster, a.project), 'still in roster via last_active from one-shot ops')
    for (let i = 0; i < 7; i++) { t += 60; sb.setClock(t); await projCall(sb, b.project, 'heartbeat', {session: 's-an'}) }   // a's ops stop for >5 minutes
    assert.ok(!Object.hasOwn((await projCall(sb, b.project, 'council')).roster, a.project), 'drops out once one-shot ops stop')
  } finally { await sb.cleanup() }
})

test('(5) deregister then register works: same id, session revived, key unchanged', async () => {
  const {sb} = await setup()
  try {
    const dir = sb.repo('cycle')
    const r = await registerHere(sb.paths, {root: dir, session: 's-c'})
    const key = keyOf(sb, r.project)
    assert.equal((await projCall(sb, r.project, 'deregister', {session: 's-c'})).ended, true)
    assert.equal((await list(sb))[0].active, 0)
    assert.equal(await errCode(projCall(sb, r.project, 'heartbeat', {session: 's-c'})), 'E_NOT_REGISTERED')
    assert.equal((await projCall(sb, r.project, 'deregister', {session: 's-c'})).ended, false, 'second deregister is a no-op')
    const r2 = await registerHere(sb.paths, {root: dir, session: 's-c'})
    assert.equal(r2.project, r.project)
    assert.notEqual(r2.status, 'KEY_EXISTS')
    assert.equal(keyOf(sb, r.project), key)
    await projCall(sb, r.project, 'heartbeat', {session: 's-c'})
    assert.equal((await list(sb))[0].active, 1)
    // A brand-new session id on the same project also registers.
    const r3 = await registerHere(sb.paths, {root: dir, session: 's-c2'})
    assert.equal(r3.project, r.project)
    assert.equal((await list(sb))[0].active, 2)
  } finally { await sb.cleanup() }
})

test('(6) concurrent first registrations from one repo yield one project and one key (KEY_EXISTS handled)', async () => {
  const {sb} = await setup()
  try {
    const dir = sb.repo('race')
    const [x, y] = await Promise.all([registerHere(sb.paths, {root: dir, session: 's-x'}), registerHere(sb.paths, {root: dir, session: 's-y'})])
    assert.equal(x.project, y.project)
    for (const r of [x, y]) assert.notEqual(r.status, 'KEY_EXISTS', 'client resolved KEY_EXISTS')
    assert.equal((await list(sb)).length, 1)
    const key = keyOf(sb, x.project)
    assert.ok(key)
    await projCall(sb, x.project, 'heartbeat', {session: 's-x'})
    await projCall(sb, x.project, 'heartbeat', {session: 's-y'})
    assert.equal((await list(sb))[0].active, 2, 'both sessions live')
    assert.equal(keyOf(sb, x.project), key, 'key was not rotated by the loser of the race')
  } finally { await sb.cleanup() }
})

test('(6b) raw concurrent enrollment-token register: exactly one key issued, loser gets KEY_EXISTS without a key', async () => {
  const {sb} = await setup()
  try {
    const dir = sb.repo('race2')
    const body = s => ({root: dir, worktree: dir, provider: 'claude', session: s})
    const [a, b] = await Promise.all([sb.api(sb.enroll, 'register', body('s-1')), sb.api(sb.enroll, 'register', body('s-2'))])
    const datas = [a.data, b.data]
    assert.equal(datas.filter(d => d.key).length, 1)
    assert.equal(datas.filter(d => d.status === 'KEY_EXISTS').length, 1)
    assert.equal(datas.find(d => d.status === 'KEY_EXISTS').key, null)
    assert.equal(a.data.project, b.data.project)
  } finally { await sb.cleanup() }
})

test('(7) lost client key: enrollment cannot take over; stays KEY_EXISTS until the owner rotates (documented behaviour)', async () => {
  const {sb} = await setup()
  try {
    const dir = sb.repo('lost')
    const r = await registerHere(sb.paths, {root: dir, session: 's-l'})
    removeSecret(sb.paths, projectSecret(r.project))
    const r2 = await registerHere(sb.paths, {root: dir, session: 's-l2'})
    assert.equal(r2.status, 'KEY_EXISTS')
    assert.equal(r2.key, null)
    await owner(sb, 'approve', {project: r.project, rotate: true})
    const r3 = await registerHere(sb.paths, {root: dir, session: 's-l3'})
    assert.equal(r3.project, r.project)
    assert.notEqual(r3.status, 'KEY_EXISTS')
    assert.ok(keyOf(sb, r.project))
  } finally { await sb.cleanup() }
})
