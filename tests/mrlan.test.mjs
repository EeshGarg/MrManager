import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {validate} from '../lib/schema.mjs'
import * as M from '../lib/mrlan.mjs'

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
    assert.equal(rs.filter(r => r.ok).length, 1)
    assert.equal(rs.find(r => !r.ok).reason, 'duplicate_job')
    const again = M.acquireLease(a, base({cfg}))
    assert.equal(again.ok, true); assert.equal(again.existing, true)
    assert.equal(a.prepare("SELECT COUNT(*) n FROM compute_leases WHERE state='active'").get().n, 1)
    a.close(); b.close()
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('capacity refusal, 2 GiB reserve and sustained cap', async () => {
  const {db, cfg} = await ready()
  const big = M.listWorkers(db, cfg, T)[0]
  assert.equal(big.max_sustained_cpus, 24, 'default cap is 50% of visible cpus')
  assert.equal(big.admissible.mem_mb, 40000 - 2048)
  assert.equal(M.acquireLease(db, base({cfg, cpus: 25, job_key: 'k1'})).reason, 'insufficient_capacity')
  assert.equal(M.acquireLease(db, base({cfg, mem_mb: 40000 - 2047, job_key: 'k2'})).reason, 'insufficient_capacity')
  assert.equal(M.acquireLease(db, base({cfg, mem_mb: 40000 - 2048, job_key: 'k3', cpus: 8})).ok, true)
  const capped = await ready(mkcfg({}, {max_sustained_cpus: 6}))
  assert.equal(M.listWorkers(capped.db, capped.cfg, T)[0].max_sustained_cpus, 6)
  assert.equal(M.acquireLease(capped.db, base({cfg: capped.cfg, cpus: 7})).reason, 'insufficient_capacity')
  const low = await ready(mkcfg({}, {reserve_mem_mb: 10}))
  assert.equal(M.listWorkers(low.db, low.cfg, T)[0].admissible.mem_mb, 40000 - 2048, 'reserve cannot be lowered')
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
  assert.equal(h.compute_lease({project: 'beta'}, {job_key: 'h1', job_kind: 'test', cpus: 1, mem_mb: 1, classification: 'L1'}).reason, 'duplicate_job')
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
  const c = M.normalizeConfig(mkcfg({}, {max_jobs: 5})), w = {name: 'big', reachable: true, last_seen: T, cpu_visible: 48, mem_available: 40000, cpu_load: 0, disk_free: 60000}
  const free = M.capacity(w, c, {n: 0, cpus: 0, mem: 0}, T), held = M.capacity(w, c, {n: 1, cpus: 4, mem: 4096}, T)
  assert.equal(held.cpus, free.cpus - 4); assert.equal(held.mem_mb, free.mem_mb - 4096)
})
