import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {validate} from '../lib/schema.mjs'
import * as M from '../lib/mrlan.mjs'
import {zonedToDate} from '../lib/briefing.mjs'

const GiB = 1024
const statfs = () => ({bavail: 1e9, bsize: 4096})
const vols = () => [
  {id: 'N', root: 'X:\\work', media: 'nvme', min_free_gib: 25, dirs: ['jobs', 'snapshots', 'builds', 'dependencies', 'cache', 'indexing', 'temporary', 'artifacts']},
  {id: 'H', root: 'Y:\\work', media: 'hdd', min_free_gib: 10, max_parallel_io: 1, dirs: ['archives', 'compressed-history', 'completed-jobs', 'historical-indexes']}]
const mkcfg = (over = {}, w = {}) => ({mrlan: {enabled: true, dispatch: 'manual', job_kinds: ['build', 'test', 'install', 'smoke'],
  workers: {big: {allowed_classification: 'L2', cpu_logical: 96, ...w}, small: {allowed_classification: 'L1', cpu_logical: 8}},
  projects: {alpha: {remote: true, max_classification: 'L2', trusted_job_kinds: ['build', 'test', 'install', 'smoke']}, beta: {remote: true, trusted_job_kinds: ['test']}, gamma: {remote: false}},
  ...over}})
const status = o => JSON.stringify({LogicalProcessors: 48, CpuLoadPercent: 0, TotalMiB: 57000, AvailableMiB: 40000, DiskFreeGiB: 60, ...o})
const mkdb = () => { const db = new DatabaseSync(':memory:'); db.exec(M.MIGRATION_SQL); return db }
let T = 1000
const clock = () => T
async function probed(db, cfg, outs) {
  const p = M.createProbe({db, cfg, now: clock, runner: async ([, n]) => { const o = outs[n]; if (o instanceof Error) throw o; return o }})
  await p.refresh(); return p
}
const base = (o = {}) => ({project: 'alpha', job_key: 'job-1', job_kind: 'build', cpus: 4, mem_mb: 4096, classification: 'L1', now: T, ttl: 300, statfs, ...o})
const ready = async (cfg = mkcfg(), outs = {big: status(), small: status({LogicalProcessors: 8, AvailableMiB: 12000})}) => { T = 1000; const db = mkdb(); const p = await probed(db, cfg, outs); return {db, cfg, p} }

test('disabled by default; handlers refuse mutations', () => {
  const c = M.normalizeConfig(M.defaultConfig())
  assert.equal(c.enabled, false); assert.equal(c.dispatch, 'disabled')
  const db = mkdb(), h = M.createHandlers({db, cfg: M.defaultConfig(), now: clock})
  assert.equal(h.compute_status({}).enabled, false)
  assert.equal(h.compute_storage({}).enabled, false)
  for (const op of ['compute_lease', 'compute_release', 'compute_heartbeat', 'compute_snapshot', 'compute_cleanup', 'compute_usage'])
    assert.throws(() => h[op]({project: 'alpha'}, {job_key: 'x'}), {code: 'E_UNAVAILABLE'})
})

test('auto dispatch is refused unless verified === true', async () => {
  const {db} = await ready()
  const c1 = mkcfg({dispatch: 'auto'}), c2 = mkcfg({dispatch: 'auto', verified: true}), c3 = mkcfg({dispatch: 'auto', verified: 'yes'})
  assert.equal(M.normalizeConfig(c1).dispatch, 'disabled'); assert.equal(M.normalizeConfig(c1).auto_refused, true)
  assert.equal(M.normalizeConfig(c3).dispatch, 'disabled')
  assert.equal(M.normalizeConfig(c2).dispatch, 'auto')
  assert.throws(() => M.acquireLease(db, base({cfg: c1})), {code: 'E_UNAVAILABLE'})
  assert.equal(M.acquireLease(db, base({cfg: c2})).ok, true)
  assert.throws(() => M.acquireLease(db, base({cfg: mkcfg({dispatch: 'disabled'})})), {code: 'E_UNAVAILABLE'})
})

test('unknown telemetry gives zero admissible slots', async () => {
  const cfg = mkcfg()
  const {db} = await ready(cfg, {big: status({CpuLoadPercent: null}), small: new Error('down')})
  const [big, small] = M.listWorkers(db, cfg, T)
  assert.equal(big.state, 'unknown_capacity'); assert.equal(big.admissible_slots, 0)
  assert.equal(small.reachable, false); assert.equal(small.admissible_slots, 0)
  const m = await ready(cfg, {big: status({AvailableMiB: null}), small: status({DiskFreeGiB: null})})
  assert.deepEqual(M.listWorkers(m.db, cfg, T).map(w => w.admissible_slots), [0, 0])
  const r = M.acquireLease(db, base({cfg}))
  assert.equal(r.ok, false); assert.equal(r.reason, 'capacity_unknown'); assert.equal(r.fallback.mode, 'local')
  const ok = await ready(cfg); assert.ok(M.listWorkers(ok.db, cfg, T)[0].admissible_slots > 0)
  assert.equal(M.listWorkers(ok.db, cfg, T + 500)[0].admissible_slots, 0, 'stale telemetry is unknown')
  const never = M.listWorkers(mkdb(), cfg, T)[0]
  assert.equal(never.state, 'unknown'); assert.equal(never.cpu_visible, null); assert.equal(never.admissible_slots, 0)
})

test('worker record has the documented fields and keeps both CPU counts', async () => {
  const {db, cfg} = await ready()
  const w = M.listWorkers(db, cfg, T)[0]
  for (const k of ['name', 'reachable', 'cpu_logical', 'cpu_visible', 'mem_total', 'mem_available', 'disk_free', 'last_seen', 'state']) assert.ok(k in w, k)
  assert.equal(w.cpu_logical, 96); assert.equal(w.cpu_visible, 48)
})

test('duplicate job_key prevented, idempotent for same project, including concurrent connections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mrlan-')), f = join(dir, 'a.sqlite')
  try {
    const a = new DatabaseSync(f); a.exec('PRAGMA busy_timeout=5000'); a.exec(M.MIGRATION_SQL)
    const b = new DatabaseSync(f); b.exec('PRAGMA busy_timeout=5000')
    const cfg = mkcfg(); T = 1000
    await probed(a, cfg, {big: status(), small: status({LogicalProcessors: 8, AvailableMiB: 12000})})
    const rs = await Promise.all([Promise.resolve().then(() => M.acquireLease(a, base({cfg}))), Promise.resolve().then(() => M.acquireLease(b, base({cfg, project: 'beta', job_kind: 'test'})))])
    // Uniqueness is per (project, job_key): the other project's identical key is neither a collision nor an oracle for alpha's key.
    assert.equal(rs[0].ok, true)
    assert.notEqual(rs[1].reason, 'duplicate_job')
    assert.notEqual(rs[1].existing, true, 'never handed the other project\'s lease')
    const again = M.acquireLease(a, base({cfg}))
    assert.equal(again.ok, true); assert.equal(again.existing, true)
    assert.equal(a.prepare("SELECT COUNT(*) n FROM compute_leases WHERE state='active' AND project='alpha'").get().n, 1)
    a.close(); b.close()
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('capacity refusal, reserve max(2 GiB, 10% of RAM) and sustained cap', async () => {
  const {db, cfg} = await ready()
  const big = M.listWorkers(db, cfg, T)[0]
  assert.equal(big.max_sustained_cpus, 24, 'default cap is 50% of visible cpus')
  assert.equal(big.admissible.mem_mb, 40000 - 5700, '10% of the 57000 MiB total is kept free')
  assert.equal(M.acquireLease(db, base({cfg, cpus: 25, job_key: 'k1'})).reason, 'insufficient_capacity')
  assert.equal(M.acquireLease(db, base({cfg, mem_mb: 40000 - 5699, job_key: 'k2'})).reason, 'insufficient_capacity')
  assert.equal(M.acquireLease(db, base({cfg, mem_mb: 40000 - 5700, job_key: 'k3', cpus: 8})).ok, true)
  const capped = await ready(mkcfg({}, {max_sustained_cpus: 6}))
  assert.equal(M.listWorkers(capped.db, capped.cfg, T)[0].max_sustained_cpus, 6)
  assert.equal(M.acquireLease(capped.db, base({cfg: capped.cfg, cpus: 7})).reason, 'insufficient_capacity')
  const low = await ready(mkcfg({}, {reserve_mem_mb: 10}))
  assert.equal(M.listWorkers(low.db, low.cfg, T)[0].admissible.mem_mb, 40000 - 5700, 'reserve cannot be lowered')
})

test('no oversubscription: active leases are subtracted, one job per worker by default', async () => {
  const cfg = mkcfg({}, {max_jobs: 3})
  const {db} = await ready(cfg)
  assert.equal(M.acquireLease(db, base({cfg, cpus: 20, job_key: 'a'})).ok, true)
  assert.equal(M.acquireLease(db, base({cfg, cpus: 5, job_key: 'b'})).ok, false)
  assert.equal(M.acquireLease(db, base({cfg, cpus: 4, job_key: 'c'})).ok, true)
  const one = await ready()
  assert.equal(M.acquireLease(one.db, base({cfg: one.cfg, cpus: 1, job_key: 'a'})).worker, undefined)
  assert.equal(M.acquireLease(one.db, base({cfg: one.cfg, cpus: 1, job_key: 'b'})).ok, true, 'second worker takes it')
  assert.equal(M.acquireLease(one.db, base({cfg: one.cfg, cpus: 1, job_key: 'c'})).ok, false)
})

test('classification ceiling; L3/L4 never remote; per-project authorization; job kinds', async () => {
  const {db, cfg} = await ready()
  assert.equal(M.acquireLease(db, base({cfg, classification: 'L2', job_key: 'x1'})).lease.worker, 'big')
  assert.equal(M.acquireLease(db, base({cfg, classification: 'L2', job_key: 'x2', project: 'beta', job_kind: 'test'})).reason, 'above_project_ceiling')
  for (const c of ['L3', 'L4']) assert.equal(M.acquireLease(db, base({cfg, classification: c, job_key: 'n' + c})).reason, 'never_remote')
  assert.equal(M.acquireLease(db, base({cfg, project: 'gamma', job_key: 'g'})).reason, 'remote_not_authorized')
  assert.equal(M.acquireLease(db, base({cfg, project: 'zeta', job_key: 'z'})).reason, 'remote_not_authorized')
  assert.equal(M.acquireLease(db, base({cfg, project: 'beta', job_key: 'bk', job_kind: 'build'})).reason, 'job_kind_not_allowed')
  assert.equal(M.acquireLease(db, base({cfg, job_key: 'ik', job_kind: 'deploy'})).reason, 'job_kind_not_allowed')
  const strict = mkcfg({}, {allowed_classification: 'L0'})
  const s = await ready(strict, {big: status(), small: status({LogicalProcessors: 8, AvailableMiB: 12000})})
  assert.equal(M.acquireLease(s.db, base({cfg: strict, classification: 'L2', job_key: 'c2'})).reason, 'above_worker_ceiling')
  assert.equal(M.acquireLease(s.db, base({cfg: strict, classification: 'L1', job_key: 'c1'})).ok, true, 'small allows L1')
  assert.equal(M.normalizeConfig({mrlan: {workers: {x: {}}}}).workers.x.allowed_classification, 'L1')
  assert.equal(M.dispatchPlan({classification: 'L2', id: 1, worker: 'big', job_kind: 'build', job_key: 'k'}, mkcfg({dispatch: 'auto', verified: true})).automatic_eligible, false)
  assert.equal(M.dispatchPlan({classification: 'L1', id: 1, worker: 'big', job_kind: 'build', job_key: 'k'}, mkcfg({dispatch: 'auto', verified: true})).executes, false)
})

test('expiry frees capacity; a lost worker marks leases lost with a checkpoint fallback', async () => {
  const cfg = mkcfg(), outs = {big: status(), small: new Error('down')}
  const {db, p} = await ready(cfg, outs)
  const r = M.acquireLease(db, base({cfg, cpus: 20, ttl: 60, checkpoint: 'step-3'}))
  assert.equal(r.lease.worker, 'big')
  assert.deepEqual(M.expireLeases(db, T + 30, cfg), {expired: [], lost: []})
  assert.equal(M.heartbeatLease(db, {project: 'alpha', job_key: 'job-1', now: T + 30, ttl: 60, cfg, checkpoint: 'step-4'}).ok, true)
  const ex = M.expireLeases(db, T + 95, cfg)
  assert.equal(ex.expired.length, 1)
  assert.equal(M.heartbeatLease(db, {project: 'alpha', job_key: 'job-1', now: T + 96, cfg}).state, 'expired')
  // new lease, then the worker disappears
  const t2 = T + 100; T = t2
  await probed(db, cfg, outs)
  assert.equal(M.acquireLease(db, base({cfg, job_key: 'job-2', now: t2, checkpoint: 'ck-9', cpus: 2})).ok, true)
  outs.big = new Error('gone'); T = t2 + 31
  await p.refresh()
  const lost = M.expireLeases(db, T, cfg)
  assert.equal(lost.lost.length, 1); assert.deepEqual(lost.lost[0].fallback, {mode: 'local', from_checkpoint: 'ck-9'})
  const hb = M.heartbeatLease(db, {project: 'alpha', job_key: 'job-2', now: T, cfg})
  assert.equal(hb.ok, false); assert.equal(hb.state, 'lost'); assert.equal(hb.fallback.mode, 'local')
  assert.equal(M.acquireLease(db, base({cfg, job_key: 'job-3', now: T})).reason, 'capacity_unknown')
  assert.deepEqual(M.releaseLease(db, {project: 'alpha', job_key: 'job-2', now: T}), {ok: true, state: 'lost'})
  assert.equal(M.releaseLease(db, {project: 'beta', job_key: 'job-2', now: T}).state, 'none', 'only the owning project')
})

test('probe is cached 30 s and backs off exponentially, capped at 10 minutes, without retry loops', async () => {
  const db = mkdb(), cfg = mkcfg({workers: {big: {}}}); let calls = 0, fail = true; T = 1000
  const p = M.createProbe({db, cfg, now: clock, runner: async () => { calls++; if (fail) throw new Error('x'); return status() }})
  await p.refresh(); await p.refresh(); assert.equal(calls, 1)
  const delays = []
  for (let i = 0; i < 8; i++) {
    const before = T; T = p.backoff('big').next - 1; await p.refresh(); const c = calls
    await p.refresh(); assert.equal(calls, c, 'no call inside the window')
    T++; await p.refresh(); assert.equal(calls, c + 1)
    delays.push(p.backoff('big').next - T)
  }
  assert.deepEqual(delays.slice(0, 6), [60, 120, 240, 480, 600, 600]); assert.ok(delays.every(d => d <= 600))
  fail = false; T = p.backoff('big').next; await p.refresh()
  assert.equal(p.backoff('big').fails, 0); assert.equal(p.backoff('big').next, T + 30)
  const n = calls; await p.refresh(); assert.equal(calls, n, 'cached for 30 s')
  assert.equal(M.listWorkers(db, cfg, T)[0].state, 'ok')
})

test('no shell fields: schemas reject command/script; lease API rejects unknown fields', async () => {
  for (const [name, op] of Object.entries(M.OPS_FRAGMENT)) assert.equal(op.input.additionalProperties, false, name)
  const ok = {job_key: 'k', job_kind: 'build', cpus: 1, mem_mb: 1, classification: 'L1'}
  validate(M.OPS_FRAGMENT.compute_lease.input, ok)
  for (const f of ['command', 'script', 'shell', 'args']) assert.throws(() => validate(M.OPS_FRAGMENT.compute_lease.input, {...ok, [f]: 'x'}), {code: 'E_INVALID'})
  assert.throws(() => validate(M.OPS_FRAGMENT.compute_lease.input, {...ok, job_key: 'a b; rm -rf'}), {code: 'E_INVALID'})
  const {db, cfg} = await ready()
  assert.throws(() => M.acquireLease(db, base({cfg, command: 'dir'})), {code: 'E_INVALID'})
  assert.throws(() => M.acquireLease(db, base({cfg, job_key: 'a;b'})), {code: 'E_INVALID'})
  const keys = Object.fromEntries(Object.entries(M.OPS_FRAGMENT).map(([k, v]) => [k, v.auth]))
  assert.deepEqual([keys.compute_status, keys.compute_storage, keys.compute_lease, keys.compute_release, keys.compute_heartbeat], ['any', 'any', 'project', 'project', 'project'])
  assert.equal(Object.keys(M.OPS_FRAGMENT.compute_lease.input.properties).some(k => /pool/.test(k)), false)
})

test('placement is deterministic and picks the most headroom', async () => {
  const run = async () => { const {db, cfg} = await ready(mkcfg({}, {}), {big: status(), small: status({LogicalProcessors: 48, AvailableMiB: 40000})})
    return [M.acquireLease(db, base({cfg, job_key: 'a'})).lease.worker, M.acquireLease(db, base({cfg, job_key: 'b'})).lease.worker, M.acquireLease(db, base({cfg, job_key: 'c'})).ok] }
  const a = await run(), b = await run()
  assert.deepEqual(a, b); assert.deepEqual(a, ['big', 'small', false], 'tie broken by name')
  const {db, cfg} = await ready()
  assert.equal(M.acquireLease(db, base({cfg})).lease.worker, 'big', 'big has more headroom than small')
})

test('snapshots: ceiling, quotas, retention, cleanup after release; deletes nothing remote', async () => {
  const cfg = mkcfg({quota: {project_mb: 100, global_mb: 150}, snapshot_ttl_s: 1000})
  const {db} = await ready(cfg)
  const snap = (o = {}) => M.createSnapshot(db, {project: 'alpha', classification: 'L1', bytes: 60 * 1048576, worker: 'big', now: T, cfg, statfs, ...o})
  const s1 = snap(); assert.equal(s1.ok, true)
  assert.equal(snap().reason, 'project_quota')
  assert.equal(M.createSnapshot(db, {project: 'beta', classification: 'L1', bytes: 100 * 1048576, worker: 'big', now: T, cfg, statfs}).reason, 'global_quota')
  assert.equal(snap({classification: 'L2', worker: 'small'}).reason, 'above_worker_ceiling')
  assert.equal(snap({classification: 'L3'}).reason, 'never_remote')
  assert.equal(snap({project: 'gamma'}).reason, 'remote_not_authorized')
  assert.equal(snap({statfs: () => { throw new Error('x') }}).reason, 'local_disk_unknown')
  const r = M.acquireLease(db, base({cfg, snapshot_id: s1.snapshot.id}))
  assert.equal(r.ok, true)
  assert.equal(M.acquireLease(db, base({cfg, job_key: 'other', snapshot_id: s1.snapshot.id})).reason, 'snapshot_in_use')
  assert.equal(M.cleanupPlan(db, cfg, T + 5000).length, 0, 'active lease protects its snapshot')
  M.releaseLease(db, {project: 'alpha', job_key: 'job-1', now: T + 10})
  const plan = M.cleanupPlan(db, cfg, T + 10)
  assert.equal(plan.length, 1); assert.equal(plan[0].kind, 'snapshot')
  const out = M.cleanupSnapshots(db, cfg, T + 10, 'alpha', true)
  assert.equal(out.remote_deleted, false); assert.equal(M.cleanupPlan(db, cfg, T + 10).length, 0)
  assert.equal(snap().ok, true, 'quota freed after cleanup')
  const aged = M.createSnapshot(db, {project: 'beta', classification: 'L0', bytes: 1048576, worker: 'big', now: T, cfg, statfs})
  assert.equal(aged.ok, true)
  assert.equal(M.cleanupPlan(db, cfg, T + 999, 'beta').length, 0); assert.equal(M.cleanupPlan(db, cfg, T + 1000, 'beta').length, 1)
})

test('usage accounting is compute-only, per project and per worker', async () => {
  const {db, cfg} = await ready()
  M.acquireLease(db, base({cfg, cpus: 6}))
  M.releaseLease(db, {project: 'alpha', job_key: 'job-1', now: T + 600})
  const u = M.usageReport(db, T + 600)
  assert.equal(u.pool, 'compute'); assert.equal(u.projects[0].cpu_minutes, 60); assert.equal(u.workers[0].worker, 'big')
  assert.equal(JSON.stringify(u).includes('token'), false)
  const h = M.createHandlers({db, cfg, now: () => T + 600})
  assert.equal(h.compute_usage({project: 'beta'}).projects.length, 0)
})

test('handlers: lease/heartbeat/release round trip with local fallback on refusal', async () => {
  const {db, cfg} = await ready()
  const h = M.createHandlers({db, cfg, now: clock, statfs})
  const ctx = {project: 'alpha'}
  const g = h.compute_lease(ctx, {job_key: 'h1', job_kind: 'build', cpus: 2, mem_mb: 1024, classification: 'L1'})
  assert.equal(g.granted, true); assert.equal(g.plan.executes, false)
  assert.equal(h.compute_status(ctx).leases.length, 1)
  assert.equal(h.compute_heartbeat(ctx, {job_key: 'h1'}).ok, true)
  const probe = h.compute_lease({project: 'beta'}, {job_key: 'h1', job_kind: 'test', cpus: 1, mem_mb: 1, classification: 'L1'})
  assert.notEqual(probe.reason, 'duplicate_job', 'another project\'s job key is not an existence oracle')
  assert.equal(probe.lease.id !== g.lease.id, true, 'beta gets its own lease, never alpha\'s')
  const no = h.compute_lease(ctx, {job_key: 'h2', job_kind: 'build', cpus: 1, mem_mb: 1, classification: 'L4'})
  assert.equal(no.granted, false); assert.equal(no.fallback.mode, 'local')
  assert.equal(h.compute_release(ctx, {job_key: 'h1'}).state, 'released')
  assert.equal(h.compute_status(ctx).pool, 'compute')
})

test('parseStatus accepts JSON and util.inspect output from fleet.mjs', () => {
  const insp = "precision {\n  Hostname: 'HOST',\n  AvailableMiB: 40000,\n  TotalMiB: 57000,\n  LogicalProcessors: 48,\n  CpuLoadPercent: null,\n  DiskFreeGiB: 61.5,\n  Node: undefined\n}"
  const p = M.parseStatus(insp)
  assert.deepEqual([p.cpu_visible, p.cpu_load, p.mem_available, p.mem_total, p.disk_free], [48, null, 40000, 57000, 62976])
  assert.equal(M.parseStatus('x ' + status()).cpu_visible, 48)
  assert.throws(() => M.parseStatus('Unknown worker'))
  const v = M.parseStatus(status({Volumes: [{Id: 'N', FreeGiB: 100}]}))
  assert.equal(v.volumes.N, 102400)
})

test('local disk uses statfs bavail*bsize; unknown is null', () => {
  assert.equal(M.localDisk('x', () => ({bavail: 2048, bsize: 1048576})), 2048)
  assert.equal(M.localDisk('x', () => { throw new Error('no') }), null)
  assert.equal(M.localDisk('x', () => ({bavail: NaN, bsize: 4096})), null)
})

// ---- storage ----
const vcfg = (w = {}, over = {}) => mkcfg(over, {volumes: vols(), max_jobs: 6, ...w})
const vst = (o = {}) => status({Volumes: [{Id: 'N', FreeGiB: 200}, {Id: 'H', FreeGiB: 40}], ...o})
const vready = (cfg = vcfg(), st = vst()) => ready(cfg, {big: st, small: new Error('down')})
const lease = (db, cfg, key, io, o = {}) => M.acquireLease(db, base({cfg, job_key: key, cpus: 1, io_class: io, ...o}))

test('routing table: random-access classes to NVMe, sequential/inactive to HDD, never C:', async () => {
  const nvme = ['compile', 'extract', 'dependency_install', 'temporary', 'live_index'], hdd = ['archive', 'compressed_history', 'completed_job', 'historical_index']
  for (const k of nvme) assert.equal(M.ROUTES[k].media, 'nvme', k)
  for (const k of hdd) assert.equal(M.ROUTES[k].media, 'hdd', k)
  const cfg = vcfg({max_jobs: 20}), {db} = await vready(cfg)
  const ids = []
  let n = 0
  for (const k of nvme) { const r = lease(db, cfg, 'n' + n++, k, {job_kind: 'test'}); assert.equal(r.lease.volume, 'N', k) }
  const h = lease(db, cfg, 'h1', 'archive', {job_kind: 'test'}); assert.equal(h.lease.volume, 'H')
  const ro = M.createHandlers({db, cfg, now: clock, statfs}).compute_storage({})
  assert.deepEqual(Object.keys(ro.routing).sort(), Object.keys(M.ROUTES).sort())
  assert.ok(db.prepare('SELECT volume FROM compute_leases').all().every(r => r.volume && !/^c$/i.test(r.volume)), 'no lease touches C:')
  const cOnly = M.normalizeConfig(mkcfg({}, {volumes: [{id: 'C', root: 'C:\\x', media: 'nvme', dirs: ['builds']}]}))
  assert.equal(cOnly.workers.big.volumes.length, 0, 'C: is never a configured job volume')
  assert.ok(!ids.length)
})

test('routing falls back to the other media only when none of the preferred kind is configured', async () => {
  const cfg = vcfg({volumes: [vols()[0]]}), {db} = await vready(cfg)
  assert.equal(lease(db, cfg, 'a', 'archive', {job_kind: 'test'}).ok, false, 'nvme lacks the archives dir; refused, never C:')
  const cfg2 = vcfg({volumes: [{...vols()[0], dirs: ['archives', 'builds']}]}), r = await vready(cfg2)
  assert.equal(lease(r.db, cfg2, 'a', 'archive', {job_kind: 'test'}).lease.volume, 'N')
})

test('volume floors: admissible = free - min_free; placements that breach a floor are refused', async () => {
  const cfg = vcfg({max_jobs: 6}), {db} = await vready(cfg, vst({Volumes: [{Id: 'N', FreeGiB: 25.5}, {Id: 'H', FreeGiB: 10.25}]}))
  const v = M.listWorkers(db, cfg, T)[0].volumes
  assert.deepEqual(v.map(x => [x.id, x.admissible_mb]), [['H', 256], ['N', 512]])
  assert.equal(lease(db, cfg, 'a', 'compile', {disk_mb: 513}).reason, 'volume_floor')
  assert.equal(lease(db, cfg, 'b', 'compile', {disk_mb: 400}).ok, true)
  assert.equal(lease(db, cfg, 'c', 'compile', {disk_mb: 200}).reason, 'volume_floor', 'earlier lease disk is subtracted')
  assert.equal(lease(db, cfg, 'd', 'archive', {disk_mb: 257}).reason, 'volume_floor')
  const below = await vready(cfg, vst({Volumes: [{Id: 'N', FreeGiB: 20}, {Id: 'H', FreeGiB: 40}]}))
  assert.equal(M.listWorkers(below.db, cfg, T)[0].volumes.find(x => x.id === 'N').admissible_mb, 0)
  assert.equal(lease(below.db, cfg, 'e', 'compile').reason, 'volume_floor', 'even a zero-size placement is refused under the floor')
  assert.equal(M.createSnapshot(db, {project: 'alpha', classification: 'L1', bytes: 600 * 1048576, worker: 'big', now: T, cfg, statfs}).reason, 'volume_floor')
})

test('unknown volume telemetry means zero admissible space', async () => {
  const cfg = vcfg(), {db} = await vready(cfg, status())
  const v = M.listWorkers(db, cfg, T)[0].volumes
  assert.ok(v.every(x => x.free_mb === null && x.admissible_mb === 0))
  assert.equal(lease(db, cfg, 'a', 'compile').reason, 'volume_unknown')
  const part = await vready(cfg, vst({Volumes: [{Id: 'N', FreeGiB: 200}]}))
  assert.equal(lease(part.db, cfg, 'a', 'archive').reason, 'volume_unknown')
  assert.equal(lease(part.db, cfg, 'b', 'compile').ok, true)
  const local = vcfg({volumes: [{...vols()[0], local: true}]}), l = await vready(local, status())
  assert.ok(M.listWorkers(l.db, local, T, statfs)[0].volumes[0].free_mb > 0, 'local volumes are measured with statfs')
  const lu = M.listWorkers(l.db, local, T, () => { throw new Error('x') })[0].volumes[0]
  assert.equal(lu.free_mb, null); assert.equal(lu.admissible_mb, 0)
})

test('HDD concurrency is limited by max_parallel_io', async () => {
  const cfg = vcfg(), {db} = await vready(cfg)
  assert.equal(lease(db, cfg, 'a', 'archive', {job_kind: 'test'}).ok, true)
  assert.equal(lease(db, cfg, 'b', 'completed_job', {job_kind: 'test'}).reason, 'hdd_io_limit')
  assert.equal(lease(db, cfg, 'c', 'compile', {job_kind: 'test'}).ok, true, 'NVMe is unaffected')
  const st = M.createHandlers({db, cfg, now: clock, statfs}).compute_storage({})
  assert.equal(st.workers[0].hdd_active_io, 1)
  assert.equal(st.workers[0].volumes.find(v => v.id === 'H').max_parallel_io, 1)
  M.releaseLease(db, {project: 'alpha', job_key: 'a', now: T})
  assert.equal(lease(db, cfg, 'b', 'completed_job', {job_kind: 'test'}).ok, true)
  const two = vcfg({volumes: [vols()[0], {...vols()[1], max_parallel_io: 2}]}), t = await vready(two)
  assert.equal(lease(t.db, two, 'a', 'archive', {job_kind: 'test'}).ok && lease(t.db, two, 'b', 'archive', {job_kind: 'test'}).ok, true)
  assert.equal(lease(t.db, two, 'c', 'archive', {job_kind: 'test'}).reason, 'hdd_io_limit')
})

test('per-volume classification ceiling', async () => {
  const cfg = vcfg({volumes: [{...vols()[0], max_classification: 'L0'}, vols()[1]]}), {db} = await vready(cfg)
  assert.equal(lease(db, cfg, 'a', 'compile', {classification: 'L1'}).reason, 'above_volume_ceiling')
  assert.equal(lease(db, cfg, 'b', 'compile', {classification: 'L0'}).ok, true)
  assert.equal(M.createSnapshot(db, {project: 'alpha', classification: 'L1', bytes: 1048576, worker: 'big', now: T, cfg, statfs}).reason, 'above_volume_ceiling')
})

test('cleanup plan lists only owned, in-tree, past-retention artifacts; ack prevents re-planning', async () => {
  const cfg = vcfg({max_jobs: 10}, {job_retention_s: 100, snapshot_ttl_s: 50}), {db} = await vready(cfg)
  const s = M.createSnapshot(db, {project: 'alpha', classification: 'L1', bytes: 1048576, worker: 'big', now: T, cfg, statfs})
  assert.equal(s.snapshot.volume, 'N')
  lease(db, cfg, 'own', 'compile', {job_kind: 'test'}); lease(db, cfg, 'arch', 'archive', {job_kind: 'test'}); lease(db, cfg, 'live', 'temporary', {job_kind: 'test'})
  M.releaseLease(db, {project: 'alpha', job_key: 'own', now: T}); M.releaseLease(db, {project: 'alpha', job_key: 'arch', now: T})
  // records that must never be listed: unknown volume, no volume (legacy), dir not configured, still active
  const ins = (key, volume, io) => db.prepare("INSERT INTO compute_leases(project,job_key,worker,cpus,mem_mb,state,created,ended,classification,io_class,volume) VALUES('alpha',?,'big',1,1,'released',?,?,'L1',?,?)").run(key, T, T, io, volume)
  ins('ghost', 'Z', 'compile'); ins('legacy', null, 'compile'); ins('nodir', 'N', 'archive')
  assert.equal(M.cleanupPlan(db, cfg, T + 99).filter(p => p.kind === 'lease').length, 0, 'inside retention')
  const plan = M.cleanupPlan(db, cfg, T + 100)
  const paths = plan.map(p => p.path).sort()
  assert.deepEqual(paths, ['archives/lease-2', 'builds/lease-1', 'snapshots/snap-1'])
  assert.deepEqual(plan.map(p => p.volume).sort(), ['H', 'N', 'N'], 'volume id returned, relative path only')
  assert.ok(plan.every(p => !/^[A-Za-z]:|^[\\/]/.test(p.path) && !p.path.includes('..')), 'no absolute host paths')
  assert.equal(M.cleanupPlan(db, cfg, T + 100, 'beta').length, 0, 'scoped to the project')
  const h = M.createHandlers({db, cfg, now: () => T + 100, statfs})
  assert.equal(h.compute_cleanup({project: 'alpha'}, {}).plan.length, 3)
  assert.equal(h.compute_cleanup({project: 'alpha'}, {}).plan.length, 3, 'dry run changes nothing')
  assert.equal(h.compute_cleanup({project: 'alpha'}, {ack: true}).remote_deleted, false)
  assert.equal(h.compute_cleanup({project: 'alpha'}, {}).plan.length, 0)
  assert.equal(db.prepare("SELECT state FROM compute_leases WHERE job_key='live'").get().state, 'active', 'active work is never planned')
})

test('compute_storage reports per-volume telemetry, floors and admissible space (no roots)', async () => {
  const cfg = vcfg(), {db} = await vready(cfg)
  const r = M.createHandlers({db, cfg, now: clock, statfs}).compute_storage({})
  const n = r.workers.find(w => w.name === 'big').volumes.find(v => v.id === 'N')
  assert.deepEqual([n.free_mb, n.min_free_mb, n.admissible_mb], [204800, 25600, 179200])
  assert.equal(JSON.stringify(r).includes('X:'), false); assert.deepEqual(r.never_used, ['C'])
  assert.equal(M.OPS_FRAGMENT.compute_storage.mutation, undefined)
})

test('held snapshots on a volume reduce its admissible space', async () => {
  const cfg = vcfg(), {db} = await vready(cfg, vst({Volumes: [{Id: 'N', FreeGiB: 25.5}, {Id: 'H', FreeGiB: 10.25}]}))
  const nAdm = () => M.listWorkers(db, cfg, T)[0].volumes.find(x => x.id === 'N').admissible_mb
  assert.equal(nAdm(), 512)
  assert.equal(M.createSnapshot(db, {project: 'alpha', classification: 'L1', bytes: 300 * 1048576, worker: 'big', now: T, cfg, statfs}).ok, true)
  assert.equal(nAdm(), 212)
  assert.equal(lease(db, cfg, 'a', 'compile', {disk_mb: 300}).reason, 'volume_floor')
})

test('acquireLease rejects an expired snapshot', async () => {
  const cfg = mkcfg({snapshot_ttl_s: 100}), {db} = await ready(cfg)
  const s = M.createSnapshot(db, {project: 'alpha', classification: 'L1', bytes: 1048576, worker: 'big', now: T, cfg, statfs})
  assert.equal(M.acquireLease(db, base({cfg, snapshot_id: s.snapshot.id, now: T + 100})).reason, 'snapshot_expired')
  assert.equal(M.acquireLease(db, base({cfg, snapshot_id: s.snapshot.id, now: T + 99})).ok, true)
})

test('capacity is conservative: leased resources are subtracted from probed availability (may double count)', () => {
  const c = M.normalizeConfig(mkcfg({}, {max_jobs: 5})), w = {name: 'big', reachable: true, last_seen: T, cpu_visible: 48, mem_available: 40000, mem_total: 57000, cpu_load: 0, disk_free: 60000}
  const free = M.capacity(w, c, {n: 0, cpus: 0, mem: 0}, T), held = M.capacity(w, c, {n: 1, cpus: 4, mem: 4096}, T)
  assert.equal(held.cpus, free.cpus - 4); assert.equal(held.mem_mb, free.mem_mb - 4096)
})

test('capacity: unknown or inconsistent total memory is unknown capacity, never a 2 GiB-only reserve', () => {
  const c = M.normalizeConfig(mkcfg({}, {max_jobs: 5})), none = {n: 0, cpus: 0, mem: 0}
  const w = {name: 'big', reachable: true, last_seen: T, cpu_visible: 48, mem_available: 40000, mem_total: 57000, cpu_load: 0, disk_free: 60000}
  assert.equal(M.capacity(w, c, none, T).mem_mb, 40000 - 5700)               // 10% of 57000 reserved
  assert.equal(M.capacity({...w, mem_total: null}, c, none, T).slots, 0)
  assert.equal(M.capacity({...w, mem_total: 30000}, c, none, T).slots, 0)    // available > total: not a real measurement
  assert.equal(M.capacity({...w, last_seen: T + 50}, c, none, T).slots, 0)   // last_seen in the future (clock stepped back): stale
})

test('capacity: a probe without TotalMiB is unknown_capacity', async () => {
  const db = mkdb(), cfg = mkcfg()
  await probed(db, cfg, {big: JSON.stringify({LogicalProcessors: 48, CpuLoadPercent: 0, AvailableMiB: 40000, DiskFreeGiB: 60}), small: status()})
  assert.equal(M.workerView(db, cfg, 'big', T).state, 'unknown_capacity')
  assert.equal(M.workerView(db, cfg, 'big', T).admissible_slots, 0)
})

test('volume free-space floors can be raised by config, never lowered', () => {
  const c = M.normalizeConfig(mkcfg({}, {volumes: [
    {id: 'N', root: 'X:\\work', media: 'nvme', min_free_gib: 0, dirs: ['jobs']}, {id: 'H', root: 'Y:\\work', media: 'hdd', min_free_gib: 2, dirs: ['archives']},
    {id: 'M', root: 'Z:\\work', media: 'nvme', min_free_gib: 40, dirs: ['jobs']}]}))
  const v = Object.fromEntries(c.workers.big.volumes.map(x => [x.id, x.min_free_gib]))
  assert.deepEqual(v, {N: 25, H: 10, M: 40})
})

// ---- owner schedule: Precision 08:00-22:00 America/Detroit, Bessie 24/7 ----
const at = s => zonedToDate(s, 'America/Detroit').getTime() / 1000
const fcfg = (workers = {bessie: {allowed_classification: 'L1', cpu_logical: 8}, precision: {allowed_classification: 'L1', cpu_logical: 48}}, extra = {}) => mkcfg({workers, ...extra})
const fstat = {bessie: () => status({LogicalProcessors: 8, AvailableMiB: 12000}), precision: () => status()}
async function fleet(time, cfg = fcfg(), outs = {bessie: fstat.bessie(), precision: fstat.precision()}, db = mkdb()) {
  T = at(time)
  const calls = []
  const p = M.createProbe({db, cfg, now: clock, runner: async ([, n]) => { calls.push(n); const o = outs[n]; if (o instanceof Error) throw o; return o }})
  await p.refresh(); return {db, cfg, p, calls}
}

test('availability: precision 08:00-22:00, bessie and unlisted workers always', () => {
  const av = (w, t) => M.availability(w, at(t))
  assert.deepEqual([av('precision', '2026-12-23T07:59'), av('precision', '2026-12-23T08:00')].map(a => [a.available, a.reason]), [[false, 'scheduled_downtime'], [true, 'scheduled_window']])
  const a = av('precision', '2026-12-23T21:30')
  assert.equal(a.window_end, at('2026-12-23T22:00')); assert.equal(a.minutes_left, 30)
  assert.equal(av('precision', '2026-12-23T22:00').available, false)
  assert.equal(av('precision', '2026-12-23T22:00').next_window_start, at('2026-12-24T08:00'))
  for (const t of ['2026-12-23T03:00', '2026-12-23T23:59']) { assert.equal(av('bessie', t).reason, 'always'); assert.equal(av('g16', t).available, true) }
  assert.equal(av('bessie', '2026-12-23T03:00').window_end, null)
})

test('schedule is configurable; invalid entries fall back to the owner defaults', () => {
  const cfg = mkcfg({schedule: {nightly: {windows: [{start: '22:00', end: '06:00'}], tz: 'America/Detroit'}, bessie: {windows: [{start: '09:00', end: '17:00'}]}, precision: {windows: [{start: 'x', end: 'y'}]}}})
  assert.equal(M.availability('nightly', at('2026-12-23T23:00'), cfg).available, true)       // overnight window
  assert.equal(M.availability('nightly', at('2026-12-24T05:59'), cfg).window_end, at('2026-12-24T06:00'))
  assert.equal(M.availability('nightly', at('2026-12-23T12:00'), cfg).available, false)
  assert.equal(M.availability('bessie', at('2026-12-23T18:00'), cfg).available, false)      // owner override of the default
  assert.equal(M.availability('precision', at('2026-12-23T12:00'), cfg).available, true)    // invalid entry ignored -> default
  assert.equal(M.availability('precision', at('2026-12-23T23:00'), cfg).available, false)
  assert.equal(M.availability('bessie', at('2026-12-23T18:00'), mkcfg({schedule: {bessie: {always: true}}})).available, true)
})

test('availability follows DST: spring-forward and fall-back days', () => {
  const sp = t => M.availability('precision', at(t))   // 2026-03-08 spring forward, 2026-11-01 fall back
  assert.equal(sp('2026-03-08T07:59').available, false)
  assert.equal(sp('2026-03-08T08:00').available, true)
  assert.equal(sp('2026-03-08T21:00').minutes_left, 60)
  assert.equal(sp('2026-03-08T08:00').window_end, Date.UTC(2026, 2, 9, 2, 0) / 1000)       // 22:00 EDT = 02:00Z
  assert.equal(sp('2026-03-08T08:00').minutes_left, 14 * 60)                                  // EDT already in force by 08:00
  assert.equal(sp('2026-11-01T08:00').window_end, Date.UTC(2026, 10, 2, 3, 0) / 1000)       // 22:00 EST = 03:00Z
  assert.equal(sp('2026-11-01T08:00').minutes_left, 14 * 60)
  assert.equal(sp('2026-11-01T22:00').available, false)
  assert.equal(sp('2026-11-02T08:00').available, true)
  // a window spanning the transition keeps its real length: 22:00 EST Sat -> 06:00 EDT Sun is 7 h, 22:00 EDT -> 06:00 EST is 9 h
  const night = mkcfg({schedule: {nightly: {windows: [{start: '22:00', end: '06:00'}]}}})
  assert.equal(M.availability('nightly', at('2026-03-07T22:00'), night).minutes_left, 7 * 60)
  assert.equal(M.availability('nightly', at('2026-10-31T22:00'), night).minutes_left, 9 * 60)
  assert.equal(M.availability('nightly', at('2026-03-08T05:59'), night).minutes_left, 1)
  // an instant just after the fall-back hour (01:30 EST, UTC 06:30) is still downtime
  assert.equal(M.availability('precision', Date.UTC(2026, 10, 1, 6, 30) / 1000).available, false)
})

test('dispatch refuses downtime and honours the 5-minute stop margin (21:55)', async () => {
  const only = fcfg({precision: {allowed_classification: 'L1', cpu_logical: 48}})
  const go = async (t, cfg = only, ledger) => { const f = await fleet(t, cfg); if (ledger) { f.db.exec(M.MIGRATION_SQL_V5); ledger(f.db) } return M.acquireLease(f.db, base({cfg, now: T})) }
  assert.equal((await go('2026-12-23T12:00')).ok, true)
  const down = await go('2026-12-23T22:10'); assert.equal(down.ok, false)
  assert.equal(down.reason, 'scheduled_downtime'); assert.equal(down.fallback.mode, 'local')
  const early = await go('2026-12-23T07:00'); assert.equal(early.reason, 'scheduled_downtime')
  assert.equal((await go('2026-12-23T21:45')).ok, true)                         // 21:45 + 10 min default = 21:55, exactly the margin
  assert.equal((await go('2026-12-23T21:46')).reason, 'window_closing')
  assert.equal((await go('2026-12-23T21:55')).reason, 'window_closing')
  assert.equal((await go('2026-12-23T21:59')).reason, 'window_closing')
  // ledger median (20 min) widens the estimate
  const led = db => { for (const e of [1200, 1200, 600]) M.recordJob(db, {worker: 'precision', job_kind: 'build', exec_s: e, finished: 1}) }
  assert.equal((await go('2026-12-23T21:35', only, led)).ok, true)
  assert.equal((await go('2026-12-23T21:36', only, led)).reason, 'window_closing')
  // another job kind keeps the default
  const t2 = await fleet('2026-12-23T21:36', only); t2.db.exec(M.MIGRATION_SQL_V5); led(t2.db)
  assert.equal(M.acquireLease(t2.db, base({cfg: only, now: T, job_kind: 'test'})).ok, true)
})

test('dispatch falls through to an available worker when the other is closed or closing', async () => {
  const cfg = fcfg()
  const noon = await fleet('2026-12-23T12:00'); assert.equal(M.acquireLease(noon.db, base({cfg, now: T})).lease.worker, 'precision')   // most headroom
  const late = await fleet('2026-12-23T21:50'); assert.equal(M.acquireLease(late.db, base({cfg, now: T})).lease.worker, 'bessie')
  const night = await fleet('2026-12-24T02:00'); assert.equal(M.acquireLease(night.db, base({cfg, now: T})).lease.worker, 'bessie')
  const plan = M.dispatchPlan(M.acquireLease(night.db, base({cfg, now: T})).lease, cfg, T, night.db)   // idempotent re-acquire of the same job
  assert.equal(plan.schedule_blocked, false); assert.equal(plan.availability.reason, 'always')
  const lease = {id: 1, worker: 'precision', job_kind: 'build', job_key: 'k', classification: 'L1'}
  assert.equal(M.dispatchPlan(lease, cfg, at('2026-12-23T23:00'), night.db).schedule_reason, 'scheduled_downtime')
  assert.equal(M.dispatchPlan(lease, cfg, at('2026-12-23T21:50'), night.db).schedule_reason, 'window_closing')
  assert.equal(M.dispatchPlan(lease, cfg).schedule_blocked, undefined)   // old callers unchanged
})

test('scheduled downtime is offline_expected: no probe, no backoff, no alert', async () => {
  const cfg = fcfg()
  const f = await fleet('2026-12-24T01:00', cfg, {bessie: fstat.bessie(), precision: new Error('ssh down')})
  assert.deepEqual(f.calls, ['bessie'])                                                      // precision is never contacted (never woken)
  const [b, p] = M.listWorkers(f.db, cfg, T)
  assert.equal(p.state, 'offline_expected'); assert.equal(p.offline_expected, true); assert.equal(p.admissible_slots, 0)
  assert.equal(b.state, 'ok'); assert.equal(f.p.backoff('precision').fails, 0)
  assert.deepEqual(M.workerAlerts(f.db, cfg, T), [])
  // stale data from before the window closed also stays quiet
  const g = await fleet('2026-12-23T21:59'); T = at('2026-12-23T22:30')
  assert.deepEqual(M.workerAlerts(g.db, cfg, T).map(a => a.worker), ['bessie', 'precision'].filter(w => w === 'bessie'))
  // in-window failure is a real error and does alert
  const h = await fleet('2026-12-23T12:00', cfg, {bessie: fstat.bessie(), precision: new Error('ssh down')})
  assert.equal(M.listWorkers(h.db, cfg, T)[1].state, 'unreachable')
  assert.deepEqual(M.workerAlerts(h.db, cfg, T), [{worker: 'precision', state: 'unreachable'}])
})

test('disk 0 with null CpuLoadPercent is an unknown probe defect, not full and not free', async () => {
  const d = M.parseStatus(status({DiskFreeGiB: 0, CpuLoadPercent: null}))
  assert.equal(d.disk_free, null); assert.equal(d.disk_unknown, true)
  const full = M.parseStatus(status({DiskFreeGiB: 0, CpuLoadPercent: 5}))
  assert.equal(full.disk_free, 0); assert.equal(full.disk_unknown, false)
  const cfg = fcfg({precision: {allowed_classification: 'L1', cpu_logical: 48}})
  const f = await fleet('2026-12-23T12:00', cfg, {precision: status({DiskFreeGiB: 0, CpuLoadPercent: null})})
  const [w] = M.listWorkers(f.db, cfg, T)
  assert.equal(w.disk_unknown, true); assert.equal(w.admissible_slots, 0)
  const r = M.acquireLease(f.db, base({cfg, now: T}))
  assert.equal(r.ok, false); assert.equal(r.reason, 'telemetry_unknown'); assert.equal(r.fallback.mode, 'local')
  const g = await fleet('2026-12-23T12:00', cfg, {precision: status({DiskFreeGiB: 0, CpuLoadPercent: 5})})   // genuinely full: not 'unknown'
  assert.equal(M.listWorkers(g.db, cfg, T)[0].disk_unknown, false)
  assert.notEqual(M.acquireLease(g.db, base({cfg, now: T})).reason, 'telemetry_unknown')
  // a healthy worker still takes the job when the other one has a defective probe
  const h = await fleet('2026-12-23T12:00', fcfg(), {bessie: fstat.bessie(), precision: status({DiskFreeGiB: 0, CpuLoadPercent: null})})
  assert.equal(M.acquireLease(h.db, base({cfg: fcfg(), now: T})).lease.worker, 'bessie')
})

test('memory reserve stays at the stricter 2 GiB (owner minimum 1 GB is looser)', async () => {
  const c = M.normalizeConfig(fcfg({precision: {reserve_mem_mb: 1024, cpu_logical: 48}}))
  assert.equal(c.workers.precision.reserve_mem_mb, 2048)
  const cfg = fcfg({bessie: {allowed_classification: 'L1', cpu_logical: 8}})
  const f = await fleet('2026-12-23T12:00', cfg, {bessie: status({LogicalProcessors: 8, TotalMiB: 16384, AvailableMiB: 2048 + 4000})})   // 1 GB-style headroom would admit 6 GiB; 2 GiB reserve leaves 4000
  assert.equal(M.acquireLease(f.db, base({cfg, now: T, mem_mb: 4096})).reason, 'insufficient_capacity')
  assert.equal(M.acquireLease(f.db, base({cfg, now: T, mem_mb: 3500, job_kind: 'smoke'})).ok, true)
})

test('evidence ledger: V5 is additive, feature-detected, opaque labels, stats', () => {
  const db = mkdb()
  assert.equal(M.hasLedger(db), false)
  assert.deepEqual(M.recordJob(db, {worker: 'precision', job_kind: 'build'}), {ok: false, reason: 'ledger_unavailable'})
  assert.equal(M.jobStats(db).ok, false)
  assert.equal(M.estimateMinutes(db, 'build'), 10)
  db.exec(M.MIGRATION_SQL_V5); assert.equal(M.hasLedger(db), true)
  assert.deepEqual(M.jobStats(db), {ok: true, count: 0, failures: 0, failure_rate: 0, median_exec_s: null, tests_pass: 0, tests_fail: 0, peak_mem_mb: null, baseline_jobs: 0, time_saved_s: null})
  const rec = o => M.recordJob(db, {worker: 'precision', job_kind: 'test', snapshot_id: 'abcdef0123456789xyz', repo_label: 'repo_a', queued: 100, started: 110, finished: 200, transfer_s: 5, exec_s: 60, exit_status: 0, ...o})
  assert.equal(rec({}).ok, true)
  rec({exec_s: 100, finished: 300, exit_status: 1, tests_pass: 8, tests_fail: 2, peak_mem_mb: 900, local_baseline_s: 400})
  rec({exec_s: 20, finished: 400, local_baseline_s: 100, tests_pass: 5, peak_mem_mb: 1200})
  assert.equal(db.prepare('SELECT snapshot_prefix s FROM compute_jobs WHERE id=1').get().s, 'abcdef012345')   // prefix only
  const s = M.jobStats(db)
  assert.equal(s.count, 3); assert.equal(s.failures, 1); assert.ok(Math.abs(s.failure_rate - 1 / 3) < 1e-9); assert.equal(s.median_exec_s, 60)
  assert.deepEqual([s.tests_pass, s.tests_fail, s.peak_mem_mb, s.baseline_jobs], [13, 2, 1200, 2])
  assert.equal(s.time_saved_s, (400 - 105) + (100 - 25))
  assert.equal(M.jobStats(db, {since: 250}).count, 2)
  assert.equal(M.jobStats(db, {worker: 'bessie'}).count, 0)
  assert.equal(M.estimateMinutes(db, 'test'), 10, 'short successful runs floor at the 10 minute default'); assert.equal(M.estimateMinutes(db, 'build'), 10)
  assert.throws(() => rec({repo_label: '/home/user/secret repo'}), {code: 'E_INVALID'})
  assert.throws(() => M.recordJob(db, {worker: 'Bad Name', job_kind: 'test'}), {code: 'E_INVALID'})
})

test('drainPlan: pure plan for closing/closed windows', async () => {
  const cfg = fcfg()
  const f = await fleet('2026-12-23T21:00')
  const lease = M.acquireLease(f.db, base({cfg, now: T, job_key: 'long'})).lease
  assert.equal(lease.worker, 'precision')
  f.db.exec(M.MIGRATION_SQL_V5); M.recordJob(f.db, {worker: 'precision', job_kind: 'build', exec_s: 3600, finished: 1})
  const snap = f.db.prepare("INSERT INTO compute_snapshots(project,classification,bytes,worker,state,created,expires) VALUES('alpha','L1',1000,'precision','held',?,?)").run(T, T + 999)
  const before = JSON.stringify(f.db.prepare('SELECT * FROM compute_leases').all())
  await fleet('2026-12-23T21:40', cfg, undefined, f.db)
  const d = M.drainPlan(f.db, cfg, 'precision', T)
  assert.equal(d.draining, true); assert.equal(d.stop_dispatch_at, at('2026-12-23T21:55')); assert.equal(d.availability.minutes_left, 20)
  assert.deepEqual(d.actions.map(a => [a.job_key, a.action, a.target]), [['long', 'checkpoint_and_redistribute', 'bessie']])
  assert.deepEqual(d.snapshots.map(s => [s.id, s.action]), [[Number(snap.lastInsertRowid), 'retrieve_artifacts']])
  assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM compute_leases').all()), before)   // planning mutates nothing
  // short job fits the remaining window
  f.db.exec('DELETE FROM compute_jobs'); M.recordJob(f.db, {worker: 'precision', job_kind: 'build', exec_s: 1500, finished: 1})
  assert.equal(M.drainPlan(f.db, cfg, 'precision', T).actions[0].action, 'let_finish')
  // no other worker admissible -> run local
  const only = fcfg({precision: {allowed_classification: 'L1', cpu_logical: 48}})
  f.db.exec('DELETE FROM compute_jobs'); M.recordJob(f.db, {worker: 'precision', job_kind: 'build', exec_s: 3600, finished: 1})
  assert.equal(M.drainPlan(f.db, only, 'precision', T).actions[0].action, 'checkpoint_and_run_local')
  // outside the horizon: nothing to do; always-on worker never drains; after closing everything moves
  assert.equal(M.drainPlan(f.db, cfg, 'precision', at('2026-12-23T12:00')).draining, false)
  await fleet('2026-12-23T22:05', cfg, undefined, f.db)
  assert.equal(M.drainPlan(f.db, cfg, 'precision', T).actions[0].action, 'checkpoint_and_redistribute')
  assert.equal(M.drainPlan(f.db, cfg, 'bessie', at('2026-12-23T23:00')).draining, false)
  assert.equal(M.drainPlan(f.db, cfg, 'precision', at('2026-12-23T21:40'), {within_min: 10}).draining, false)
})
test('migration mrlan_project_scoped_job_key: an old global-unique index is replaced by (project, job_key)', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(M.MIGRATION_SQL); db.exec('DROP INDEX compute_leases_active_project')
  db.exec("CREATE UNIQUE INDEX compute_leases_active ON compute_leases(job_key) WHERE state='active'")
  const ins = p => db.prepare("INSERT INTO compute_leases(project,job_key,worker,cpus,mem_mb,state,classification) VALUES(?,'k','w',1,1,'active','L1')").run(p)
  ins('alpha'); assert.throws(() => ins('beta'))
  db.exec(M.MIGRATION_SQL_PROJECT_SCOPED); db.exec(M.MIGRATION_SQL_PROJECT_SCOPED)   // idempotent
  ins('beta'); assert.throws(() => ins('alpha'), 'same project still unique')
})
