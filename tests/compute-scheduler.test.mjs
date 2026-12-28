// Deterministic compute scheduler: injected clock, exec, free memory and worker telemetry. No real worker, network or model is ever contacted.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {MIGRATIONS} from '../lib/store.mjs'
import {SCHEMA_VERSION} from '../lib/paths.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import * as M from '../lib/mrlan.mjs'
import * as C from '../lib/computesched.mjs'

const at = iso => Date.parse(iso) / 1000
const SID = '0123456789ab-fedcba987654'
const GiB = 1 << 30
const OWNER = {kind: 'owner', project: null}
const cfgOf = (over = {}) => ({mrlan: {enabled: true, dispatch: 'manual', fleet: 'fleet.mjs', job_kinds: ['test', 'smoke', 'install', 'check'],
  workers: {bessie: {allowed_classification: 'L1'}, precision: {allowed_classification: 'L2'}},
  projects: {
    alpha: {remote: true, auto_dispatch: true, max_classification: 'L1', trusted_job_kinds: ['test', 'smoke', 'install', 'check']},
    beta: {remote: true, auto_dispatch: true, max_classification: 'L1', trusted_job_kinds: ['test']},
    optout: {remote: true, max_classification: 'L1', trusted_job_kinds: ['test']},
    sens: {remote: true, auto_dispatch: true, max_classification: 'L2', trusted_job_kinds: ['test']}}, ...over}})
const statusText = (mem, name = 'bessie') => `${name} {\n  AvailableMiB: ${mem},\n  TotalMiB: 57000,\n  LogicalProcessors: 48,\n  CpuLoadPercent: 10,\n  DiskFreeGiB: 100\n}\n`
const FAIL_OUT = 'ℹ tests 3\nℹ pass 2\nℹ fail 1\n✖ widget parses the header (2.1ms)\n'
const PASS_OUT = 'ℹ tests 3\nℹ pass 3\nℹ fail 0\n'

function world({c = cfgOf(), now = at('2026-12-23T10:00:00-05:00'), free = 16 * GiB, total = 16 * GiB, tiers = {}, trusted = [], workers = {bessie: 40000, precision: 40000}} = {}) {
  const db = new DatabaseSync(':memory:')
  for (const m of MIGRATIONS.slice(1)) db.exec(m)
  const w = {db, T: now, free, calls: [], runs: [], runBehavior: () => ({code: 0, stdout: PASS_OUT, stderr: ''}), sendBehavior: () => ({code: 0, stdout: `Snapshot ID: ${SID}\n`, stderr: ''}), mem: {...workers}, memTotal: 57000, total, tiers}
  const addProject = id => db.prepare("INSERT INTO projects(id,root,status,created,updated) VALUES(?,?,'APPROVED',1,1)").run(id, '/repos/' + id)
  for (const id of ['alpha', 'beta', 'optout', 'sens']) addProject(id)
  w.tele = (name, mem, seen = w.T) => {   // stored worker telemetry (as the daemon probe would write it)
    const j = {reachable: true, cpu_visible: 48, cpu_load: 10, mem_available: mem, mem_total: w.memTotal, disk_free: 100000}
    db.prepare('INSERT INTO compute_workers(name,state,json,seen) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET state=excluded.state, json=excluded.json, seen=excluded.seen')
      .run(name, mem == null ? 'unknown_capacity' : 'ok', JSON.stringify(j), seen)
  }
  const refresh = () => { for (const [n, m] of Object.entries(w.mem)) w.tele(n, m) }
  refresh(); w.refresh = refresh
  w.exec = async (file, args) => {
    const [, kind, worker] = args; w.calls.push({kind, worker, args: args.slice(1)})
    if (kind === 'status') return {code: 0, stdout: statusText(w.mem[worker] ?? 40000, worker), stderr: ''}
    if (kind === 'send') return w.sendBehavior(worker)
    const r = w.runBehavior(worker, args)
    if (r && typeof r.then === 'function') return r
    return r
  }
  const cfg = c; for (const n of trusted) cfg.mrlan.workers[n].trusted_ip = true
  w.cfg = cfg
  w.callOp = async (name, a) => name === 'projects' ? {projects: db.prepare('SELECT id,status FROM projects').all()} : M.recordJob(db, a)
  w.net = null; w.netCalls = 0
  w.sched = C.createScheduler({db, cfg, now: () => w.T, exec: w.exec, freemem: () => w.free, totalmem: () => w.total, tierOf: id => w.tiers[id] ?? 'standard', callOp: w.callOp,
    networkReady: () => { w.netCalls++; return w.net }})
  w.h = C.createHandlers({db, cfg, now: () => w.T, sched: w.sched})
  w.ctx = id => ({kind: 'project', project: id, status: 'APPROVED'})
  w.enq = (id, a = {}) => w.h.compute_enqueue(w.ctx(id), {repo_ref: 'main', job_kind: 'test', ...a}).item
  w.item = id => db.prepare('SELECT * FROM compute_queue WHERE id=?').get(id)
  w.on = () => w.sched.setEnabled(true)
  w.go = async () => { const r = w.sched.step(); await w.sched.idle(); return r }
  w.diag = () => db.prepare('SELECT * FROM work_items').all()
  return w
}

test('migration 10 creates the queue and the schema version is 10', () => {
  assert.equal(SCHEMA_VERSION, 13)
  const w = world()
  const cols = w.db.prepare('PRAGMA table_info(compute_queue)').all().map(c => c.name)
  for (const k of ['id', 'project', 'repo_ref', 'job_kind', 'priority', 'state', 'attempts', 'max_attempts', 'not_before', 'worker', 'snapshot_id', 'created', 'updated', 'last_error']) assert.ok(cols.includes(k), k)
  assert.throws(() => w.db.prepare("INSERT INTO compute_queue(project,repo_ref,job_kind,state,created,updated) VALUES('a','r','test','bogus',1,1)").run())
})

test('autodispatch is off by default: nothing is sent even with an idle worker and queued work', async () => {
  const w = world(); w.enq('alpha')
  assert.equal(w.sched.enabled(), false)
  const r = await w.go()
  assert.equal(r.skipped, 'autodispatch_off'); assert.equal(w.calls.length, 0)
  w.on(); w.sched.setEnabled(false)
  assert.equal((await w.go()).skipped, 'autodispatch_off')
})

test('MrLAN disabled or dispatch disabled: nothing happens even when switched on', async () => {
  for (const over of [{enabled: false}, {dispatch: 'disabled'}]) {
    const w = world({c: cfgOf(over)}); w.on(); w.enq('alpha')
    assert.equal((await w.go()).skipped, 'mrlan_off'); assert.equal(w.calls.length, 0)
  }
})

test('an idle always-on worker picks the highest-priority eligible item (0 is highest, FIFO within a priority)', async () => {
  const w = world({workers: {bessie: 40000}}); w.on()
  const low = w.enq('alpha', {repo_ref: 'low', priority: 4}), hi = w.enq('beta', {repo_ref: 'hi', priority: 0}), mid = w.enq('alpha', {repo_ref: 'mid', priority: 2})
  const r = await w.go()
  assert.deepEqual(r.dispatched, [{id: hi.id, worker: 'bessie'}])
  assert.equal(w.item(hi.id).state, 'done'); assert.equal(w.item(low.id).state, 'queued'); assert.equal(w.item(mid.id).state, 'queued')
  // the existing fleetrun path ran: send then run, and one ledger row exists
  assert.deepEqual(w.calls.map(x => x.kind), ['status', 'send', 'run'])
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM compute_jobs').get().n, 1)
  assert.equal(w.item(hi.id).snapshot_id, SID.slice(0, 12))
  // the next pass takes the next priority
  assert.deepEqual((await w.go()).dispatched.map(d => d.id), [mid.id])
})

test('opt-out project and untrusted job kinds are never dispatched; callers cannot name a path or an untrusted kind', async () => {
  const w = world({workers: {bessie: 40000}}); w.on()
  const o = w.enq('optout')   // remote but no auto_dispatch opt-in
  assert.equal((await w.go()).dispatched.length, 0); assert.equal(w.item(o.id).state, 'queued')
  assert.equal(codeOf(() => w.h.compute_enqueue(w.ctx('beta'), {repo_ref: 'main', job_kind: 'install'})), 'E_FORBIDDEN')   // not in beta's trusted kinds
  assert.equal(codeOf(() => w.h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'C:/secret/repo', job_kind: 'test'})), 'E_INVALID')
  assert.equal(codeOf(() => w.h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'main', job_kind: 'rm-rf'})), 'E_INVALID')
  assert.equal(codeOf(() => w.h.compute_enqueue(w.ctx('ghost'), {repo_ref: 'main', job_kind: 'test'})), 'E_FORBIDDEN')
  assert.equal(codeOf(() => w.h.compute_enqueue({kind: 'enroll', project: null}, {repo_ref: 'main', job_kind: 'test'})), 'E_FORBIDDEN')
})
const codeOf = fn => { try { fn(); return null } catch (e) { return e.code ?? 'THROWN:' + e.message } }

test('classification gate: an L2 project is never dispatched automatically, not even to an L2 worker; L1 still goes', async () => {
  let w = world({workers: {bessie: 40000}}); w.on()
  const s = w.enq('sens')
  assert.equal((await w.go()).dispatched.length, 0); assert.equal(w.item(s.id).state, 'queued'); assert.equal(w.calls.length, 0)
  w = world({workers: {bessie: 40000, precision: 40000}}); w.on()
  const s2 = w.enq('sens')
  assert.equal((await w.go()).dispatched.length, 0); assert.equal(w.item(s2.id).state, 'queued')
  assert.ok(!w.calls.some(c => c.kind === 'send' || c.kind === 'run'), 'nothing of an L2 project is transferred')
  const a = w.enq('alpha')
  assert.equal((await w.go()).dispatched.find(d => d.id === a.id)?.id, a.id)
})

test('precision is not used at 03:00 or inside the stop margin, and is used at 08:05', async () => {
  for (const [iso, expect] of [['2026-12-23T03:00:00-05:00', 0], ['2026-12-23T07:59:00-05:00', 0], ['2026-12-23T21:56:00-05:00', 0], ['2026-12-23T21:46:00-05:00', 0], ['2026-12-23T21:45:00-05:00', 1], ['2026-12-23T22:30:00-05:00', 0], ['2026-12-23T08:05:00-05:00', 1], ['2026-12-23T12:00:00-05:00', 1]]) {
    const w = world({now: at(iso), workers: {precision: 40000}}); w.on()
    w.enq('alpha', {job_kind: 'check'})
    const r = await w.go()
    assert.equal(r.dispatched.length, expect, iso)
    if (!expect) assert.equal(w.calls.length, 0, 'a worker outside its window is never contacted: ' + iso)
  }
})

test('the stop margin uses the ledger median duration', async () => {
  const w = world({now: at('2026-12-23T21:30:00-05:00'), workers: {precision: 40000}}); w.on()
  w.db.prepare("INSERT INTO compute_jobs(worker,job_kind,finished,exec_s) VALUES('precision','check',1,2400)").run()   // median 40 min
  w.enq('alpha', {job_kind: 'check'})
  assert.equal((await w.go()).dispatched.length, 0)
  w.T = at('2026-12-23T20:30:00-05:00'); w.refresh()
  assert.equal((await w.go()).dispatched.length, 1)
})

test('precision only receives bounded job kinds; bessie takes the unbounded one', async () => {
  const w = world(); w.on()
  const inst = w.enq('alpha', {job_kind: 'install', priority: 0})
  const r = await w.go()
  assert.deepEqual(r.dispatched, [{id: inst.id, worker: 'bessie'}])
  const w2 = world({workers: {precision: 40000}}); w2.on(); const i2 = w2.enq('alpha', {job_kind: 'install'})
  assert.equal((await w2.go()).dispatched.length, 0); assert.equal(w2.item(i2.id).state, 'queued')
})

test('one in-flight job per worker; a second worker may run in parallel; the global cap holds', async () => {
  const w = world(); w.on()
  let release; const gate = new Promise(r => release = r); w.runBehavior = () => gate.then(() => ({code: 0, stdout: PASS_OUT, stderr: ''}))
  const a = w.enq('alpha', {repo_ref: 'a', priority: 1}), b = w.enq('alpha', {repo_ref: 'b', priority: 1}), c = w.enq('beta', {repo_ref: 'c', priority: 1})
  const r1 = w.sched.step()
  assert.equal(r1.dispatched.length, 2, 'two workers, two jobs')
  assert.deepEqual(new Set(r1.dispatched.map(d => d.worker)), new Set(['bessie', 'precision']))
  const r2 = w.sched.step()
  assert.equal(r2.dispatched.length, 0, 'every worker already has an in-flight job')
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM compute_queue WHERE state='queued'").get().n, 1)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM compute_queue WHERE state='running'").get().n, 2, 'marked running once the remote run starts')
  release(); await w.sched.idle()
  assert.equal((await w.go()).dispatched.length, 1)
  void a; void b; void c
  // global cap of 1
  const w2 = world({c: cfgOf({autodispatch_max: 1})}); w2.on(); w2.runBehavior = () => new Promise(() => {})
  w2.enq('alpha', {repo_ref: 'a'}); w2.enq('alpha', {repo_ref: 'b'})
  assert.equal(w2.sched.step().dispatched.length, 1); assert.equal(w2.sched.step().dispatched.length, 0)
})

test('a transient failure requeues with exponential backoff, then fails once attempts are exhausted', async () => {
  const w = world({workers: {bessie: 40000}}); w.on()
  w.sendBehavior = () => ({code: 255, stdout: '', stderr: 'connection reset'})
  const it = w.enq('alpha', {max_attempts: 3})
  let t = w.T
  await w.go()
  let row = w.item(it.id)
  assert.equal(row.state, 'queued'); assert.equal(row.attempts, 1); assert.equal(row.not_before, t + 60); assert.equal(row.last_error, 'send_failed'); assert.equal(row.worker, null)
  const before = w.calls.length
  w.T = t + 59; w.refresh()
  assert.equal((await w.go()).dispatched.length, 0, 'backing off'); assert.equal(w.calls.length, before)
  w.T = t + 60; w.refresh(); t = w.T
  await w.go(); row = w.item(it.id)
  assert.equal(row.attempts, 2); assert.equal(row.not_before, t + 120)
  w.T = t + 120; w.refresh()
  await w.go(); row = w.item(it.id)
  assert.equal(row.state, 'failed'); assert.equal(row.last_error, 'transient_exhausted'); assert.equal(row.attempts, 3)
  assert.equal(w.diag().length, 0, 'a connection failure is not a test failure: no diagnosis item')
  // recovery: a later success completes
  const w2 = world({workers: {bessie: 40000}}); w2.on(); let n = 0
  w2.sendBehavior = () => n++ === 0 ? {code: 255, stdout: '', stderr: ''} : {code: 0, stdout: `Snapshot ID: ${SID}\n`, stderr: ''}
  const i2 = w2.enq('alpha'); await w2.go(); w2.T += 61; w2.refresh(); await w2.go()
  assert.equal(w2.item(i2.id).state, 'done')
})

test('a transient refusal (low live worker memory) re-queues without using an attempt', async () => {
  const w2 = world({workers: {bessie: 40000}}); w2.on(); const i2 = w2.enq('alpha')
  const orig = w2.exec
  w2.sched = C.createScheduler({db: w2.db, cfg: w2.cfg, now: () => w2.T, freemem: () => w2.free, callOp: w2.callOp,
    exec: async (f, args) => args[1] === 'status' ? {code: 0, stdout: statusText(3000, args[2]), stderr: ''} : orig(f, args)})
  w2.sched.setEnabled(true)
  await w2.go()
  const r = w2.item(i2.id)
  assert.equal(r.state, 'queued'); assert.equal(r.attempts, 0); assert.equal(r.last_error, 'insufficient_memory'); assert.equal(r.not_before, w2.T + C.REFUSAL_RETRY_S)
  assert.equal(w2.calls.some(c => c.kind === 'send'), false)
})

test('a genuine test failure creates exactly one diagnosis work item, even when the same snapshot fails again', async () => {
  const w = world({workers: {bessie: 40000}}); w.on()
  w.runBehavior = () => ({code: 1, stdout: FAIL_OUT, stderr: ''})
  const it = w.enq('alpha', {priority: 1})
  await w.go()
  assert.equal(w.item(it.id).state, 'failed'); assert.equal(w.item(it.id).last_error, 'tests_failed')
  let work = w.diag()
  assert.equal(work.length, 1)
  assert.equal(work[0].project, 'alpha'); assert.equal(work[0].required_capability, 'model:strong'); assert.equal(work[0].state, 'queued')
  assert.equal(work[0].objective, `Diagnose failing test on ${SID.slice(0, 12)}`)
  const ev = JSON.parse(work[0].evidence)
  assert.ok(ev.some(e => e === 'failing: widget parses the header'), JSON.stringify(ev)); assert.ok(ev.some(e => /1 failing, 2 passing/.test(e)))
  assert.equal(w.db.prepare('SELECT tests_fail FROM compute_jobs').get().tests_fail, 1)
  // same snapshot fails again (re-queued by the project): still one item
  const again = w.enq('alpha', {priority: 1}); await w.go()
  assert.equal(w.item(again.id).state, 'failed'); assert.equal(w.diag().length, 1)
  // a passing run creates none
  const w2 = world({workers: {bessie: 40000}}); w2.on(); w2.enq('alpha'); await w2.go(); assert.equal(w2.diag().length, 0)
})

test('failing test names are sanitized and bounded', () => {
  const names = C.failingTests(['ℹ tests 9', '✖ failing tests:', '✖ a/b.test.mjs: handles <script>alert(1)</script> (3ms)', 'not ok 4 - tap style name', '✖ ' + 'x'.repeat(200), ...Array.from({length: 20}, (_, i) => '✖ case ' + i)].join('\n'))
  assert.ok(names.length <= 8); assert.ok(names.every(n => n.length <= 80 && !/[<>]/.test(n)))
  assert.ok(!names.some(n => /^failing tests/i.test(n)))
  assert.ok(names.includes('tap style name'))
})

test('G16 low free memory (under 2 GiB) dispatches nothing; exactly 2 GiB is allowed', async () => {
  const w = world({workers: {bessie: 40000}, free: 2 * GiB - 1}); w.on(); w.enq('alpha')
  assert.equal((await w.go()).skipped, 'local_memory_low'); assert.equal(w.calls.length, 0)
  w.free = 2 * GiB
  assert.equal((await w.go()).dispatched.length, 1)
})

test('unknown, stale or insufficient worker memory is not capacity', async () => {
  let w = world({workers: {bessie: null}}); w.on(); w.enq('alpha')
  assert.equal((await w.go()).dispatched.length, 0); assert.equal(w.calls.length, 0)
  w = world({workers: {}}); w.on(); w.enq('alpha')   // no telemetry row at all
  assert.equal((await w.go()).dispatched.length, 0)
  w = world({workers: {bessie: 40000}}); w.on(); w.enq('alpha'); w.tele('bessie', 40000, w.T - 3600)   // stale
  assert.equal((await w.go()).dispatched.length, 0); assert.equal(w.calls.length, 0)
  w = world({workers: {bessie: 8771}}); w.on(); w.enq('alpha')   // max(2 GiB, 10% of 57000 MiB) + 3 GiB job budget
  assert.equal((await w.go()).dispatched.length, 0)
  w.tele('bessie', 8772)
  assert.equal((await w.go()).dispatched.length, 1)
})

test('an exception that closes a worker stops dispatch; one that opens precision at night allows it', async () => {
  const w = world({now: at('2026-12-23T03:00:00-05:00'), workers: {precision: 40000}}); w.on(); w.enq('alpha', {job_kind: 'check'})
  assert.equal((await w.go()).dispatched.length, 0)
  w.db.prepare("INSERT INTO worker_exceptions(worker,starts,ends,kind,reason,created) VALUES('precision',?,?,'available','',1)").run(at('2026-12-23T02:30:00-05:00'), at('2026-12-23T04:30:00-05:00'))
  assert.equal((await w.go()).dispatched.length, 1)
  const b = world({workers: {bessie: 40000}}); b.on(); b.enq('alpha')
  b.db.prepare("INSERT INTO worker_exceptions(worker,starts,ends,kind,reason,created) VALUES('bessie',?,?,'unavailable','',1)").run(b.T - 60, b.T + 3600)
  assert.equal((await b.go()).dispatched.length, 0)
})

test('drain: a job near a closing window is marked for checkpoint; after close it returns to the queue for another worker', async () => {
  const w = world({now: at('2026-12-23T21:00:00-05:00'), workers: {precision: 40000, bessie: 40000}}); w.on()
  w.runBehavior = (worker) => worker === 'precision' ? new Promise(() => {}) : {code: 0, stdout: PASS_OUT, stderr: ''}
  w.mem.bessie = 1000; w.refresh()   // bessie cannot take it yet
  const it = w.enq('alpha', {job_kind: 'check'})
  w.sched.step()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(w.item(it.id).worker, 'precision'); assert.equal(w.item(it.id).state, 'running'); assert.equal(w.item(it.id).drain, 0)
  w.T = at('2026-12-23T21:56:00-05:00'); w.mem.bessie = 40000; w.refresh()
  let r = w.sched.step()
  assert.deepEqual(r.drain_marked, [it.id]); assert.equal(w.item(it.id).drain, 1); assert.equal(w.item(it.id).state, 'running')
  w.T = at('2026-12-23T22:01:00-05:00'); w.refresh()
  r = w.sched.step(); await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(r.requeued, [it.id])
  assert.deepEqual(r.dispatched, [{id: it.id, worker: 'bessie'}], 'redistributed to the always-on worker in the same pass')
  assert.equal(w.item(it.id).state, 'done'); assert.equal(w.item(it.id).worker, 'bessie'); assert.equal(w.item(it.id).attempts, 1)
})

test('items not yet started when a window is closing stay queued (not dispatched to precision)', async () => {
  const w = world({now: at('2026-12-23T21:52:00-05:00'), workers: {precision: 40000}}); w.on()
  const it = w.enq('alpha', {job_kind: 'check'})
  assert.equal((await w.go()).dispatched.length, 0); assert.equal(w.item(it.id).state, 'queued'); assert.equal(w.calls.length, 0)
})

test('restart recovery: items left dispatching or running by a dead process are re-queued shortly', async () => {
  const w = world(); const it = w.enq('alpha')
  w.db.prepare("UPDATE compute_queue SET state='running', worker='bessie', attempts=1 WHERE id=?").run(it.id)
  const s = C.createScheduler({db: w.db, cfg: w.cfg, now: () => w.T, exec: w.exec, freemem: () => w.free, callOp: w.callOp})
  const r = w.item(it.id)
  assert.equal(r.state, 'queued'); assert.equal(r.worker, null); assert.equal(r.not_before, w.T + 30); assert.equal(r.last_error, 'interrupted'); void s
})

test('cancelling an in-flight item keeps the result out of the queue state', async () => {
  const w = world({workers: {bessie: 40000}}); w.on()
  let release; w.runBehavior = () => new Promise(r => release = () => r({code: 0, stdout: PASS_OUT, stderr: ''}))
  const it = w.enq('alpha'); w.sched.step(); await new Promise(r => setTimeout(r, 20))
  assert.equal(w.h.compute_cancel(w.ctx('alpha'), {id: it.id}).item.state, 'cancelled')
  release(); await w.sched.idle()
  assert.equal(w.item(it.id).state, 'cancelled')
  assert.equal(codeOf(() => w.h.compute_cancel(w.ctx('alpha'), {id: it.id})), 'E_CONFLICT')
})

test('enqueue dedupes an identical active item and caps per-project backlog', () => {
  const w = world()
  const a = w.h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'main', job_kind: 'test'}), b = w.h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'main', job_kind: 'test'})
  assert.equal(b.existing, true); assert.equal(b.item.id, a.item.id)
  for (let i = 0; i < C.MAX_ACTIVE_PER_PROJECT - 1; i++) w.h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'r' + i, job_kind: 'test'})
  assert.equal(codeOf(() => w.h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'overflow', job_kind: 'test'})), 'E_RATE_LIMIT')
})

test('owner-only op is never on MCP and refuses non-owners; the owner switch persists', () => {
  assert.equal(OPS.compute_autodispatch.auth, 'owner')
  const names = mcpTools().map(t => t.name)
  assert.ok(!names.includes('compute_autodispatch'))
  for (const n of ['compute_enqueue', 'compute_queue_list', 'compute_cancel']) { assert.ok(names.includes(n), n); assert.notEqual(OPS[n].auth, 'owner') }
  const w = world()
  assert.equal(codeOf(() => w.h.compute_autodispatch(w.ctx('alpha'), {enabled: true})), 'E_FORBIDDEN')
  assert.equal(codeOf(() => w.h.compute_autodispatch({kind: 'enroll', project: null}, {enabled: true})), 'E_FORBIDDEN')
  assert.equal(w.sched.enabled(), false)
  assert.equal(w.h.compute_autodispatch(OWNER, {}).enabled, false, 'omitting enabled only reads')
  assert.equal(w.h.compute_autodispatch(OWNER, {enabled: true}).enabled, true)
  const s2 = C.createScheduler({db: w.db, cfg: w.cfg, now: () => w.T, callOp: w.callOp})
  assert.equal(s2.enabled(), true, 'persisted in the database')
  assert.equal(w.h.compute_autodispatch(OWNER, {enabled: false}).enabled, false)
})

test('compartments: a project sees only its own queue; foreign ids answer like missing ones; the owner sees all', () => {
  const w = world()
  const a = w.enq('alpha'), b = w.enq('beta', {repo_ref: 'beta-private-label'})
  const la = w.h.compute_queue_list(w.ctx('alpha'), {}), lb = w.h.compute_queue_list(w.ctx('beta'), {})
  assert.deepEqual(la.items.map(i => i.id), [a.id]); assert.deepEqual(lb.items.map(i => i.id), [b.id])
  assert.ok(!JSON.stringify(la).includes('beta')); assert.ok(!JSON.stringify(lb).includes('alpha'))
  assert.ok(la.items.every(i => !('project' in i)))
  assert.equal(codeOf(() => w.h.compute_cancel(w.ctx('beta'), {id: a.id})), 'E_NOT_FOUND')
  assert.equal(codeOf(() => w.h.compute_cancel(w.ctx('beta'), {id: 99999})), 'E_NOT_FOUND', 'same answer as a nonexistent id')
  assert.equal(w.item(a.id).state, 'queued')
  const lo = w.h.compute_queue_list(OWNER, {})
  assert.deepEqual(lo.items.map(i => i.project).sort(), ['alpha', 'beta'])
  assert.equal(codeOf(() => w.h.compute_queue_list({kind: 'enroll', project: null}, {})), 'E_FORBIDDEN')
})

test('owner 90% rule: this machine needs max(2 GiB, 10% of RAM) free, the worker needs 10% of its own RAM plus the job budget', async () => {
  const w = world({workers: {bessie: 40000}, total: 64 * GiB, free: 6 * GiB}); w.on(); w.enq('alpha')   // reserve 6.4 GiB
  assert.equal((await w.go()).skipped, 'local_memory_low')
  w.free = 6.5 * GiB
  assert.equal((await w.go()).dispatched.length, 1)
  const big = world({workers: {bessie: 12000}}); big.memTotal = 100000; big.on(); big.refresh(); big.enq('alpha')   // 10000 + 3072 > 12000
  assert.equal((await big.go()).dispatched.length, 0)
  big.mem.bessie = 13072; big.refresh()
  assert.equal((await big.go()).dispatched.length, 1)
  const unk = world({workers: {bessie: 40000}}); unk.memTotal = null; unk.refresh(); unk.on(); unk.enq('alpha')
  assert.equal((await unk.go()).dispatched.length, 0, 'unknown total RAM is not capacity')
})

test('classification tiers: strict is never dispatched; elevated only with elevated_auto and only to a trusted_ip worker', async () => {
  let w = world({workers: {bessie: 40000}, tiers: {alpha: 'strict'}}); w.on(); w.enq('alpha')
  assert.equal((await w.go()).dispatched.length, 0); assert.equal(w.calls.length, 0)
  w = world({workers: {bessie: 40000}, tiers: {alpha: 'elevated'}, trusted: ['bessie']}); w.on(); w.enq('alpha')
  assert.equal((await w.go()).dispatched.length, 0, 'no elevated_auto')
  const c = cfgOf(); c.mrlan.projects.alpha.elevated_auto = true
  w = world({c, workers: {bessie: 40000}, tiers: {alpha: 'elevated'}}); w.on(); w.enq('alpha')
  assert.equal((await w.go()).dispatched.length, 0, 'worker not trusted_ip')
  const c2 = cfgOf(); c2.mrlan.projects.alpha.elevated_auto = true
  w = world({c: c2, workers: {bessie: 40000}, tiers: {alpha: 'elevated'}, trusted: ['bessie']}); w.on(); w.enq('alpha')
  assert.equal((await w.go()).dispatched.length, 1)
  w = world({workers: {bessie: 40000}, tiers: {alpha: 'standard'}}); w.on(); w.enq('alpha')
  assert.equal((await w.go()).dispatched.length, 1)
})

import * as WQ from '../lib/workqueue.mjs'
test('workqueue enqueue applies the tier floor itself: raised, never lowered, invalid floor refused', () => {
  const w = world()
  const e = (classification, floor) => WQ.enqueue(w.db, {project: 'alpha', now: w.T, repo_ref: 'r', objective: 'o', required_capability: 'deterministic', priority: 2, classification, floor}).item.classification
  assert.equal(e('L1', 'L4'), 'L4'); assert.equal(e('L1', 'L3'), 'L3'); assert.equal(e('L4', 'L3'), 'L4'); assert.equal(e('L1', null), 'L1'); assert.equal(e('L1'), 'L1')
  assert.throws(() => e('L1', 'bogus'), x => x.code === 'E_INVALID')
})

test('diagnosis work item for an elevated project is floored to L3', async () => {
  const c = cfgOf(); c.mrlan.projects.beta.elevated_auto = true
  const w = world({c, workers: {bessie: 40000}, tiers: {beta: 'elevated'}, trusted: ['bessie']}); w.on()
  w.runBehavior = () => ({code: 1, stdout: FAIL_OUT, stderr: ''})
  w.enq('beta'); await w.go()
  assert.equal(w.diag().find(r => r.project === 'beta')?.classification, 'L3')
})

test('compute_enqueue refuses projects the scheduler can never dispatch (strict; elevated without elevated_auto)', () => {
  const mk = (tiers, c = cfgOf()) => { const w = world({c, workers: {bessie: 40000}, tiers}); const h = C.createHandlers({db: w.db, cfg: w.cfg, now: () => w.T, sched: w.sched, tierOf: id => tiers[id] ?? 'standard'}); return {w, h} }
  let {w, h} = mk({alpha: 'strict'})
  assert.throws(() => h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'main', job_kind: 'test'}), e => e.code === 'E_FORBIDDEN' && /tier_strict/.test(e.message))
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM compute_queue').get().n, 0, 'nothing is queued')
  ;({w, h} = mk({alpha: 'elevated'}))
  assert.throws(() => h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'main', job_kind: 'test'}), e => e.code === 'E_FORBIDDEN' && /elevated_auto/.test(e.message))
  const c = cfgOf(); c.mrlan.projects.alpha.elevated_auto = true
  ;({w, h} = mk({alpha: 'elevated'}, c))
  assert.equal(h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'main', job_kind: 'test'}).ok, true, 'elevated with the opt-in may queue')
  ;({w, h} = mk({}))
  assert.equal(h.compute_enqueue(w.ctx('alpha'), {repo_ref: 'main', job_kind: 'test'}).ok, true)
})

test('network gate is off by default: dispatch never asks for readiness', async () => {
  assert.equal(M.normalizeConfig(cfgOf()).network_gate, false)
  assert.equal(M.normalizeConfig(cfgOf({network_gate: 'yes'})).network_gate, false, 'only literal true turns it on')
  const w = world({workers: {bessie: 40000}}); w.on(); w.net = false
  const it = w.enq('alpha')
  assert.deepEqual((await w.go()).dispatched, [{id: it.id, worker: 'bessie'}])
  assert.equal(w.netCalls, 0)
  assert.equal(w.h.compute_autodispatch(OWNER, {}).network_gate, false)
})

test('network gate on: unknown or not-ready holds dispatch; ready lets it through; no waiting work means no probe', async () => {
  const w = world({c: cfgOf({network_gate: true}), workers: {bessie: 40000}}); w.on()
  assert.equal(w.h.compute_autodispatch(OWNER, {}).network_gate, true)
  const idle = await w.go()
  assert.equal(idle.skipped, undefined); assert.equal(w.netCalls, 0, 'nothing queued: no readiness check')
  const it = w.enq('alpha')
  for (const v of [null, false, undefined, 1]) {
    w.net = v
    const r = await w.go()
    assert.equal(r.skipped, 'network_not_ready', String(v)); assert.equal(w.calls.length, 0); assert.equal(w.item(it.id).state, 'queued')
  }
  w.net = true
  assert.deepEqual((await w.go()).dispatched, [{id: it.id, worker: 'bessie'}])
  assert.equal(w.item(it.id).state, 'done')
})

test('network gate: the memory reserve is still checked first, and a not-yet-due item does not trigger a probe', async () => {
  const w = world({c: cfgOf({network_gate: true}), workers: {bessie: 40000}}); w.on(); w.net = true
  const it = w.enq('alpha')
  w.free = 1 * GiB
  assert.equal((await w.go()).skipped, 'local_memory_low'); assert.equal(w.netCalls, 0)
  w.free = 16 * GiB
  w.db.prepare('UPDATE compute_queue SET not_before=? WHERE id=?').run(w.T + 600, it.id)
  await w.go(); assert.equal(w.netCalls, 0)
})

test('network probe: lazy, one check at a time, cached for the recheck interval, stale results are not trusted', async () => {
  let T = 1000, runs = 0, release, pythons = []
  const run = py => { runs++; pythons.push(py); return new Promise(r => { release = r }) }
  const probe = C.createNetworkProbe({now: () => T, python: () => 'C:/py/python.exe', run})
  const flush = () => new Promise(r => setImmediate(r))
  assert.equal(probe(), null, 'no result yet'); await flush()
  assert.equal(runs, 1); assert.deepEqual(pythons, ['C:/py/python.exe'])
  assert.equal(probe(), null); await flush(); assert.equal(runs, 1, 'a check already running is not duplicated')
  release(0); await flush(); await flush()
  assert.equal(probe(), true, 'exit 0 means ready'); await flush(); assert.equal(runs, 1, 'cached')
  T += C.NETWORK_RECHECK_S
  assert.equal(probe(), true, 'old result served while the recheck runs'); await flush(); assert.equal(runs, 2)
  release(1); await flush(); await flush()
  assert.equal(probe(), false, 'exit 1 means wait')
  T += C.NETWORK_RECHECK_S; probe(); await flush(); release(7); await flush(); await flush()
  assert.equal(probe(), false, 'any other exit is not ready')
  T += C.NETWORK_RECHECK_S; probe(); await flush()
  T += C.NETWORK_STALE_S + 1
  assert.equal(probe(), null, 'a stale result is unknown while a check hangs')
  // a failing runner is unknown, never ready
  let T2 = 0
  const bad = C.createNetworkProbe({now: () => T2, run: () => Promise.reject(new Error('spawn failed'))})
  bad(); await flush(); await flush()
  assert.equal(bad(), null)
})
