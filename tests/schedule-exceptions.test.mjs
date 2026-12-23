// Dated one-time availability exceptions. Detroit is UTC-5 on 2026-12-23 and switches EST -> EDT on 2026-03-08 at 02:00.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {validate} from '../lib/schema.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import * as M from '../lib/mrlan.mjs'
import {scheduleState, collect} from '../lib/fleetmonitor.mjs'
import {sandbox} from './helpers/sandbox.mjs'

const at = iso => Date.parse(iso) / 1000
const OWNER = {kind: 'owner'}
let T = at('2026-12-23T00:00:00-05:00')
const mkdb = () => { const db = new DatabaseSync(':memory:'); db.exec(M.MIGRATION_SQL); db.exec('CREATE TABLE audit(seq INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, actor TEXT, op TEXT, request_id TEXT, detail TEXT)'); db.exec(M.MIGRATION_SQL_EXCEPTIONS); return db }
const mk = () => { T = at('2026-12-23T00:00:00-05:00'); const db = mkdb(); return {db, h: M.createHandlers({db, cfg: {}, now: () => T})} }
const add = (h, a) => h.worker_exception(OWNER, {action: 'add', worker: 'precision', kind: 'available', reason: 'owner request', ...a}, 'r1')
const av = (db, worker, iso) => M.availabilityC(M.withExceptions(M.normalizeConfig({}), M.loadExceptions(db, at(iso))), worker, at(iso))

test('an available exception opens precision at 01:30-02:00 Detroit, then and only then', () => {
  const {db, h} = mk()
  add(h, {start: '2026-12-23T01:30:00-05:00', end: '2026-12-23T02:00:00-05:00'})
  assert.equal(av(db, 'precision', '2026-12-23T01:29:59-05:00').available, false)
  const a = av(db, 'precision', '2026-12-23T01:30:00-05:00')
  assert.equal(a.available, true); assert.equal(a.reason, 'exception_available'); assert.equal(a.window_end, at('2026-12-23T02:00:00-05:00')); assert.equal(a.minutes_left, 30)
  assert.equal(av(db, 'precision', '2026-12-23T01:59:59-05:00').available, true)
  const after = av(db, 'precision', '2026-12-23T02:00:00-05:00')
  assert.equal(after.available, false); assert.equal(after.reason, 'scheduled_downtime'); assert.equal(after.next_window_start, at('2026-12-23T08:00:00-05:00'))
})

test('the stop margin applies before the exception end', () => {
  const {db, h} = mk()
  add(h, {start: '2026-12-23T01:30:00-05:00', end: '2026-12-23T02:00:00-05:00'})
  assert.equal(M.scheduleGate(av(db, 'precision', '2026-12-23T01:40:00-05:00'), at('2026-12-23T01:40:00-05:00'), 10), null)
  assert.equal(M.scheduleGate(av(db, 'precision', '2026-12-23T01:50:00-05:00'), at('2026-12-23T01:50:00-05:00'), 10), 'window_closing')
  assert.equal(M.scheduleGate(av(db, 'precision', '2026-12-23T01:56:00-05:00'), at('2026-12-23T01:56:00-05:00'), 1), 'window_closing')
})

test('expired exceptions are ignored and pruned', () => {
  const {db, h} = mk()
  add(h, {start: '2026-12-23T01:30:00-05:00', end: '2026-12-23T02:00:00-05:00'})
  assert.equal(h.worker_exception(OWNER, {action: 'list'}).exceptions.length, 1)
  assert.equal(av(db, 'precision', '2026-12-23T02:00:01-05:00').available, false)   // ignored even before pruning
  assert.deepEqual(M.loadExceptions(db, at('2026-12-23T02:00:00-05:00')), [])
  T = at('2026-12-23T02:00:01-05:00')
  assert.deepEqual(h.worker_exception(OWNER, {action: 'list'}).exceptions, [])
  assert.equal(db.prepare('SELECT COUNT(*) n FROM worker_exceptions').get().n, 0)   // pruned
})

test('the permanent schedule is unchanged outside the exception, including the next night', () => {
  const {db, h} = mk()
  add(h, {start: '2026-12-23T01:30:00-05:00', end: '2026-12-23T02:00:00-05:00'})
  const noon = av(db, 'precision', '2026-12-23T12:00:00-05:00')
  assert.equal(noon.reason, 'scheduled_window'); assert.equal(noon.window_end, at('2026-12-23T22:00:00-05:00'))
  assert.equal(av(db, 'precision', '2026-12-23T22:30:00-05:00').available, false)
  assert.equal(av(db, 'precision', '2026-12-24T01:30:00-05:00').available, false)   // next night stays closed
  assert.equal(av(db, 'bessie', '2026-12-23T03:00:00-05:00').reason, 'always')
  // it also matches the exception-free answer for a time with no exception
  assert.deepEqual(av(db, 'precision', '2026-12-24T12:00:00-05:00'), M.availability('precision', at('2026-12-24T12:00:00-05:00'), {}))
})

test('an unavailable exception closes a daytime window and caps the window before it', () => {
  const {db, h} = mk()
  add(h, {kind: 'unavailable', start: '2026-12-23T12:00:00-05:00', end: '2026-12-23T13:00:00-05:00'})
  const before = av(db, 'precision', '2026-12-23T11:30:00-05:00')
  assert.equal(before.available, true); assert.equal(before.window_end, at('2026-12-23T12:00:00-05:00'))
  assert.equal(M.scheduleGate(before, at('2026-12-23T11:30:00-05:00'), 30), 'window_closing')
  const during = av(db, 'precision', '2026-12-23T12:30:00-05:00')
  assert.equal(during.available, false); assert.equal(during.reason, 'exception_unavailable'); assert.equal(during.next_window_start, at('2026-12-23T13:00:00-05:00'))
  const later = av(db, 'precision', '2026-12-23T13:00:00-05:00')
  assert.equal(later.available, true); assert.equal(later.window_end, at('2026-12-23T22:00:00-05:00'))
  // unavailable wins over an overlapping available exception
  add(h, {start: '2026-12-23T12:00:00-05:00', end: '2026-12-23T13:00:00-05:00'})
  assert.equal(av(db, 'precision', '2026-12-23T12:30:00-05:00').available, false)
  // an always-on worker can also be closed for a dated period, and nothing else changes
  add(h, {worker: 'bessie', kind: 'unavailable', start: '2026-12-23T03:00:00-05:00', end: '2026-12-23T04:00:00-05:00'})
  assert.equal(av(db, 'bessie', '2026-12-23T03:30:00-05:00').available, false)
  assert.equal(av(db, 'bessie', '2026-12-23T04:00:00-05:00').reason, 'always')
})

test('an exception adjacent to the permanent window extends it', () => {
  const {db, h} = mk()
  add(h, {start: '2026-12-23T07:00:00-05:00', end: '2026-12-23T08:30:00-05:00'})
  const a = av(db, 'precision', '2026-12-23T07:30:00-05:00')
  assert.equal(a.available, true); assert.equal(a.window_end, at('2026-12-23T22:00:00-05:00'))
})

test('exceptions are DST safe (Detroit spring-forward day)', () => {
  const {db, h} = mk()
  T = at('2026-03-07T12:00:00-05:00')
  add(h, {start: '2026-03-08T01:30:00-05:00', end: '2026-03-08T03:00:00-04:00'})   // 30 real minutes: 02:00 local does not exist
  const a = av(db, 'precision', '2026-03-08T01:59:59-05:00')
  assert.equal(a.available, true); assert.equal(a.window_end, at('2026-03-08T07:00:00Z')); assert.equal(a.minutes_left, 0)
  assert.equal(av(db, 'precision', '2026-03-08T03:00:00-04:00').available, false)
  assert.equal(av(db, 'precision', '2026-03-08T08:00:00-04:00').reason, 'scheduled_window')
})

test('validation: 12 h cap, future end, offsets, kinds, worker and reason', () => {
  const {db, h} = mk()
  const code = a => { try { add(h, a); return null } catch (e) { return e.code } }
  const s = '2026-12-23T01:00:00-05:00'
  assert.equal(code({start: s, end: '2026-12-23T13:00:01-05:00'}), 'E_INVALID')    // 12 h + 1 s
  assert.equal(code({start: s, end: '2026-12-23T13:00:00-05:00'}), null)           // exactly 12 h
  assert.equal(code({start: '2026-12-22T01:00:00-05:00', end: '2026-12-22T02:00:00-05:00'}), 'E_INVALID')   // already over
  assert.equal(code({start: s, end: s}), 'E_INVALID')
  assert.equal(code({start: '2026-12-23T01:00:00', end: '2026-12-23T02:00:00'}), 'E_INVALID')   // no offset
  assert.equal(code({start: 'tomorrow', end: '2026-12-23T02:00:00-05:00'}), 'E_INVALID')
  assert.equal(code({start: s, end: '2026-12-23T02:00:00-05:00', kind: 'maybe'}), 'E_INVALID')
  assert.equal(code({start: s, end: '2026-12-23T02:00:00-05:00', worker: 'Bad Name'}), 'E_INVALID')
  const x = add(h, {start: s, end: '2026-12-23T02:00:00-05:00', reason: 'a\u0000b\n\tc   password: hunter2 ' + 'z'.repeat(200)}).exception
  assert.ok(x.reason.length <= 80 && !/[\u0000-\u001f]/.test(x.reason) && !x.reason.includes('hunter2'), x.reason)
  assert.throws(() => h.worker_exception(OWNER, {action: 'remove'}), {code: 'E_INVALID'})
  assert.throws(() => h.worker_exception(OWNER, {action: 'remove', id: 9999}), {code: 'E_NOT_FOUND'})
  assert.deepEqual(h.worker_exception(OWNER, {action: 'remove', id: x.id}), {removed: x.id})
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit WHERE op='worker_exception'").get().n >= 3, true)
})

test('op is owner-only, never on MCP, schema-closed; handler refuses non-owners', () => {
  assert.equal(OPS.worker_exception.auth, 'owner'); assert.equal(OPS.worker_exception.mutation, true)
  assert.equal(mcpTools().some(t => t.name === 'worker_exception'), false)
  assert.equal(OPS.worker_exception.input.additionalProperties, false)
  validate(OPS.worker_exception.input, {action: 'add', worker: 'precision', start: '2026-12-23T01:30:00-05:00', end: '2026-12-23T02:00:00-05:00', kind: 'available', reason: 'x'})
  for (const f of ['command', 'script']) assert.throws(() => validate(OPS.worker_exception.input, {action: 'list', [f]: 'x'}), {code: 'E_INVALID'})
  const {h} = mk()
  assert.throws(() => h.worker_exception({kind: 'project', project: 'alpha'}, {action: 'list'}), {code: 'E_FORBIDDEN'})
})

test('daemon: a project token is rejected, the owner can add, list and remove; migration created the table', async () => {
  const sb = await sandbox({tag: 'mr-exc-'})
  try {
    const core = sb.core(), iso = s => new Date((sb.T0 + 10 + s) * 1000).toISOString()   // the sandbox clock is synthetic
    assert.ok(core.db.prepare("SELECT 1 FROM sqlite_master WHERE name='worker_exceptions'").get())
    const p = sb.project(core, 'app1')
    assert.equal(p.code('worker_exception', {action: 'list'}), 'E_FORBIDDEN')
    assert.equal(p.code('worker_exception', {action: 'add', worker: 'precision', kind: 'available', start: iso(60), end: iso(120)}), 'E_FORBIDDEN')
    assert.throws(() => core.handle('not-a-token', 'worker_exception', {action: 'list'}), {code: 'E_AUTH'})
    const start = iso(3600), end = iso(7200)
    const r = sb.ownerCall(core, 'worker_exception', {action: 'add', worker: 'precision', kind: 'available', start, end, reason: 'test'})
    assert.equal(r.exception.worker, 'precision')
    assert.equal(sb.ownerCall(core, 'worker_exception', {action: 'list'}).exceptions.length, 1)
    assert.equal(core.db.prepare("SELECT COUNT(*) n FROM audit WHERE op='worker_exception' AND actor='owner'").get().n, 1)
    assert.deepEqual(sb.ownerCall(core, 'worker_exception', {action: 'remove', id: r.exception.id}), {removed: r.exception.id})
  } finally { await sb.cleanup() }
})

test('workerView and probing honor exceptions (an excepted worker is probed, a closed one is not)', async () => {
  const {db, h} = mk()
  const cfg = {mrlan: {enabled: true, workers: {precision: {}, bessie: {}}}}
  T = at('2026-12-23T01:35:00-05:00')
  assert.equal(M.workerView(db, cfg, 'precision', T).availability.available, false)
  add(h, {start: '2026-12-23T01:30:00-05:00', end: '2026-12-23T02:00:00-05:00'})
  assert.equal(M.workerView(db, cfg, 'precision', T).availability.available, true)
  const calls = []
  const probe = M.createProbe({db, cfg, now: () => T, runner: async ([, n]) => { calls.push(n); return JSON.stringify({LogicalProcessors: 8, CpuLoadPercent: 1, TotalMiB: 32000, AvailableMiB: 20000, DiskFreeGiB: 90}) }})
  await probe.refresh()
  assert.deepEqual(calls.sort(), ['bessie', 'precision'])
  calls.length = 0; T = at('2026-12-23T02:10:00-05:00')
  await probe.refresh()
  assert.deepEqual(calls, ['bessie'])   // exception over: precision is not woken
})

test('fleet monitor uses the same source of truth', async () => {
  const night = at('2026-12-23T01:35:00-05:00') * 1000, ex = [{worker: 'precision', start: at('2026-12-23T01:30:00-05:00'), end: at('2026-12-23T02:00:00-05:00'), kind: 'available'}]
  assert.equal(scheduleState('precision', night).scheduled, false)
  assert.equal(scheduleState('precision', night, ex).scheduled, true)
  assert.equal(scheduleState('precision', night, ex).window, '08:00-22:00 Detroit')
  assert.equal(scheduleState('precision', at('2026-12-23T12:00:00-05:00') * 1000).scheduled, true)
  const seen = []
  const callOp = async (op, args) => op === 'worker_exception' ? {exceptions: [{worker: 'precision', kind: 'available', start: '2026-12-23T01:30:00-05:00', end: '2026-12-23T02:00:00-05:00'}, {junk: 1}]} : {}
  const probe = async (_f, {names}) => { seen.push(names); return {ok: true, ms: 1, workers: {}} }
  await collect({callOp, fleet: 'f', probe, now: () => night})
  assert.deepEqual(seen[0], ['bessie', 'precision'])
  await collect({callOp: async () => { throw new Error('x') }, fleet: 'f', probe, now: () => night})
  assert.deepEqual(seen[1], ['bessie'])   // unreadable exceptions never wake a worker
})
