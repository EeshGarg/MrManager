// Declared session liveness (heartbeat ttl_s): a real session that beats during work stays live, seated and able to acknowledge between
// beats without a keeper; one that does not beat lapses exactly as before. Keepers can never declare liveness. Injected clock throughout.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {sandbox} from './helpers/sandbox.mjs'
import {sessionId} from '../lib/legislature.mjs'
import {beat} from '../lib/leaserun.mjs'

const CAP = {compute: 'available', surplus_deficit: 'balanced', bottleneck: 'none'}
const active = p => p.call('health').active_sessions

test('heartbeat ttl_s keeps a session live between beats; without it the session lapses at the 300 s ttl and is reaped at 20 min', async () => {
  const sb = await sandbox({tag: 'mr-live-'})
  try {
    const core = sb.core(), t0 = sb.T0 + 100
    sb.setClock(t0 - 500)
    const b = sb.project(core, 'plainsession')
    sb.setClock(t0)
    const a = sb.project(core, 'beatsession')
    const out = a.call('heartbeat', {session: a.reg.session, ttl_s: 900})
    assert.equal(out.expires, t0 + 900)
    sb.setClock(t0 + 301)
    assert.equal(active(a), 1, 'declared liveness holds past the 300 s ttl')
    assert.equal(active(b), 0, 'no declaration: the plain 300 s ttl applies')
    sb.setClock(t0 + 800); core.tick()
    assert.equal(core.db.prepare('SELECT ended FROM sessions WHERE project=? AND id=?').get(a.id, a.reg.session).ended, null, 'reaper spares a declared session')
    assert.notEqual(core.db.prepare('SELECT ended FROM sessions WHERE project=? AND id=?').get(b.id, b.reg.session).ended, null, 'reaper ends the silent one')
    sb.setClock(t0 + 901)
    assert.equal(active(a), 0, 'declaration expires at its ttl')
    sb.setClock(t0 + 902)
    a.call('heartbeat', {session: a.reg.session})                              // a plain beat is the ordinary 300 s liveness
    assert.equal(active(a), 1)
    sb.setClock(t0 + 1300)
    assert.equal(active(a), 0)
  } finally { await sb.cleanup() }
})

test('bounds and refusals: ttl_s outside 30..900 is invalid, keepers cannot declare liveness, deregister drops it', async () => {
  const sb = await sandbox({tag: 'mr-live-'})
  try {
    const core = sb.core(), a = sb.project(core, 'boundsproj')
    for (const bad of [29, 901, 3600, 3601, 1.5]) assert.equal(a.code('heartbeat', {session: a.reg.session, ttl_s: bad}), 'E_INVALID')
    a.call('register', {root: a.dir, worktree: a.dir, provider: 'claude', session: 'keeper-x', client: 'keeper'})
    assert.equal(a.code('heartbeat', {session: 'keeper-x', ttl_s: 600}), 'E_FORBIDDEN')
    assert.equal(a.code('heartbeat', {session: 'keeper-x', kind: 'keeper', ttl_s: 600}), 'E_FORBIDDEN')
    a.call('heartbeat', {session: a.reg.session, ttl_s: 900})
    a.call('deregister', {session: a.reg.session})
    assert.equal(core.db.prepare('SELECT count(*) n FROM session_live').get().n, 0)
    sb.setClock(sb.T0 + 400)
    assert.equal(a.call('register', {root: a.dir, worktree: a.dir, provider: 'claude', session: a.reg.session}).project, a.id)
    sb.setClock(sb.T0 + 900)
    assert.equal(active(a), 0, 'a re-registered session starts with no inherited declaration')
  } finally { await sb.cleanup() }
})

test('legislature: after the reaper ran, a declared session acks; a silence-reaped one is revived by its own key acting; a deregistered one is not', async () => {
  const sb = await sandbox({tag: 'mr-live-'})
  try {
    const core = sb.core(), t0 = sb.T0 + 1200
    sb.setClock(t0)
    const a = sb.project(core, 'hourlyjob'), b = sb.project(core, 'lapsedjob'), c = sb.project(core, 'quitjob')
    c.call('deregister', {session: c.reg.session})
    a.call('heartbeat', {session: a.reg.session, ttl_s: 900})
    sb.setClock(t0 + 900); a.call('heartbeat', {session: a.reg.session, ttl_s: 900})   // beats again during work, so it is still declared below
    const S = sb.T0 + 3600, sid = sessionId(S)                     // the next major session, no filed agenda
    sb.setClock(t0 + 1500); core.tick()                            // reaper has run
    assert.equal(core.db.prepare('SELECT ended FROM sessions WHERE project=? AND id=?').get(a.id, a.reg.session).ended, null, 'declared session not reaped')
    sb.setClock(S + 30); core.legislatureTick()
    assert.equal(a.call('legislature_ack', {rep_session: a.reg.session, session: sid, capacity: CAP}).recorded, true)
    assert.equal(b.call('legislature_ack', {rep_session: b.reg.session, session: sid, capacity: CAP}).recorded, true)
    assert.equal(core.db.prepare('SELECT ended FROM sessions WHERE project=? AND id=?').get(b.id, b.reg.session).ended, null, 'revived by the act')
    assert.equal(c.code('legislature_ack', {rep_session: c.reg.session, session: sid, capacity: CAP}), 'E_FORBIDDEN')
    assert.equal(b.code('legislature_ack', {rep_session: 'keeper-b', session: sid, capacity: CAP}), 'E_FORBIDDEN')
  } finally { await sb.cleanup() }
})

test('mr beat: a ttl above the 900 s ceiling is refused without any call', async () => {
  const never = async () => assert.fail('no call expected')
  assert.equal((await beat({session: 'cli-1', ttl_s: 901, heartbeat: never, register: never})).refused, 'invalid_ttl')
  assert.equal((await beat({session: 'cli-1', ttl_s: 900, heartbeat: async () => ({expires: 1}), register: never})).ok, true)
})

test('mr beat: registers once when the session or key is unknown, then renews; refusals are reported, never faked', async () => {
  const calls = []
  const mk = (failFirst, regStatus = 'REGISTERED') => ({
    heartbeat: async (s, ttl) => { calls.push(['hb', s, ttl]); if (failFirst && calls.filter(c => c[0] === 'hb').length === 1) throw Object.assign(Error('x'), {code: 'E_NOT_REGISTERED'}); return {expires: 1000 + ttl} },
    register: async s => { calls.push(['reg', s]); return {status: regStatus, next: 'ask the owner'} } })
  let r = await beat({session: 'cli-1', ttl_s: 600, ...mk(false)})
  assert.deepEqual([r.ok, r.registered, r.expires], [true, false, 1600])
  calls.length = 0
  r = await beat({session: 'cli-1', ttl_s: 600, ...mk(true)})
  assert.deepEqual([r.ok, r.registered], [true, true]); assert.deepEqual(calls.map(c => c[0]), ['hb', 'reg', 'hb'])
  calls.length = 0
  r = await beat({session: 'cli-1', ...mk(true, 'PENDING_APPROVAL')})
  assert.equal(r.ok, false); assert.equal(r.refused, 'not_registered')
  assert.equal((await beat({session: 'bad id', ...mk(false)})).refused, 'invalid_session')
  assert.equal((await beat({session: 'cli-1', ttl_s: 5, ...mk(false)})).refused, 'invalid_ttl')
  r = await beat({session: 'cli-1', heartbeat: async () => { throw Object.assign(Error('down'), {code: 'E_UNAVAILABLE'}) }, register: async () => ({})})
  assert.deepEqual([r.ok, r.refused], [false, 'E_UNAVAILABLE'])
})
