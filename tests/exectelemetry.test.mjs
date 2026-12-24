import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {validate} from '../lib/schema.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import * as M from '../lib/mrlan.mjs'
import * as T from '../lib/exectelemetry.mjs'

// All fixtures are synthetic: snapshot ids, aliases and numbers are invented.
const NOW = Date.parse('2026-12-23T18:00:00Z') / 1000
const iso = s => new Date((NOW - s) * 1000).toISOString()
const snap = n => `${String(n).padStart(12, '0')}-${String(n).padStart(12, 'a')}`
const OLD = (n, over = {}) => ({id: snap(n), job: 'test', state: 'done', exit: 0, started: iso(200), finished: iso(100), pid: 1, ...over})
const meas = (v, m = true) => ({value: v, measured: m})

function fixtureDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'mr-exectel-'))
  for (const [n, job, doc] of files) { mkdirSync(join(dir, snap(n)), {recursive: true}); writeFileSync(join(dir, snap(n), `run-${job}.json`), JSON.stringify(doc)); writeFileSync(join(dir, snap(n), `run-${job}.log`), 'host=SECRET-HOST user=SECRET-USER 10.9.9.9') }
  return dir
}
const ledgerDb = rows => {
  const db = new DatabaseSync(':memory:'); db.exec(M.MIGRATION_SQL_V5)
  for (const r of rows) db.prepare('INSERT INTO compute_jobs(worker,job_kind,snapshot_prefix,finished,exit_status) VALUES(?,?,?,?,?)').run(r.worker, r.job_kind ?? 'test', r.prefix ?? null, r.finished ?? NOW - 100, r.exit_status ?? null)
  return db
}

test('old-format results parse: new fields are unknown (null), never 0', () => {
  const r = T.parseResult(OLD(1))
  for (const f of ['peak_mem_mib', 'peak_cpu_pct', 'dispatch_latency_s']) assert.deepEqual(r[f], {value: null, measured: null}, f)
  assert.deepEqual(r.wall_s, {value: 100, measured: false}, 'derived from timestamps, never labelled measured')
  assert.equal(r.exit, 0)
  assert.equal(T.parseResult(null), null); assert.equal(T.parseResult([]), null)
  const bad = T.parseResult({state: 'done', exit: 'x', started: 'nope', peak_mem_mib: -5, peak_cpu_pct: 'a', wall_s: NaN})
  assert.equal(bad.exit, null); assert.equal(bad.peak_mem_mib.value, null); assert.equal(bad.wall_s.value, null)
})

test('extended fields: object and flat+sibling forms; provenance is never assumed', () => {
  const r = T.parseResult(OLD(1, {peak_mem_mib: meas(812), peak_cpu_pct: 55, peak_cpu_pct_measured: true, wall_s: 90, dispatch_latency_s: {value: 4, measured: false}}))
  assert.deepEqual(r.peak_mem_mib, {value: 812, measured: true})
  assert.deepEqual(r.peak_cpu_pct, {value: 55, measured: true})
  assert.deepEqual(r.wall_s, {value: 90, measured: false}, 'bare number without a flag is not measured')
  assert.deepEqual(r.dispatch_latency_s, {value: 4, measured: false})
  assert.deepEqual(T.parseField({peak_mem_mib: {value: 0, measured: true}}, 'peak_mem_mib'), {value: 0, measured: true}, 'a measured zero stays zero')
})

test('percentiles: nearest rank, null on empty', () => {
  assert.equal(T.percentile([], 50), null)
  assert.equal(T.percentile([7], 95), 7)
  const v = Array.from({length: 20}, (_, i) => i + 1)
  assert.equal(T.percentile(v, 50), 10); assert.equal(T.percentile(v, 95), 19)
  assert.equal(T.percentile([5, 1, 3], 50), 3)
})

const job = (o = {}) => ({worker: 'alpha', job_kind: 'test', finished_s: NOW - 100, exit: 0, verified: true, unverified_reason: null,
  peak_mem_mib: {value: null, measured: null}, peak_cpu_pct: {value: null, measured: null}, wall_s: {value: null, measured: null}, dispatch_latency_s: {value: null, measured: null}, ...o})
const win = {from_s: NOW - 3600, to_s: NOW}

test('measured and estimated memory are separate buckets and never mixed', () => {
  const a = T.aggregate({window: win, estimates: {test: 3000, smoke: 500}, jobs: [
    job({peak_mem_mib: meas(800)}), job({peak_mem_mib: meas(1200)}),
    job({}), job({job_kind: 'smoke'}), job({peak_mem_mib: meas(9999, false)})]})
  const m = a.coordinator_memory_avoided
  assert.deepEqual(m.measured_mib, {jobs: 2, sum_mib: 2000, max_mib: 1200})
  assert.deepEqual(m.estimated_mib, {jobs: 3, sum_mib: 3000 + 500 + 3000, max_mib: 3000}, 'a value with measured:false is an estimate, not a measurement')
  assert.equal(m.total_mib, undefined, 'no combined figure exists')
  assert.equal(a.remote.completed, 5)
})

test('no measured data: measured bucket is empty with null max, latency is null not 0', () => {
  const a = T.aggregate({window: win, jobs: [job(), job()]})
  assert.deepEqual(a.coordinator_memory_avoided.measured_mib, {jobs: 0, sum_mib: 0, max_mib: null})
  assert.equal(a.dispatch_latency_s.p50, null); assert.equal(a.dispatch_latency_s.p95, null)
  assert.equal(a.dispatch_latency_s.unmeasured_jobs, 2)
  assert.equal(a.local.jobs, null, 'local jobs are unknown when not recorded')
})

test('latency percentiles use measured values only', () => {
  const lat = (v, m = true) => ({value: v, measured: m})
  const jobs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(v => job({dispatch_latency_s: lat(v)})).concat(job({dispatch_latency_s: lat(9000, false)}), job())
  const a = T.aggregate({window: win, jobs})
  assert.deepEqual([a.dispatch_latency_s.n, a.dispatch_latency_s.p50, a.dispatch_latency_s.p95, a.dispatch_latency_s.unmeasured_jobs], [10, 5, 10, 2])
})

test('pass/fail, local vs remote, window filter', () => {
  const a = T.aggregate({window: win, local: [{ok: true, finished_s: NOW - 5}, {ok: false, finished_s: NOW - 6}, {ok: true, finished_s: NOW - 999999}],
    jobs: [job(), job({exit: 1}), job({finished_s: NOW - 999999}), job({finished_s: null, verified: false, unverified_reason: 'no_result_file'})]})
  assert.deepEqual(a.local, {jobs: 2, pass: 1, fail: 1, basis: 'recorded mr local-run runs only; other local runs are not seen'})
  assert.deepEqual([a.remote.completed, a.remote.pass, a.remote.fail, a.remote.unverified, a.remote.undated_excluded], [2, 1, 1, 0, 1])
})

test('joinRemote: completed only with exit code + result file; everything else is unverified with a reason', () => {
  const res = [
    {snap: '000000000001', job_kind: 'test', state: 'done', exit: 0, finished_s: NOW - 50, started_s: NOW - 80, peak_mem_mib: meas(700), peak_cpu_pct: T.parseField({}, 'x'), wall_s: meas(30), dispatch_latency_s: meas(2)},
    {snap: '000000000002', job_kind: 'test', state: 'done', exit: null, finished_s: NOW - 50},
    {snap: '000000000003', job_kind: 'test', state: 'running', exit: 0, finished_s: NOW - 50},
    {snap: '000000000004', job_kind: 'test', state: 'done', exit: 0, finished_s: NOW - 50}]
  const ledger = [
    {worker: 'alpha', job_kind: 'test', snapshot_prefix: '000000000001', exit_status: 0, finished: NOW - 50},
    {worker: 'bravo', job_kind: 'test', snapshot_prefix: '000000000009', exit_status: 0, finished: NOW - 40},   // ledger says done, no result file
    {worker: 'bravo', job_kind: 'build', snapshot_prefix: null, exit_status: 0, finished: NOW - 40},          // no snapshot to match
    {worker: 'bravo', job_kind: 'test', snapshot_prefix: '000000000004', exit_status: 1, finished: NOW - 50}]  // exit disagrees
  const a = T.aggregate({window: win, jobs: T.joinRemote({results: res, ledger})})
  assert.equal(a.remote.completed, 1)
  assert.equal(a.remote.unverified, 5)
  assert.deepEqual(a.remote.unverified_reasons, {no_exit_code: 1, not_final: 1, no_result_file: 2, exit_mismatch: 1})
  assert.deepEqual(a.remote.by_worker.alpha, {completed: 1, pass: 1, fail: 0, unverified: 0})
  assert.equal(a.remote.by_worker.bravo.unverified, 3)
  assert.equal(a.remote.by_worker.unknown.unverified, 2, 'result files without a ledger row have no known worker')
  assert.deepEqual(a.coordinator_memory_avoided.measured_mib, {jobs: 1, sum_mib: 700, max_mib: 700})
  assert.equal(a.coordinator_memory_avoided.estimated_mib.jobs, 0, 'unverified jobs avoid nothing')
})

test('op: reads synthetic results dir + ledger, is owner-only, off MCP, schema-strict, and leaks no identity', () => {
  const dir = fixtureDir([
    [1, 'test', OLD(1, {peak_mem_mib: meas(640), dispatch_latency_s: meas(3), host: 'SECRET-HOST', user: 'SECRET-USER', ip: '10.9.9.9'})],
    [2, 'test', OLD(2)],                                         // old format
    [3, 'smoke', OLD(3, {job: 'smoke', exit: 1})],
    [4, 'test', OLD(4, {state: 'running', exit: undefined})]])
  const db = ledgerDb([{worker: 'alpha', prefix: '000000000001'}, {worker: 'alpha', prefix: '000000000002'}, {worker: 'SECRET-HOST', prefix: '000000000003', job_kind: 'smoke'}, {worker: 'alpha', prefix: '0000000000ff'}])
  try {
    const h = T.createHandlers({db, now: () => NOW, resultsDir: dir}), r = h.exec_telemetry({kind: 'owner'}, {})
    assert.deepEqual([r.remote.completed, r.remote.pass, r.remote.fail], [3, 2, 1])
    assert.equal(r.remote.unverified, 2)   // running result file, and ledger row with no result file
    assert.deepEqual(r.coordinator_memory_avoided.measured_mib, {jobs: 1, sum_mib: 640, max_mib: 640})
    assert.equal(r.coordinator_memory_avoided.estimated_mib.jobs, 2)
    assert.equal(r.dispatch_latency_s.p50, 3)
    assert.equal(r.sources.result_files, 'read')
    const s = JSON.stringify(r)
    for (const bad of ['SECRET-HOST', 'SECRET-USER', '10.9.9.9', dir, tmpdir()]) assert.ok(!s.includes(bad), `output leaks ${bad}`)
    assert.ok(r.remote.by_worker.unknown.completed >= 1, 'a non-alias worker name is reported as unknown')
    // missing results dir: unavailable, jobs from the ledger are unverified
    const none = T.createHandlers({db, now: () => NOW, resultsDir: join(dir, 'missing')}).exec_telemetry({kind: 'owner'}, {})
    assert.equal(none.sources.result_files, 'unavailable'); assert.equal(none.remote.completed, 0)
    // window excludes older jobs
    assert.equal(h.exec_telemetry({kind: 'owner'}, {window_s: 60}).remote.completed, 0)
  } finally { rmSync(dir, {recursive: true, force: true}) }
  assert.equal(OPS.exec_telemetry.auth, 'owner'); assert.notEqual(OPS.exec_telemetry.mutation, true)
  assert.ok(!mcpTools().some(t => t.name === 'exec_telemetry'))
  assert.equal(OPS.exec_telemetry.input.additionalProperties, false)
  validate(OPS.exec_telemetry.input, {window_s: 3600})
  for (const f of [{path: 'x'}, {dir: 'x'}, {window_s: 5}]) assert.throws(() => validate(OPS.exec_telemetry.input, f), {code: 'E_INVALID'})
})

test('ledger table absent: no throw, results still counted', () => {
  const dir = fixtureDir([[1, 'test', OLD(1)]])
  try {
    const r = T.createHandlers({db: new DatabaseSync(':memory:'), now: () => NOW, resultsDir: dir}).exec_telemetry({kind: 'owner'}, {})
    assert.equal(r.remote.completed, 1); assert.equal(r.sources.ledger_rows, 0)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('result files with a UTF-8 byte-order mark (PowerShell-written, as on real workers) are read, not dropped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-exectel-bom-'))
  try {
    const s = 'abcdef012345-0123456789ab', t = Math.floor(Date.now() / 1000)
    mkdirSync(join(dir, s))
    const doc = {id: s, job: 'test', state: 'done', exit: 0, started: new Date((t - 200) * 1000).toISOString(), finished: new Date((t - 1) * 1000).toISOString(),
      peak_mem_mib: {value: 2343.1, measured: true}, wall_s: {value: 198.8, measured: true}}
    writeFileSync(join(dir, s, 'run-test.json'), '\uFEFF' + JSON.stringify(doc))
    const r = T.readResultsDir(dir, {fromS: t - 3600})
    assert.equal(r.entries.length, 1)
    assert.equal(r.entries[0].peak_mem_mib.value, 2343.1)
    assert.equal(r.entries[0].peak_mem_mib.measured, true)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})
