import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {MIGRATIONS} from '../lib/store.mjs'
import {validate} from '../lib/schema.mjs'
import * as L from '../lib/leases.mjs'

const MiB = 1048576

test('coordinator rule: 70% max in use while workers have room; 90% only when every worker is verifiably full or unavailable', () => {
  const full = {verified: true, unavailable: false, room: false}, off = {verified: true, unavailable: true, room: false}
  const room = {verified: true, unavailable: false, room: true}, unknown = {verified: false, unavailable: false, room: false}
  assert.equal(L.coordinatorReserve().fraction, 0.30)                                   // no worker evidence => strict 70%
  assert.equal(L.coordinatorReserve().reason, 'no_worker_evidence')
  assert.equal(L.coordinatorReserve({workers: [room, full]}).fraction, 0.30)
  assert.equal(L.coordinatorReserve({workers: [unknown, full]}).fraction, 0.30)          // unknown telemetry is not "full"
  assert.equal(L.coordinatorReserve({workers: [full, off]}).fraction, 0.10)              // both workers out of room => 90% ceiling
  assert.equal(L.coordinatorReserve({workers: [full, off]}).max_used_pct, 90)
  assert.equal(L.coordinatorReserve({role: 'worker', workers: [room]}).fraction, 0.10)
  // reserveFor never goes below the 10% rule, whatever fraction is passed
  assert.equal(L.reserveFor(31846, 0.30), 9554)
  assert.equal(L.reserveFor(31846, 0.01), 3185)
  assert.equal(L.reserveFor(31846, NaN), 3185)
  // capacityOf clamps a sample's fraction to at least 10%; fit applies it
  const s = f => ({mem_total_bytes: 32000 * MiB, mem_free_bytes: 12000 * MiB, cpu_load: 0.1, reserve_fraction: f})
  assert.equal(L.capacityOf(s(0.30)).reserve_fraction, 0.30)
  assert.equal(L.capacityOf(s(0.02)).reserve_fraction, 0.10)
  assert.equal(L.capacityOf(s(undefined)).reserve_fraction, 0.10)
  const req = {cpu_pct: 10, mem_mib: 4000, disk_mib: 0, io: 'low', heavy: true}, none = {cpu: 0, mem: 0, disk: 0}
  assert.deepEqual(L.fit(L.capacityOf(s(0.10)), none, req).reasons, [])                     // 4000 + 3200 <= 12000 free
  assert.deepEqual(L.fit(L.capacityOf(s(0.30)), none, req).reasons, ['insufficient_memory'])  // 4000 + 9600 > 12000 free
})

test('reserve: the larger of 2 GiB or 10% of total memory stays free (at most 90% of RAM in use)', () => {
  assert.equal(L.reserveFor(16384), 2048)
  assert.equal(L.reserveFor(20480), 2048)
  assert.equal(L.reserveFor(31846), 3185)
  assert.equal(L.reserveFor(65536), 6554)
  const cap = {mem_total_mib: 32768, mem_free_mib: 8000, cpu_idle_pct: 90, disk_free_mib: 100000}
  const used = {mem: 0, cpu: 0, disk: 0}
  assert.deepEqual(L.fit(cap, used, {mem_mib: 4723, cpu_pct: 10, disk_mib: 0}).reasons, [])           // 4723 + 3277 = 8000
  assert.deepEqual(L.fit(cap, used, {mem_mib: 4724, cpu_pct: 10, disk_mib: 0}).reasons, ['insufficient_memory'])
  assert.deepEqual(L.fit({...cap, mem_free_mib: 32768}, {mem: 29000, cpu: 0, disk: 0}, {mem_mib: 492, cpu_pct: 1, disk_mib: 0}).reasons, ['insufficient_memory']) // 29492 > 90%
})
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
  assert.throws(() => L.renew(c.db, c.base({project: 'alpha', id: q.lease.id})), {code: 'E_NOT_FOUND', message: 'lease not found'})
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
  assert.throws(() => L.release(c.db, c.base({project: 'beta', id: a.lease.id})), {code: 'E_NOT_FOUND', message: 'lease not found'})
  assert.throws(() => L.release(c.db, c.base({project: 'alpha', id: 999})), {code: 'E_NOT_FOUND'})
})

test('input validation', () => {
  const c = setup()
  for (const bad of [{priority: 6}, {priority: -1}, {purpose: ''}, {io: 'max'}, {ttl_s: 3601}, {cpu_pct: 101}, {mem_mib: -5}, {project: 'BAD'}])
    assert.throws(() => req(c, bad), {code: 'E_INVALID'}, JSON.stringify(bad))
})

test('OPS_FRAGMENT and handlers', () => {
  assert.deepEqual(Object.keys(L.OPS_FRAGMENT), ['lease_request', 'lease_renew', 'lease_release', 'lease_list', 'lease_admit', 'browser_hold', 'browser_hold_set', 'browser_hold_exempt_set'])
  for (const [k, o] of Object.entries(L.OPS_FRAGMENT)) if (!['browser_hold_set', 'browser_hold_exempt_set'].includes(k)) assert.notEqual(o.auth, 'owner')   // only the hold switches are owner-only
  assert.equal(L.OPS_FRAGMENT.browser_hold_exempt_set.auth, 'owner')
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

// ---- observation layer ----
const setupObs = () => { const c = setup(); c.db.exec(L.MIGRATION_SQL_V3); return c }
const obsRows = db => db.prepare('SELECT * FROM observations ORDER BY id').all()

test('foreign and missing leases are indistinguishable (no enumeration oracle)', () => {
  const c = setup()
  const a = req(c, {})
  const errOf = fn => { try { fn() } catch (e) { return e } }
  const foreign = errOf(() => L.release(c.db, c.base({project: 'beta', id: a.lease.id})))
  const missing = errOf(() => L.release(c.db, c.base({project: 'beta', id: 99999})))
  assert.equal(foreign.code, 'E_NOT_FOUND'); assert.equal(foreign.code, missing.code); assert.equal(foreign.message, missing.message)
})

test('observations: request and admit decisions are recorded with measurements', () => {
  const c = setupObs()
  const g = req(c, {priority: 0, cpu_pct: 40})                       // granted
  const d = req(c, {cpu_pct: 50, sample: sample({cpu_load: null}), project: 'beta'})   // denied: unknown telemetry
  const ad = L.admit(c.db, {project: 'gamma', priority: 4, heavy: true, now: 1005, sample: sample()})
  assert.equal(ad.ok, false)
  const o = obsRows(c.db)
  assert.equal(o.length, 3)
  assert.deepEqual([o[0].kind, o[0].decision, o[0].would_block, o[0].project, o[0].priority, o[0].heavy], ['request', 'granted', 0, 'alpha', 0, 1])
  assert.equal(o[0].measured_mem_free, 12288); assert.ok(Math.abs(o[0].measured_cpu_idle - 90) < 1e-9)
  assert.deepEqual([o[1].decision, o[1].would_block, o[1].reason, o[1].measured_cpu_idle], ['denied', 1, 'telemetry_unknown', null])
  assert.deepEqual([o[2].kind, o[2].decision, o[2].would_block, o[2].blocking_lease, o[2].reason, o[2].t], ['admit', 'blocked', 1, g.lease.id, 'higher_priority_lease_active', 1005])
  assert.equal(d.decision, 'denied')
})

test('observations: recording is skipped without the table and never changes decisions', () => {
  const plain = setup(), obs = setupObs()
  const a = req(plain, {cpu_pct: 40}), b = req(obs, {cpu_pct: 40})
  assert.deepEqual({...a, lease: {...a.lease, id: 0}}, {...b, lease: {...b.lease, id: 0}})
  assert.equal(plain.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='observations'").get().n, 0)
  assert.equal(L.admit(plain.db, {project: 'x', priority: 4, heavy: true}).ok, true)
  assert.deepEqual(L.observeReport(plain.db), {available: false, enforcement_ready: false, reasons: ['observations_table_missing'], enforced: false, mode: 'advisory'})
  assert.equal(L.ENFORCEMENT, false)
})

test('observeReport: block pairs, false positives, unknown telemetry', () => {
  const c = setupObs()
  const g = req(c, {priority: 0, cpu_pct: 40})                       // lease id 1, P0
  L.admit(c.db, {project: 'beta', priority: 4, heavy: true, now: 1010, sample: sample()})   // blocked by P0
  L.admit(c.db, {project: 'beta', priority: 3, heavy: true, now: 1020, sample: sample()})
  L.release(c.db, c.base({project: 'alpha', id: g.lease.id, now: 1050}))                    // released 40s after 1010, 30s after 1020
  L.admit(c.db, {project: 'beta', priority: 4, heavy: true, now: 1100, sample: null})       // unknown telemetry, grant
  const r = L.observeReport(c.db, {since: 0})
  assert.equal(r.total, 4); assert.equal(r.would_block, 2)
  assert.deepEqual(r.would_block_by_priority, {'P4<-P0': 1, 'P3<-P0': 1})
  assert.equal(r.false_positive_candidates.length, 2)
  assert.deepEqual(r.false_positive_candidates.map(f => f.released_after_s), [40, 30])
  assert.deepEqual(r.unknown_telemetry, {decisions: 1, grants: 1})
  assert.equal(L.observeReport(c.db, {since: 1011}).total, 2)         // since filter
  // outside the 60 s window is not a false-positive candidate
  const late = L.observeReport(c.db, {fpWindowS: 10})
  assert.equal(late.false_positive_candidates.length, 0)
})

test('observeReport: enforcement_ready verdict needs volume, span, no unknown grants, low block rate', () => {
  const fill = (c, n, spanS, {blockEvery = 0, unknownGrant = false} = {}) => {
    const ins = c.db.prepare("INSERT INTO observations(t,kind,project,priority,heavy,decision,would_block,reason,measured_mem_free,measured_cpu_idle) VALUES(?,'admit','p',4,1,?,?, 'x', ?, 50)")
    for (let i = 0; i < n; i++) {
      const wb = blockEvery && i % blockEvery === 0
      ins.run(1000 + Math.floor(i * spanS / (n - 1)), wb ? 'blocked' : 'ok', wb ? 1 : 0, unknownGrant && i === 5 ? null : 8000)
    }
  }
  const ready = (c, o) => L.observeReport(c.db, o)
  let c = setupObs(); fill(c, 200, 86400)
  assert.deepEqual([ready(c).enforcement_ready, ready(c).reasons], [true, []])
  c = setupObs(); fill(c, 199, 86400)
  assert.deepEqual(ready(c).reasons, ['insufficient_observations']); assert.equal(ready(c).enforcement_ready, false)
  c = setupObs(); fill(c, 200, 86399)
  assert.deepEqual(ready(c).reasons, ['insufficient_span'])
  c = setupObs(); fill(c, 200, 90000, {unknownGrant: true})
  assert.deepEqual(ready(c).reasons, ['grants_on_unknown_telemetry'])
  c = setupObs(); fill(c, 200, 90000, {blockEvery: 2})
  assert.deepEqual(ready(c).reasons, ['would_block_rate_too_high'])
  c = setupObs(); fill(c, 20, 100)
  assert.equal(ready(c, {minObservations: 10, minSpanS: 50}).enforcement_ready, true)   // thresholds configurable
  assert.equal(L.ENFORCEMENT, false)                                                      // report never flips enforcement
})

test('prune removes old finished leases and observations, never live ones', () => {
  const c = setupObs()
  const old = req(c, {}), live = req(c, {project: 'beta'})
  L.release(c.db, c.base({project: 'alpha', id: old.lease.id, now: 1100}))
  const keepRelease = req(c, {project: 'gamma', now: 900000})
  L.release(c.db, {project: 'gamma', id: keepRelease.lease.id, now: 900100, sample: sample()})
  const p = L.prune(c.db, {now: 1100 + 7 * 86400 + 1})
  assert.equal(p.leases, 1)                                        // only the old released one (ended 1100 < cut)
  assert.equal(c.db.prepare('SELECT COUNT(*) n FROM leases WHERE id=?').get(old.lease.id).n, 0)
  assert.equal(c.db.prepare('SELECT COUNT(*) n FROM leases WHERE id=?').get(live.lease.id).n, 1)
  assert.equal(c.db.prepare('SELECT COUNT(*) n FROM leases WHERE id=?').get(keepRelease.lease.id).n, 1)
  assert.ok(p.observations >= 2); assert.ok(obsRows(c.db).every(o => o.t >= 1100 + 7 * 86400 + 1 - 7 * 86400))
  assert.deepEqual(L.prune(setup().db, {now: 5}), {leases: 0, observations: 0})   // works without the observations table
})


// ---- browser scheduling (P0 Windows lockout incident) ----
function setup4(hold) {
  const c = setup()
  c.db.exec(L.MIGRATION_SQL_V3); c.db.exec(L.MIGRATION_SQL_V4)
  if (hold === false) L.setBrowserHold(c.db, {on: false, reason: 'remediated', by: 'owner', now: 1})
  return c
}
const breq = (c, o) => req(c, {class: 'browser', browser_reuse: true, max_browsers: 1, purpose: 'e2e', ...o})

test('browser hold defaults ON when the table is missing; browser requests and admits are denied', () => {
  const c = setup()                                                              // no V4
  assert.deepEqual([L.browserHold(c.db).on, L.browserHold(c.db).source], [true, 'default'])
  const r = breq(c, {})
  assert.equal(r.decision, 'denied'); assert.deepEqual(r.reasons, ['browser_hold'])
  const a = L.admit(c.db, {project: 'alpha', priority: 3, heavy: false, class: 'browser'})
  assert.equal(a.ok, false); assert.equal(a.reason, 'browser_hold')
  assert.equal(req(c, {cpu_pct: 5}).decision, 'granted')                          // general work unaffected
  assert.throws(() => L.setBrowserHold(c.db, {on: false, reason: 'x', by: 'o', now: 1}), /MIGRATION_SQL_V4/)
})

test('V4 seeds the hold ON; P0 browser requests and admits are blocked, not waived', () => {
  const c = setup4()
  assert.equal(L.browserHold(c.db).on, true); assert.equal(L.browserHold(c.db).source, 'table')
  const r = breq(c, {priority: 0})
  assert.equal(r.decision, 'denied'); assert.deepEqual(r.reasons, ['browser_hold'])
  assert.equal(c.db.prepare('SELECT COUNT(*) n FROM leases').get().n, 0)
  const a = L.admit(c.db, {project: 'alpha', priority: 0, heavy: true, class: 'browser'})
  assert.equal(a.ok, false); assert.equal(a.reason, 'browser_hold')
  assert.equal(L.admit(c.db, {project: 'alpha', priority: 0, heavy: true}).ok, true)
  // even undeclared browser fields are denied by hold first (not E_INVALID)
  assert.deepEqual(req(c, {class: 'browser', priority: 0}).reasons, ['browser_hold'])
})

test('hold off: one browser lease machine-wide, others queue by priority and promote on release', () => {
  const c = setup4(false)
  const a = breq(c, {})
  assert.equal(a.decision, 'granted'); assert.equal(a.lease.class, 'browser'); assert.equal(a.lease.browser_reuse, true); assert.equal(a.lease.max_browsers, 1)
  const b = breq(c, {project: 'beta', priority: 4}), d = breq(c, {project: 'gamma', priority: 1})
  assert.equal(b.decision, 'queued'); assert.ok(b.reasons.includes('browser_concurrency'))
  assert.equal(d.decision, 'queued')
  assert.equal(req(c, {project: 'delta', cpu_pct: 5}).decision, 'granted')       // non-browser work is not blocked by the browser slot
  const r = L.release(c.db, c.base({project: 'alpha', id: a.lease.id}))
  assert.deepEqual(r.promoted, [d.lease.id])                                      // higher priority first
  assert.equal(states(c.db)[b.lease.id], 'queued')
  assert.equal(c.db.prepare("SELECT COUNT(*) n FROM leases WHERE class='browser' AND state='active'").get().n, 1)
})

test('max_browser_leases policy is honoured', () => {
  const c = setup4(false)
  const pol = {policy: {max_browser_leases: 2}}
  assert.equal(breq(c, pol).decision, 'granted')
  assert.equal(breq(c, {project: 'beta', ...pol}).decision, 'granted')
  assert.equal(breq(c, {project: 'gamma', ...pol}).decision, 'queued')
})

test('fresh-profile-per-test browser leases are denied unless policy allows', () => {
  const c = setup4(false)
  for (const o of [{browser_reuse: false}, {max_browsers: 2}, {browser_reuse: false, max_browsers: 4}]) {
    const r = breq(c, o)
    assert.equal(r.decision, 'denied'); assert.deepEqual(r.reasons, ['fresh_profile_per_test_disallowed'])
  }
  assert.equal(c.db.prepare('SELECT COUNT(*) n FROM leases').get().n, 0)
  const ok = breq(c, {browser_reuse: false, max_browsers: 3, policy: {allow_fresh_profiles: true}})
  assert.equal(ok.decision, 'granted'); assert.equal(ok.lease.browser_reuse, false); assert.equal(ok.lease.max_browsers, 3)
})

test('browser declarations are validated; non-browser leases cannot carry them', () => {
  const c = setup4(false)
  assert.throws(() => req(c, {class: 'browser', purpose: 'e2e'}), {code: 'E_INVALID'})                       // browser_reuse undeclared
  assert.throws(() => req(c, {class: 'browser', browser_reuse: true, purpose: 'e2e'}), {code: 'E_INVALID'}) // max_browsers undeclared
  assert.throws(() => breq(c, {max_browsers: 5}), {code: 'E_INVALID'})
  assert.throws(() => breq(c, {max_browsers: 0}), {code: 'E_INVALID'})
  assert.throws(() => req(c, {class: 'firefox'}), {code: 'E_INVALID'})
  assert.throws(() => req(c, {browser_reuse: true}), {code: 'E_INVALID'})
})

test('turning the hold on again blocks new browser leases, reports live ones, and keeps queued ones from promoting', () => {
  const c = setup4(false)
  const a = breq(c, {}), q = breq(c, {project: 'beta'})
  assert.equal(q.decision, 'queued')
  const h = L.setBrowserHold(c.db, {on: true, reason: 'regression', by: 'owner', now: 1001})
  assert.equal(h.on, true); assert.equal(h.by, 'owner'); assert.deepEqual(h.live_browser_leases.map(x => x.id), [a.lease.id, q.lease.id].filter(id => states(c.db)[id] === 'active' || states(c.db)[id] === 'yield_requested'))
  assert.equal(breq(c, {project: 'gamma'}).decision, 'denied')
  L.release(c.db, c.base({project: 'alpha', id: a.lease.id}))
  assert.equal(states(c.db)[q.lease.id], 'queued')                                // held: not promoted
  L.setBrowserHold(c.db, {on: false, reason: 'ok', by: 'owner', now: 1002})
  assert.deepEqual(L.promote(c.db, 1003, sample()).granted, [q.lease.id])
})

test('setBrowserHold validates input', () => {
  const c = setup4()
  assert.throws(() => L.setBrowserHold(c.db, {on: 'yes', reason: 'x', by: 'o', now: 1}), {code: 'E_INVALID'})
  assert.throws(() => L.setBrowserHold(c.db, {on: false, reason: '', by: 'o', now: 1}), {code: 'E_INVALID'})
  assert.throws(() => L.setBrowserHold(c.db, {on: false, reason: 'x', by: '', now: 1}), {code: 'E_INVALID'})
})

test('observations record class', () => {
  const c = setup4()
  breq(c, {}); req(c, {cpu_pct: 1}); L.admit(c.db, {project: 'alpha', priority: 3, heavy: true, class: 'browser', now: 1000})
  const o = c.db.prepare('SELECT kind, class, decision FROM observations ORDER BY id').all().map(r => ({...r}))
  assert.deepEqual(o, [{kind: 'request', class: 'browser', decision: 'denied'}, {kind: 'request', class: 'general', decision: 'granted'}, {kind: 'admit', class: 'browser', decision: 'blocked'}])
})

test('browser ops schemas and handlers', () => {
  const ops = L.OPS_FRAGMENT
  assert.equal(ops.browser_hold.auth, 'any'); assert.ok(!ops.browser_hold.mutation)
  assert.equal(ops.browser_hold_set.auth, 'owner'); assert.equal(ops.browser_hold_set.mutation, true)
  const ok = {priority: 3, purpose: 'e2e', class: 'browser', browser_reuse: true, max_browsers: 1}
  validate(ops.lease_request.input, ok)
  assert.throws(() => validate(ops.lease_request.input, {...ok, max_browsers: 5}))
  assert.throws(() => validate(ops.lease_request.input, {...ok, class: 'other'}))
  validate(ops.lease_admit.input, {priority: 0, class: 'browser'})
  const c = setup4()
  const h = L.createHandlers({db: c.db, now: () => 2000, hw: () => sample()})
  assert.equal(h.browser_hold({}).on, true)
  assert.equal(h.lease_request({project: 'alpha'}, ok).reasons[0], 'browser_hold')
  assert.equal(h.lease_admit({project: 'alpha'}, {priority: 0, class: 'browser'}).reason, 'browser_hold')
  assert.equal(h.browser_hold_set({}, {on: false, reason: 'verified in disposable env'}).on, false)
  assert.equal(h.lease_request({project: 'alpha'}, ok).decision, 'granted')
  assert.equal(h.lease_request({project: 'beta'}, ok).decision, 'queued')
})
// ---- per-project browser-hold exemptions (V5) ----
function setup5() { const c = setup4(); c.db.exec(L.MIGRATION_SQL_V5); return c }

test('exemption lifts the hold for that project only; others stay held', () => {
  const c = setup5()
  const x = L.setBrowserExemption(c.db, {project: 'alpha', on: true, reason: 'owner: alpha only', by: 'owner', now: c.clock.t})
  assert.equal(x.expires, c.clock.t + L.EXEMPT_TTL_DEFAULT_S); assert.equal(x.hold.on, true)
  assert.equal(L.browserHold(c.db).on, true)                                           // the global hold is untouched
  assert.equal(breq(c, {}).decision, 'granted')
  const b = breq(c, {project: 'beta'})
  assert.equal(b.decision, 'denied'); assert.deepEqual(b.reasons, ['browser_hold'])
  assert.equal(L.admit(c.db, {project: 'alpha', priority: 3, heavy: false, class: 'browser', now: c.clock.t}).ok, true)
  assert.equal(L.admit(c.db, {project: 'beta', priority: 3, heavy: false, class: 'browser', now: c.clock.t}).reason, 'browser_hold')
  assert.equal(L.browserHeldFor(c.db, undefined, c.clock.t), true)                    // no project => held
})

test('exemptions expire, keep the one-browser policy, and fail safe without the table', () => {
  const c = setup5()
  L.setBrowserExemption(c.db, {project: 'alpha', on: true, reason: 'r', by: 'owner', ttl_s: 60, now: c.clock.t})
  const fresh = breq(c, {browser_reuse: false})
  assert.deepEqual(fresh.reasons, ['fresh_profile_per_test_disallowed'])              // policy checks still apply
  c.clock.t += 61
  assert.deepEqual(breq(c, {}).reasons, ['browser_hold'])
  assert.deepEqual(L.browserExemptions(c.db, c.clock.t), [])
  assert.throws(() => L.setBrowserExemption(c.db, {project: 'alpha', on: true, reason: 'r', by: 'o', ttl_s: L.EXEMPT_TTL_MAX_S + 1, now: 1}), {code: 'E_INVALID'})
  assert.throws(() => L.setBrowserExemption(c.db, {project: 'Bad Name', on: true, reason: 'r', by: 'o', now: 1}), {code: 'E_INVALID'})
  const v4 = setup4()
  assert.throws(() => L.setBrowserExemption(v4.db, {project: 'alpha', on: true, reason: 'r', by: 'o', now: 1}), /MIGRATION_SQL_V5/)
  assert.equal(L.browserHeldFor(v4.db, 'alpha', 1), true)
})

test('switching the hold on revokes every exemption; removing one re-holds that project', () => {
  const c = setup5()
  L.setBrowserExemption(c.db, {project: 'alpha', on: true, reason: 'r', by: 'owner', now: c.clock.t})
  L.setBrowserExemption(c.db, {project: 'beta', on: true, reason: 'r', by: 'owner', now: c.clock.t})
  assert.deepEqual(L.setBrowserExemption(c.db, {project: 'beta', on: false, reason: 'done', by: 'owner', now: c.clock.t}).exemptions.map(e => e.project), ['alpha'])
  const h = L.setBrowserHold(c.db, {on: true, reason: 'authwatch: trip', by: 'authwatch', now: c.clock.t})
  assert.deepEqual(h.revoked_exemptions, ['alpha'])
  assert.deepEqual(breq(c, {}).reasons, ['browser_hold'])
})

test('queued browser lease of an exempt project is promoted; a held project is not', () => {
  const c = setup5()
  L.setBrowserExemption(c.db, {project: 'alpha', on: true, reason: 'r', by: 'owner', now: c.clock.t})
  assert.equal(breq(c, {}).decision, 'granted')
  const q = breq(c, {session: 's2'})
  assert.equal(q.decision, 'queued'); assert.ok(q.reasons.includes('browser_concurrency'))
  L.release(c.db, c.base({project: 'alpha', id: 1}))
  assert.equal(c.db.prepare('SELECT state FROM leases WHERE id=?').get(q.lease.id).state, 'active')
})

test('exempt op schema and handlers report exemptions read-only', () => {
  const ops = L.OPS_FRAGMENT
  validate(ops.browser_hold_exempt_set.input, {project: 'alpha', on: true, reason: 'owner', ttl_s: 3600})
  assert.throws(() => validate(ops.browser_hold_exempt_set.input, {project: 'alpha', on: true, reason: 'x', ttl_s: 30}))
  const c = setup5()
  const h = L.createHandlers({db: c.db, now: () => 2000, hw: () => sample()})
  assert.equal(h.browser_hold_exempt_set({}, {project: 'alpha', on: true, reason: 'owner'}).exempt, true)
  const v = h.browser_hold({project: 'beta'})
  assert.equal(v.on, true); assert.deepEqual(v.exemptions, [{project: 'alpha', expires: 2000 + L.EXEMPT_TTL_DEFAULT_S}]); assert.equal(v.held_for_caller, true)
  assert.equal(h.browser_hold({project: 'alpha'}).held_for_caller, false)
})

test('memory floor: a heavy lease that would leave less than the floor free is refused at any priority; existing leases stay', () => {
  const c = setup()
  const at = (free, extra = {}) => sample({mem_total_bytes: 32768 * MiB, mem_free_bytes: free * MiB, min_free_mib: 2048, ...extra})
  const held = req(c, {cpu_pct: 30, sample: at(20000)})
  assert.equal(held.decision, 'granted')
  for (const priority of [0, 3]) {
    const who = {priority, project: 'beta', session: 'b', mem_mib: 1024}
    const r = req(c, {...who, sample: at(3071)})                      // would leave 2047 MiB
    assert.equal(r.decision, 'denied'); assert.deepEqual(r.reasons, ['memory_floor'])
    const a = L.admit(c.db, {project: 'beta', priority, heavy: true, now: c.clock.t, sample: at(2047)})
    assert.equal(a.ok, false); assert.equal(a.reason, 'memory_floor')
  }
  assert.equal(states(c.db)[held.lease.id], 'active')                 // not revoked
  assert.equal(L.admit(c.db, {project: 'beta', priority: 3, heavy: false, now: c.clock.t, sample: at(100)}).ok, true)
  assert.equal(L.admit(c.db, {project: 'beta', priority: 3, heavy: true, now: c.clock.t, sample: at(2048)}).ok, true)
  // exactly 2048 left is allowed, even above 90% in use: the floor replaces the percentage ceilings
  assert.equal(req(c, {project: 'beta', session: 'b', mem_mib: 1024, sample: at(3072)}).decision, 'granted')
})

test('memory floor: default 2048 MiB; config may change it but never below 1024; no floor keeps the fraction reserve', () => {
  assert.equal(L.minFreeMib(undefined), 2048)
  assert.equal(L.minFreeMib('4096'), 2048)
  assert.equal(L.minFreeMib(4096), 4096)
  assert.equal(L.minFreeMib(512), 1024)
  assert.equal(L.minFreeMib(0), 1024)
  assert.equal(L.capacityOf(sample({min_free_mib: 1})).min_free_mib, 1024)
  assert.equal(L.capacityOf(sample()).min_free_mib, null)
  const c = setup()
  const r = req(c, {mem_mib: 1024, sample: sample({mem_free_bytes: 5000 * MiB, min_free_mib: 4096})})
  assert.deepEqual(r.reasons, ['memory_floor'])
})

test('memory floor: a queued heavy lease is not promoted while free memory would fall below the floor', () => {
  const c = setup()
  const ok = sample({min_free_mib: 2048})
  const first = req(c, {cpu_pct: 90, sample: ok})
  const q = req(c, {cpu_pct: 50, project: 'beta', session: 'b', sample: ok})
  assert.equal(q.decision, 'queued')
  L.release(c.db, c.base({project: 'alpha', id: first.lease.id, sample: sample({mem_free_bytes: 2000 * MiB, min_free_mib: 2048})}))
  assert.equal(states(c.db)[q.lease.id], 'queued')
  L.tick(c.db, c.base({sample: ok}))
  assert.equal(states(c.db)[q.lease.id], 'active')
})
