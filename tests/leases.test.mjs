import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {MIGRATIONS} from '../lib/store.mjs'
import {validate} from '../lib/schema.mjs'
import * as L from '../lib/leases.mjs'

const MiB = 1048576
const sample = (o = {}) => ({mem_total_bytes: 16384 * MiB, mem_free_bytes: 12288 * MiB, cpu_count: 8, cpu_load: 0.1, disk_free_mib: 100000, ...o})
function setup() {
  const db = new DatabaseSync(':memory:')
  db.exec(MIGRATIONS[1]); db.exec(L.MIGRATION_SQL)
  const clock = {t: 1000}
  const base = (o = {}) => ({now: clock.t, sample: sample(), ...o})
  return {db, clock, base}
}
const req = (c, o) => L.request(c.db, c.base({project: 'alpha', session: 's1', priority: 3, purpose: 'unit tests', ...o}))
const states = db => Object.fromEntries(db.prepare('SELECT id, state FROM leases').all().map(r => [r.id, r.state]))

test('grant within measured capacity', () => {
  const c = setup()
  const r = req(c, {cpu_pct: 30, mem_mib: 2048, disk_mib: 100, io: 'med', ttl_s: 600})
  assert.equal(r.decision, 'granted'); assert.equal(r.mode, 'advisory'); assert.equal(r.enforced, false)
  assert.equal(r.lease.state, 'active'); assert.equal(r.lease.expires, 1600); assert.equal(r.lease.heavy, true)
  assert.equal(L.list(c.db, c.base({project: 'alpha'})).leases.length, 1)
})

test('2 GiB memory reserve is always protected', () => {
  const c = setup()
  const s = sample({mem_free_bytes: 4096 * MiB})
  assert.equal(req(c, {mem_mib: 2048, sample: s}).decision, 'granted')              // 4096 free - 2048 reserve = exactly 2048
  const c2 = setup()
  const q = req(c2, {mem_mib: 2049, sample: s})
  assert.equal(q.decision, 'queued'); assert.ok(q.reasons.includes('insufficient_memory'))
  const c3 = setup()
  const d = req(c3, {mem_mib: 16384 - 2047})                                         // reservation + reserve > total: can never fit
  assert.equal(d.decision, 'denied'); assert.deepEqual(d.reasons, ['exceeds_capacity'])
  // reservations plus reserve never exceed total
  const c4 = setup()
  assert.equal(req(c4, {mem_mib: 8000}).decision, 'granted')
  assert.equal(req(c4, {mem_mib: 6336, project: 'beta', sample: sample({mem_free_bytes: 16000 * MiB})}).decision, 'granted')   // 8000+6336+2048 = 16384
  assert.equal(req(c4, {mem_mib: 1, project: 'gamma', sample: sample({mem_free_bytes: 16000 * MiB})}).decision, 'queued')
})

test('unknown telemetry is never available capacity', () => {
  const c = setup()
  const heavyCpu = req(c, {cpu_pct: 50, sample: sample({cpu_load: null})})
  assert.equal(heavyCpu.decision, 'denied'); assert.deepEqual(heavyCpu.reasons, ['telemetry_unknown'])
  const heavyDisk = req(c, {disk_mib: 5000, sample: sample({disk_free_mib: undefined})})
  assert.equal(heavyDisk.decision, 'denied'); assert.deepEqual(heavyDisk.reasons, ['telemetry_unknown'])
  assert.equal(req(c, {mem_mib: 100, sample: sample({mem_total_bytes: null})}).decision, 'denied')
  assert.equal(req(c, {mem_mib: 100, sample: null}).decision, 'denied')
  assert.equal(req(c, {cpu_pct: 5, mem_mib: 100, sample: sample({cpu_load: null})}).decision, 'granted')   // light work needs no cpu measurement
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM leases WHERE state='active'").get().n, 1)
})

test('queue then promote on release', () => {
  const c = setup()
  const a = req(c, {cpu_pct: 70})
  const b = req(c, {cpu_pct: 50, project: 'beta', session: 'b1'})
  assert.equal(b.decision, 'queued'); assert.ok(b.reasons.includes('insufficient_cpu')); assert.equal(b.position, 1)
  const r = L.release(c.db, c.base({project: 'alpha', id: a.lease.id}))
  assert.deepEqual(r.promoted, [b.lease.id])
  assert.deepEqual(r.notifications, [{to_project: 'beta', kind: 'granted', lease_id: b.lease.id, reason: 'capacity_available'}])
  assert.equal(L.admit(c.db, {project: 'x', priority: 5, heavy: true}).ok, true)
  assert.equal(states(c.db)[b.lease.id], 'active')
})

test('queue is strict priority then FIFO; a small request does not jump a waiting larger one', () => {
  const c = setup()
  const a = req(c, {cpu_pct: 90})
  const big = req(c, {cpu_pct: 60, project: 'beta', session: 'b'})        // queued
  const small = req(c, {cpu_pct: 5, project: 'gamma', session: 'g', priority: 4})
  assert.equal(small.decision, 'queued'); assert.deepEqual(small.reasons, ['queue_ahead'])
  const r = L.release(c.db, c.base({project: 'alpha', id: a.lease.id}))
  assert.deepEqual(r.promoted, [big.lease.id, small.lease.id])
})

test('expiry reclaims leases past ttl and frees capacity', () => {
  const c = setup()
  const a = req(c, {cpu_pct: 80, ttl_s: 60})
  const q = req(c, {cpu_pct: 60, project: 'beta', session: 'b', ttl_s: 600})
  c.clock.t = 1059
  assert.deepEqual(L.expire(c.db, 1059).expired, [])
  c.clock.t = 1060
  const e = L.expire(c.db, 1060)
  assert.deepEqual(e.expired.map(x => x.id), [a.lease.id])
  assert.equal(states(c.db)[a.lease.id], 'expired')
  assert.deepEqual(L.promote(c.db, 1060, sample()).granted, [q.lease.id])
  // renew extends ttl, and expired leases cannot be renewed
  const rn = L.renew(c.db, c.base({project: 'beta', id: q.lease.id, ttl_s: 1000}))
  assert.equal(rn.lease.expires, 2060)
  assert.equal(L.renew(c.db, c.base({project: 'alpha', id: a.lease.id})).ok, false)
  assert.throws(() => L.renew(c.db, c.base({project: 'alpha', id: q.lease.id})), {code: 'E_FORBIDDEN'})
  // queued requests that wait past their ttl are cancelled, not granted later
  const c2 = setup()
  req(c2, {cpu_pct: 90, ttl_s: 3600}); const w = req(c2, {cpu_pct: 50, project: 'beta', session: 'b', ttl_s: 30})
  assert.deepEqual(L.expire(c2.db, 1030).cancelled.map(x => x.id), [w.lease.id])
})

test('crash reclaim when owning session heartbeat is stale beyond 2x grace', () => {
  const c = setup()
  const a = req(c, {cpu_pct: 40, ttl_s: 3600})
  const alive = req(c, {cpu_pct: 10, project: 'beta', session: 'b1', ttl_s: 3600})
  const sessions = t => [{project: 'alpha', id: 's1', seen: 1000}, {project: 'beta', id: 'b1', seen: t}]
  assert.deepEqual(L.expire(c.db, 1360, {sessions: sessions(1360)}).reclaimed, [])           // exactly 2x grace (360) is not yet stale
  const r = L.expire(c.db, 1361, {sessions: sessions(1361)})
  assert.deepEqual(r.reclaimed.map(x => x.id), [a.lease.id])
  assert.equal(states(c.db)[a.lease.id], 'reclaimed'); assert.equal(states(c.db)[alive.lease.id], 'active')
  assert.equal(c.db.prepare('SELECT end_reason r FROM leases WHERE id=?').get(a.lease.id).r, 'owner_session_stale')
  // ended session reclaims immediately; omitting sessions skips crash reclaim entirely
  assert.deepEqual(L.expire(c.db, 1362, {sessions: [{project: 'beta', id: 'b1', seen: 1362, ended: 1362}]}).reclaimed.map(x => x.id), [alive.lease.id])
  const c2 = setup(); req(c2, {ttl_s: 3600})
  assert.deepEqual(L.expire(c2.db, 9000).reclaimed, [])
})

test('higher priority marks lower leases yield_requested with generic notifications; nothing is killed', () => {
  const c = setup()
  const l3 = req(c, {cpu_pct: 50, project: 'beta', session: 'b', priority: 3, purpose: 'secret C:\\vault\\plan'})
  const l5 = req(c, {cpu_pct: 40, project: 'gamma', session: 'g', priority: 5, purpose: 'indexing /home/x/private'})
  const p0 = req(c, {cpu_pct: 60, project: 'alpha', session: 'a', priority: 0, purpose: 'release gate'})
  assert.equal(p0.decision, 'queued')
  // 50 (P3) + 40 (P5) held, P0 needs 60: P5 alone frees too little, so both lower leases are asked to yield, P5 first
  assert.deepEqual(p0.notifications, [
    {to_project: 'gamma', kind: 'yield', lease_id: l5.lease.id, reason: 'higher_priority_work_pending'},
    {to_project: 'beta', kind: 'yield', lease_id: l3.lease.id, reason: 'higher_priority_work_pending'}])
  assert.equal(states(c.db)[l5.lease.id], 'yield_requested'); assert.equal(states(c.db)[l3.lease.id], 'yield_requested')
  assert.ok(!JSON.stringify(p0.notifications).match(/vault|private|release gate|[\\/]/))
  assert.equal(c.db.prepare('SELECT COUNT(*) n FROM leases WHERE state IN (\'active\',\'yield_requested\')').get().n, 2)   // advisory: nothing was killed or released
})

test('yield set is exactly what is needed, notifies once, and never targets equal or higher priority', () => {
  const c = setup()
  const l5 = req(c, {cpu_pct: 30, project: 'gamma', session: 'g', priority: 5})
  const l3 = req(c, {cpu_pct: 50, project: 'beta', session: 'b', priority: 3})
  const l1 = req(c, {cpu_pct: 10, project: 'delta', session: 'd', priority: 1})
  const p0 = req(c, {cpu_pct: 60, priority: 0})
  assert.equal(p0.decision, 'queued')
  assert.deepEqual(p0.notifications.map(n => n.lease_id).sort(), [l3.lease.id, l5.lease.id].sort())
  assert.equal(states(c.db)[l1.lease.id], 'active')
  for (const n of p0.notifications) assert.deepEqual(Object.keys(n).sort(), ['kind', 'lease_id', 'reason', 'to_project'])
  assert.ok(!JSON.stringify(p0.notifications).match(/[\\/]|unit tests/))
  const again = req(c, {cpu_pct: 60, priority: 0, session: 's2'})                              // already-marked leases are not re-notified
  assert.deepEqual(again.notifications.filter(n => n.kind === 'yield'), [])
  // a request that cannot fit even after every lower lease yields marks nothing
  const c2 = setup()
  const only = req(c2, {cpu_pct: 90, project: 'p', priority: 0, session: 'p'})
  const w = req(c2, {cpu_pct: 50, project: 'q', session: 'q', priority: 2})
  assert.deepEqual(w.notifications, []); assert.equal(states(c2.db)[only.lease.id], 'active')
  // yielding lease releases and the waiting request is promoted
  const r = L.release(c.db, c.base({project: 'gamma', id: l5.lease.id}))
  assert.deepEqual(r.promoted, [])                                                             // 50+10+60 > 100 until beta also releases
  assert.deepEqual(L.release(c.db, c.base({project: 'beta', id: l3.lease.id})).promoted, [p0.lease.id])
})

test('admit gates P3+ heavy while a P0/P1 lease of another project is active', () => {
  const c = setup()
  assert.equal(L.admit(c.db, {project: 'beta', priority: 4, heavy: true}).ok, true)
  const gate = req(c, {project: 'alpha', session: 'a', priority: 0, cpu_pct: 20, purpose: 'release gate'})
  const a = L.admit(c.db, {project: 'beta', priority: 4, heavy: true})
  assert.deepEqual(a, {ok: false, reason: 'higher_priority_lease_active', blocking_lease: {id: gate.lease.id, project: 'alpha', priority: 0}, mode: 'advisory', enforced: false})
  assert.equal(L.admit(c.db, {project: 'beta', priority: 4, heavy: false}).ok, true)       // light work is never gated
  assert.equal(L.admit(c.db, {project: 'beta', priority: 2, heavy: true}).ok, true)        // P2 is not gated
  assert.equal(L.admit(c.db, {project: 'alpha', priority: 5, heavy: true}).ok, true)       // own P0 lease does not block own work
  L.release(c.db, c.base({project: 'alpha', id: gate.lease.id}))
  assert.equal(L.admit(c.db, {project: 'beta', priority: 4, heavy: true}).ok, true)
  // a queued P0 does not block (it is not running); a yield_requested P1 still does
  const p1 = req(c, {project: 'alpha', session: 'a', priority: 1, cpu_pct: 10})
  c.db.prepare("UPDATE leases SET state='yield_requested' WHERE id=?").run(p1.lease.id)
  assert.equal(L.admit(c.db, {project: 'beta', priority: 5, heavy: true}).ok, false)
})

test('no double counting: reservations plus reserve never exceed measured capacity', () => {
  const c = setup()
  const ids = []
  for (let i = 0; i < 12; i++) {
    const r = req(c, {project: 'p' + i, session: 's', priority: 3, cpu_pct: 30, mem_mib: 3000, sample: sample({mem_free_bytes: 16000 * MiB, cpu_load: 0})})
    if (r.decision === 'granted') ids.push(r.lease.id)
  }
  const sum = c.db.prepare("SELECT SUM(cpu_pct) cpu, SUM(mem_mib) mem FROM leases WHERE state='active'").get()
  assert.ok(sum.cpu <= 100 && sum.mem + L.RESERVE_MIB <= 16384, JSON.stringify(sum))
  assert.equal(ids.length, 3)                                                                  // cpu: 3x30=90 (4th is 120); mem: 3x3000=9000
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM leases WHERE state='queued'").get().n, 9)
  // releasing and re-requesting does not leak reservation
  for (const id of ids) L.release(c.db, c.base({project: c.db.prepare('SELECT project p FROM leases WHERE id=?').get(id).p, id, sample: sample({cpu_load: 1})}))
  const after = c.db.prepare("SELECT COALESCE(SUM(cpu_pct),0) cpu FROM leases WHERE state IN ('active','yield_requested')").get().cpu
  assert.equal(after, 0)
})

test('release is idempotent and ownership is enforced', () => {
  const c = setup()
  const a = req(c, {cpu_pct: 30})
  const r1 = L.release(c.db, c.base({project: 'alpha', id: a.lease.id}))
  const r2 = L.release(c.db, c.base({project: 'alpha', id: a.lease.id, now: 5000}))
  assert.equal(r1.state, 'released'); assert.equal(r2.state, 'released'); assert.equal(r2.ok, true)
  assert.equal(c.db.prepare('SELECT ended e FROM leases WHERE id=?').get(a.lease.id).e, 1000)   // second release does not rewrite history
  assert.throws(() => L.release(c.db, c.base({project: 'beta', id: a.lease.id})), {code: 'E_FORBIDDEN'})
  assert.throws(() => L.release(c.db, c.base({project: 'alpha', id: 999})), {code: 'E_NOT_FOUND'})
})

test('input validation', () => {
  const c = setup()
  for (const bad of [{priority: 6}, {priority: -1}, {purpose: ''}, {io: 'max'}, {ttl_s: 3601}, {cpu_pct: 101}, {mem_mib: -5}, {project: 'BAD'}])
    assert.throws(() => req(c, bad), {code: 'E_INVALID'}, JSON.stringify(bad))
})

test('OPS_FRAGMENT and handlers', () => {
  assert.deepEqual(Object.keys(L.OPS_FRAGMENT), ['lease_request', 'lease_renew', 'lease_release', 'lease_list', 'lease_admit'])
  for (const o of Object.values(L.OPS_FRAGMENT)) assert.notEqual(o.auth, 'owner')
  validate(L.OPS_FRAGMENT.lease_request.input, {priority: 0, purpose: 'gate', cpu_pct: 50, io: 'high', ttl_s: 3600})
  assert.throws(() => validate(L.OPS_FRAGMENT.lease_request.input, {priority: 0, purpose: 'x', ttl_s: 3601}), {code: 'E_INVALID'})
  assert.throws(() => validate(L.OPS_FRAGMENT.lease_request.input, {priority: 0, purpose: 'x', command: 'rm'}), {code: 'E_INVALID'})
  const c = setup()
  const h = L.createHandlers({db: c.db, now: () => c.clock.t, hw: () => sample()})
  const ctx = {project: 'alpha'}
  const g = h.lease_request(ctx, {priority: 0, purpose: 'gate', cpu_pct: 40, session: 's1'})
  assert.equal(g.decision, 'granted')
  assert.equal(h.lease_admit({project: 'beta'}, {priority: 4, heavy: true}).ok, false)
  assert.equal(h.lease_list(ctx).leases.length, 1)
  // sessions table drives crash reclaim: s1 last seen at 1000, now 1400 > 2x180
  c.db.prepare("INSERT INTO sessions(project,id,seen) VALUES('alpha','s1',1000)").run()
  c.clock.t = 1400
  assert.equal(h.lease_list(ctx).leases.length, 0)
  // unreadable hardware means denial, never a grant
  const blind = L.createHandlers({db: c.db, now: () => c.clock.t, hw: () => { throw new Error('boom') }})
  assert.equal(blind.lease_request(ctx, {priority: 3, purpose: 'x', cpu_pct: 50}).decision, 'denied')
  assert.equal(h.lease_release(ctx, {id: g.lease.id}).state, 'reclaimed')
})
