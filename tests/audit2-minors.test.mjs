// Regression tests for the second audit's minor findings: probe in-flight guard, atomic secrets, disk admission, orphaned snapshots,
// usage scoping, priority ceiling and tier-blind refusal, telemetry ordering, estimate floor, bad-token rate limiting. Placeholder names only.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, utimesSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as M from '../lib/mrlan.mjs'
import {readSecret, writeSecret} from '../lib/secrets.mjs'
import {classifyRequest} from '../lib/legresources.mjs'
import {readResultsDir, aggregate, MAX_DIRS} from '../lib/exectelemetry.mjs'
import {sandbox, codeOf} from './helpers/sandbox.mjs'

process.env.MR_SECRET_BACKEND = 'file'
const statfs = () => ({bavail: 1e9, bsize: 4096})
const mkdb = () => { const db = new DatabaseSync(':memory:'); db.exec(M.MIGRATION_SQL); return db }
const status = o => JSON.stringify({LogicalProcessors: 48, CpuLoadPercent: 0, TotalMiB: 57000, AvailableMiB: 40000, DiskFreeGiB: 60, ...o})
const cfgOf = (w = {}) => ({mrlan: {enabled: true, dispatch: 'manual', job_kinds: ['build', 'test', 'smoke'], workers: {big: {allowed_classification: 'L2', cpu_logical: 96, max_jobs: 6, ...w}},
  projects: {alpha: {remote: true, max_classification: 'L2', trusted_job_kinds: ['build', 'test', 'smoke']}, beta: {remote: true, trusted_job_kinds: ['test']}}}})
const T = 5000
const ready = async (cfg, st = status()) => { const db = mkdb(); const p = M.createProbe({db, cfg, now: () => T, runner: async () => st}); await p.refresh(); return db }
const lease = (db, cfg, o) => M.acquireLease(db, {project: 'alpha', job_key: 'job-1', job_kind: 'test', cpus: 1, mem_mb: 512, classification: 'L1', now: T, ttl: 300, statfs, cfg, ...o})

test('probe: overlapping refreshes share one status call per worker', async () => {
  const db = mkdb(), cfg = cfgOf(); let calls = 0, release
  const gate = new Promise(r => { release = r })
  const p = M.createProbe({db, cfg, now: () => T, runner: async () => { calls++; await gate; return status() }})
  const a = p.refresh(), b = p.refresh(), c = p.refresh()
  assert.equal(a, b); assert.equal(b, c)
  release(); await Promise.all([a, b, c])
  assert.equal(calls, 1)
  await p.refresh(); assert.equal(calls, 1, 'cached; the in-flight slot is released')
})

test('probe: a failed refresh does not wedge the in-flight guard and still backs off', async () => {
  const db = mkdb(), cfg = cfgOf(); let calls = 0
  const p = M.createProbe({db, cfg, now: () => T, runner: async () => { calls++; throw new Error('x') }})
  await Promise.all([p.refresh(), p.refresh()])
  assert.equal(calls, 1); assert.equal(p.backoff('big').fails, 1)
  await p.refresh(); assert.equal(calls, 1, 'inside backoff')
})

test('secrets: write is atomic (no temp files left) and a partial file reads as absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-sec-')), paths = {credentials: join(dir, 'c'), sandbox: true}
  try {
    writeSecret(paths, 'proj', 'value-1'); writeSecret(paths, 'proj', 'value-2')
    assert.equal(readSecret(paths, 'proj'), 'value-2')
    assert.deepEqual(readdirSync(paths.credentials).filter(f => f.endsWith('.tmp')), [])
    writeFileSync(join(paths.credentials, 'half.secret'), '{"v":1,"backend":"fi')
    assert.equal(readSecret(paths, 'half'), null)
    writeFileSync(join(paths.credentials, 'nul.secret'), 'null')
    assert.equal(readSecret(paths, 'nul'), null)
    assert.equal(readSecret(paths, 'missing'), null)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('admission without volumes subtracts disk held by active leases and snapshots; default budget per job kind', async () => {
  // free 8 GiB, reserve 5 GiB => 3072 MB admissible; a build budgets 2048 MB, a test 1024 MB
  const cfg = cfgOf(), db = await ready(cfg, status({DiskFreeGiB: 8}))
  const a = lease(db, cfg, {job_key: 'b1', job_kind: 'build'})
  assert.equal(a.ok, true); assert.equal(a.lease.disk_mb, M.JOB_DISK_MB.build)
  const b = lease(db, cfg, {job_key: 'b2', job_kind: 'build'})
  assert.equal(b.ok, false); assert.equal(b.reason, 'insufficient_capacity', 'second build would exceed the disk already leased')
  assert.equal(lease(db, cfg, {job_key: 't1', job_kind: 'test'}).ok, true, 'a smaller budget still fits')
  assert.equal(lease(db, cfg, {job_key: 'explicit', job_kind: 'smoke', disk_mb: 1}).ok, false, 'no room left even for 1 MB')
  assert.equal(M.JOB_DISK_MB.smoke > 0, true)
  // held snapshots count too
  const db2 = await ready(cfg, status({DiskFreeGiB: 8}))
  assert.equal(M.createSnapshot(db2, {project: 'alpha', classification: 'L1', bytes: 2500 * 1048576, worker: 'big', now: T, cfg, statfs}).ok, true)
  assert.equal(lease(db2, cfg, {job_key: 'b3', job_kind: 'build'}).ok, false)
  assert.equal(lease(db2, cfg, {job_key: 's3', job_kind: 'smoke'}).ok, true)
})

test('held snapshots on a volume or dir removed from config are planned record-only and stop counting against quotas', async () => {
  const cfg = cfgOf({volumes: [{id: 'N', root: 'X:\\work', media: 'nvme', min_free_gib: 25, dirs: ['jobs', 'snapshots', 'temporary']}]}, {})
  const db = await ready(cfg, status({Volumes: [{Id: 'N', FreeGiB: 200}]}))
  const s = M.createSnapshot(db, {project: 'alpha', classification: 'L1', bytes: 1048576, worker: 'big', now: T, cfg, statfs})
  assert.equal(s.snapshot.volume, 'N')
  const later = T + 100000
  const gone = cfgOf({volumes: []})   // volume removed from config
  const plan = M.cleanupPlan(db, gone, later)
  assert.equal(plan.length, 1); assert.equal(plan[0].path, null); assert.equal(plan[0].kind, 'snapshot')
  M.cleanupSnapshots(db, gone, later, undefined, true)
  assert.equal(db.prepare("SELECT state FROM compute_snapshots WHERE id=?").get(s.snapshot.id).state, 'deleted')
  // a configured volume still plans a volume-relative path, never an absolute one
  const db2 = await ready(cfg, status({Volumes: [{Id: 'N', FreeGiB: 200}]}))
  M.createSnapshot(db2, {project: 'alpha', classification: 'L1', bytes: 1048576, worker: 'big', now: T, cfg, statfs})
  assert.equal(M.cleanupPlan(db2, cfg, later)[0].path, 'snapshots/snap-1')
})

test('usage report: a project sees only its own jobs per worker, plus counts for others', async () => {
  const cfg = cfgOf(), db = await ready(cfg)
  assert.equal(lease(db, cfg, {job_key: 'a1'}).ok, true)
  assert.equal(lease(db, cfg, {project: 'beta', job_key: 'b1', cpus: 2}).ok, true)
  M.releaseLease(db, {project: 'beta', job_key: 'b1', now: T + 600})
  const mine = M.usageReport(db, T + 600, 'alpha')
  assert.deepEqual(mine.projects.map(p => p.project), ['alpha'])
  assert.equal(mine.workers[0].jobs, 1, 'worker row aggregates only the caller')
  assert.deepEqual(mine.other_projects, {jobs: 1, active_cpus: 0})
  const owner = M.usageReport(db, T + 600)
  assert.equal(owner.workers[0].jobs, 2); assert.equal(owner.other_projects, undefined)
})

test('estimateMinutes: failures are excluded and the estimate never drops below the default', () => {
  const db = mkdb(); db.exec(M.MIGRATION_SQL_V5)
  const rec = o => M.recordJob(db, {worker: 'precision', job_kind: 'build', queued: 1, started: 2, finished: 3, ...o})
  for (let i = 0; i < 5; i++) rec({exec_s: 5, exit_status: 1})   // fast failures
  assert.equal(M.estimateMinutes(db, 'build'), 10)
  for (let i = 0; i < 3; i++) rec({exec_s: 1800, exit_status: 0})
  assert.equal(M.estimateMinutes(db, 'build'), 30, 'median of successful runs only')
})

test('priority bump: the ceiling cannot be skipped by omitting from_priority; a looked-up priority is enforced', async () => {
  assert.equal(classifyRequest({kind: 'priority_bump'}, {}).class, 'legislative')
  assert.deepEqual(classifyRequest({kind: 'priority_bump'}, {}).reasons, ['priority_unknown_bounds_unverifiable'])
  assert.equal(classifyRequest({kind: 'priority_bump', from_priority: 2}, {}).class, 'routine')
  const sb = await sandbox({tag: 'mr-aud2-', disclosure: 'public', config: {classification_tiers: {strict: ['vaultco*']}}})
  try {
    const core = sb.core(), p = sb.project(core, 'plainfolk'), strict = sb.project(core, 'vaultco-core')
    sb.setClock(sb.T0 + 900)
    // no known priority and none supplied: not routine => needs a rep_session and rationale
    assert.equal(p.code('resource_request', {kind: 'priority_bump'}), 'E_INVALID')
    // a live P1 lease on the server side overrides a caller claiming P4
    core.db.prepare("INSERT INTO leases(project,priority,purpose,ttl_s,state,created) VALUES(?,?,?,?,'active',?)").run(p.id, 1, 'x', 600, sb.T0)
    assert.equal(p.code('resource_request', {kind: 'priority_bump', from_priority: 4}), 'E_INVALID')
    // strict worker_allocation gets the same refusal as any incomplete legislative request, not a distinctive E_FORBIDDEN
    const a = strict.code('resource_request', {kind: 'worker_allocation', amount: 1}), b = p.code('resource_request', {kind: 'worker_allocation', amount: 2})
    assert.equal(a, b); assert.notEqual(a, 'E_FORBIDDEN')
  } finally { await sb.cleanup() }
})

test('exec telemetry: newest result dirs win over alphabetical order; worker aliases like "constructor" are plain keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-res-'))
  try {
    // more dirs than MAX_DIRS; the newest one sorts FIRST alphabetically, which is exactly what slice(-MAX_DIRS) over readdir order dropped
    const old = new Date(Date.now() - 86400000 * 3), newest = '000000000000-000000000000'
    mkdirSync(join(dir, newest))
    writeFileSync(join(dir, newest, 'run-test.json'), JSON.stringify({exit: 0, state: 'done'}))
    for (let i = 1; i <= MAX_DIRS + 20; i++) { const n = i.toString(16).padStart(12, '0') + '-' + '1'.padStart(12, '0'); mkdirSync(join(dir, n)); utimesSync(join(dir, n), old, old) }
    const r = readResultsDir(dir, {fromS: 0})
    assert.equal(r.available, true)
    assert.ok(r.entries.some(e => e.snap === '000000000000'), 'the newest result survives the directory cap')
    const agg = aggregate({jobs: [{worker: 'constructor', job_kind: 'test', verified: true, exit: 0, state: 'done', peak_mem_mib: {value: null, measured: false}, dispatch_latency_s: {value: null, measured: false}, wall_s: {value: null, measured: false}, peak_cpu_pct: {value: null, measured: false}, finished_s: 10}], window: {from_s: 0, to_s: 100}})
    assert.deepEqual(agg.remote.by_worker.constructor, {completed: 1, pass: 1, fail: 0, unverified: 0})
    // a job record missing measurement fields (older result files) is counted as unmeasured, not a crash
    const bare = aggregate({jobs: [{worker: 'w1', job_kind: 'test', verified: true, exit: 0, state: 'done', finished_s: 10}], window: {from_s: 0, to_s: 100}})
    assert.equal(bare.remote.completed, 1)
    assert.equal(bare.wall_s.unmeasured_jobs, 1); assert.equal(bare.peak_cpu_pct.unmeasured_jobs, 1); assert.equal(bare.dispatch_latency_s.unmeasured_jobs, 1)
    assert.equal(bare.coordinator_memory_avoided.measured_mib.jobs, 0); assert.equal(bare.coordinator_memory_avoided.estimated_mib.jobs, 1)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('bad-token requests are rate limited in their own bucket and audited at a bounded rate', async () => {
  const sb = await sandbox({tag: 'mr-aud2b-', disclosure: 'public'})
  try {
    const core = sb.core()
    let limited = 0, auth = 0
    for (let i = 0; i < 300; i++) { const c = codeOf(() => core.handle('not-a-token-' + i, 'resource_docket', {})); if (c === 'E_RATE_LIMIT') limited++; else if (c === 'E_AUTH') auth++ }
    assert.ok(limited > 0, 'flood hits the rate limit'); assert.ok(auth >= 120)
    const n = core.db.prepare("SELECT COUNT(*) n FROM audit WHERE op='auth.error'").get().n
    assert.ok(n >= 1 && n <= 3, 'audited at most once per minute bucket: ' + n)
    const d = core.db.prepare("SELECT detail FROM audit WHERE op='auth.error'").all().map(r => r.detail).join()
    assert.ok(!d.includes('not-a-token'))
  } finally { await sb.cleanup() }
})
