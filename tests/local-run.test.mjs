// node --test tests/local-run.test.mjs
// Children are tiny node processes; the daemon and memory readings are injected. All names and numbers are synthetic.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {MIGRATIONS} from '../lib/store.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import * as L from '../lib/localrun.mjs'
import * as T from '../lib/exectelemetry.mjs'
import {normalizeConfig, estimateMinutes, jobStats, DEFAULT_EST_MIN} from '../lib/mrlan.mjs'
import {opsMetrics} from '../lib/opsmetrics.mjs'
import {sandbox} from './helpers/sandbox.mjs'

const NOW = Math.floor(Date.now() / 1000)
const OK_MEM = async () => ({max_used_pct: 70, reason: 'test', mem_total_mib: 16000, mem_free_mib: 12000})
const mk = () => { const db = new DatabaseSync(':memory:'); for (const m of MIGRATIONS) if (m) db.exec(Array.isArray(m) ? m.join('\n') : m); return db }
const ctx = {kind: 'owner', project: null}
const harness = () => {
  const db = mk(), h = {...L.createHandlers({db, gate: () => ({max_used_pct: 70, mem_total_mib: 1, mem_free_mib: 1})}), ...T.createHandlers({db, now: () => Math.floor(Date.now() / 1000) + 60, resultsDir: null})}
  return {db, h, callOp: async (n, a) => h[n](ctx, a)}
}
const run = (hn, program, args, extra = {}) => L.localRun({kind: 'test', root: '.', program, args, callOp: hn.callOp, gate: OK_MEM, ...extra})
const node = code => [process.execPath, ['-e', code]]

test('a passing and a failing run are recorded with exit, ok and finished time', async () => {
  const hn = harness()
  const a = await run(hn, ...node('process.exit(0)'))
  const b = await run(hn, ...node('process.exit(3)'))
  assert.equal(a.ok, true); assert.equal(a.exit, 0); assert.equal(a.exit_status, 0)
  assert.equal(b.ok, false); assert.equal(b.exit, 3); assert.equal(b.exit_status, 3)
  assert.deepEqual(a.peak_mem_mib, {value: null, measured: false})
  assert.ok(a.recorded.ok && b.recorded.ok)
  const rows = hn.db.prepare("SELECT * FROM compute_jobs WHERE worker='local' ORDER BY id").all()
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(r => r.exit_status), [0, 3])
  for (const r of rows) { assert.equal(r.job_kind, 'test'); assert.match(r.repo_label, /^[0-9a-f]{12}$/); assert.ok(r.finished >= r.started); assert.ok(r.exec_s >= 0); assert.equal(r.peak_mem_mb, null) }
  const t = hn.h.exec_telemetry(ctx, {})
  assert.deepEqual(t.local, {jobs: 2, pass: 1, fail: 1, basis: 'recorded mr local-run runs only; other local runs are not seen'})
})

test('the child inherits no shell: metacharacters in arguments arrive literally', async () => {
  const hn = harness()
  const evil = 'a & b | c > d ; $(x) `y` %PATH% "q"'
  process.env.MR_LR_EXPECT = evil
  try {
    assert.equal((await run(hn, process.execPath, ['-e', 'process.exit(process.argv[1] === process.env.MR_LR_EXPECT ? 0 : 9)', evil])).exit_status, 0)
    assert.equal((await run(hn, process.execPath, ['-e', 'process.exit(process.argv[1] === process.env.MR_LR_EXPECT ? 0 : 9)', 'a & b'])).exit_status, 9, 'control: a different argument is detected')
  } finally { delete process.env.MR_LR_EXPECT }
})

test('cmd.exe plan: unsafe tokens are refused, safe ones are quoted; other programs spawn directly', () => {
  assert.equal(L.spawnPlan('npm.cmd', ['test', 'a&b'], {platform: 'win32'}).reason, 'unsafe_cmd_argument')
  assert.equal(L.spawnPlan('x.bat', ['%PATH%'], {platform: 'win32'}).ok, false)
  const p = L.spawnPlan('npm.cmd', ['run', 'my script'], {platform: 'win32', comspec: 'cmd.exe'})
  assert.deepEqual([p.file, p.args, p.shell, p.options.windowsVerbatimArguments], ['cmd.exe', ['/d', '/s', '/c', '"npm.cmd run "my script""'], false, true])
  const d = L.spawnPlan('node', ['a&b'], {platform: 'win32'})
  assert.deepEqual([d.ok, d.via, d.args], [true, 'direct', ['a&b']])
  assert.equal(L.spawnPlan('npm.cmd', ['a&b'], {platform: 'linux'}).via, 'direct')
  assert.equal(L.spawnPlan('', []).ok, false)
})

test('memory gate refuses over the limit and records nothing', async () => {
  const hn = harness()
  let spawned = false
  const full = async () => ({max_used_pct: 70, mem_total_mib: 16000, mem_free_mib: 4000})   // 75% used already
  const r = await run(hn, ...node('process.exit(0)'), {gate: full, spawnFn: () => { spawned = true }})
  assert.equal(r.ok, false); assert.equal(r.refused, 'coordinator_memory_limit'); assert.equal(r.exit, 3); assert.equal(spawned, false)
  assert.equal(hn.db.prepare('SELECT count(*) n FROM compute_jobs').get().n, 0)
  // below the limit now, but the kind budget would cross it
  assert.equal(L.memoryGate({max_used_pct: 70, mem_total_mib: 16000, mem_free_mib: 6000}, 'test').ok, false)   // 62.5% now, 81.7% with the 3072 MiB budget
  assert.equal(L.memoryGate({max_used_pct: 70, mem_total_mib: 16000, mem_free_mib: 6000}, 'smoke').ok, true)
  assert.equal(L.memoryGate({max_used_pct: 90, mem_total_mib: 16000, mem_free_mib: 6000}, 'test').ok, true, '90% limit applies when every worker is verified full')
  for (const bad of [null, {}, {max_used_pct: 70, mem_total_mib: 0, mem_free_mib: 0}, {max_used_pct: 70, mem_total_mib: 16000, mem_free_mib: null}]) assert.equal(L.memoryGate(bad, 'smoke').reason, 'memory_unknown')
  const unknown = await run(hn, ...node('process.exit(0)'), {gate: async () => { throw new Error('x') }, spawnFn: () => { spawned = true }})
  assert.equal(unknown.refused, 'memory_unknown'); assert.equal(spawned, false)
})

test('invalid label and kind are refused; a valid label is stored; a missing program is not recorded', async () => {
  const hn = harness()
  for (const label of ['a/b', 'a b', '', 'x'.repeat(65), 'C:\\x']) assert.equal((await run(hn, ...node('0'), {label})).refused, 'invalid_label', label)
  assert.equal((await run(hn, ...node('0'), {kind: 'rm'})).refused, 'invalid_kind')
  assert.equal((await run(hn, ...node('process.exit(0)'), {label: 'my-label_1'})).ok, true)
  assert.equal(hn.db.prepare("SELECT repo_label l FROM compute_jobs WHERE worker='local'").get().l, 'my-label_1')
  const missing = await run(hn, 'mr-no-such-program-xyz', [])
  assert.equal(missing.refused, 'spawn_failed'); assert.equal(missing.exit, 127)
  assert.equal(hn.db.prepare('SELECT count(*) n FROM compute_jobs').get().n, 1)
  assert.match(L.defaultLabel('.'), /^[0-9a-f]{12}$/)
})

test('an unreachable daemon after the run does not change the exit code and is reported, not retried', async () => {
  let calls = 0
  const r = await L.localRun({kind: 'check', program: process.execPath, args: ['-e', 'process.exit(4)'], gate: OK_MEM, callOp: async () => { calls++; throw Object.assign(Error('down'), {code: 'E_UNREACHABLE'}) }})
  assert.equal(r.exit, 4); assert.deepEqual(r.recorded, {ok: false, reason: 'E_UNREACHABLE'}); assert.equal(calls, 1)
})

test('local rows never change remote counts, estimates or utilization', () => {
  const hn = harness(), {db, h} = hn
  db.prepare("INSERT INTO compute_jobs(worker,job_kind,finished,exit_status,started,exec_s) VALUES('alpha','test',?,0,?,2400)").run(NOW - 100, NOW - 2500)
  const before = h.exec_telemetry(ctx, {}), est = estimateMinutes(db, 'test'), stats = jobStats(db, {})
  for (let i = 0; i < 3; i++) h.local_job_record(ctx, {job_kind: 'test', started: NOW - 50, finished: NOW - 10, exec_s: 40, exit_status: i === 0 ? 1 : 0})
  const after = h.exec_telemetry(ctx, {})
  assert.deepEqual(after.remote, before.remote)
  assert.deepEqual(after.coordinator_memory_avoided, before.coordinator_memory_avoided)
  assert.equal(after.sources.ledger_rows, before.sources.ledger_rows)
  assert.deepEqual(after.local, {jobs: 3, pass: 2, fail: 1, basis: 'recorded mr local-run runs only; other local runs are not seen'})
  assert.equal(estimateMinutes(db, 'test'), est); assert.ok(est >= DEFAULT_EST_MIN)
  assert.deepEqual(jobStats(db, {}), stats)
  // outside the window: not counted
  h.local_job_record(ctx, {job_kind: 'check', started: 10, finished: 20, exit_status: 0})
  assert.equal(h.exec_telemetry(ctx, {window_s: 3600}).local.jobs, 3)
})

test('exec_telemetry local stays unknown when the ledger is missing', () => {
  const db = new DatabaseSync(':memory:')
  assert.equal(T.localJobs(db, 0, NOW), null)
})

test('opsmetrics compute utilization excludes the local alias', () => {
  const hn = harness()
  hn.h.local_job_record(ctx, {job_kind: 'test', started: NOW - 3000, finished: NOW - 1000, exec_s: 2000, exit_status: 0})
  const cu = opsMetrics(hn.db, NOW, 86400).compute_utilization
  assert.ok(!('local' in cu.by_worker))
})

test('the local alias cannot be a configured worker', () => {
  const c = normalizeConfig({mrlan: {enabled: true, workers: {local: {allowed_classification: 'L1'}, alpha: {}}, schedule: {local: {}}}})
  assert.deepEqual(Object.keys(c.workers), ['alpha']); assert.ok(!('local' in c.schedule))
})

test('local ops are owner only, absent from MCP, and rejected for project tokens', async () => {
  for (const n of ['local_run_gate', 'local_job_record']) {
    assert.equal(OPS[n].auth, 'owner')
    assert.ok(!mcpTools().some(t => t.name === n))
  }
  assert.ok(!mcpTools().some(t => /local.?run/.test(t.name)))
  const sb = await sandbox({tag: 'mr-localrun-'})
  try {
    const core = sb.core(), p = sb.project(core, 'app1')
    assert.notEqual(p.code('local_job_record', {job_kind: 'test', started: 1, finished: 2, exit_status: 0}), null)
    assert.notEqual(p.code('local_run_gate'), null)
    const g = sb.ownerCall(core, 'local_run_gate')
    // Owner 12-28: the coordinator gate is the free-memory floor (default 2048 MiB), expressed as the exact max_used_pct it implies.
    assert.ok(g.mem_total_mib > 0); assert.equal(g.reason, 'memory_floor'); assert.equal(g.min_free_mib, 2048)
    assert.equal(g.max_used_pct, Math.floor((g.mem_total_mib - 2048) / g.mem_total_mib * 1000) / 10)
    assert.equal(sb.ownerCall(core, 'local_job_record', {job_kind: 'test', started: 1, finished: 2, exit_status: 0}).ok, true)
    assert.throws(() => sb.ownerCall(core, 'compute_job_record', {worker: 'local', job_kind: 'test'}), e => e.code === 'E_INVALID')
    assert.throws(() => sb.ownerCall(core, 'local_job_record', {job_kind: 'rm', started: 1, finished: 2, exit_status: 0}))
    assert.throws(() => sb.ownerCall(core, 'local_job_record', {job_kind: 'test', repo_label: '/a/b', started: 1, finished: 2, exit_status: 0}))
  } finally { await sb.cleanup() }
})
