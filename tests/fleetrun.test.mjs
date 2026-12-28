import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {fleetRun, parseTestSummary, checkStatic, checkMemory} from '../lib/fleetrun.mjs'
import * as M from '../lib/mrlan.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'

const DAY = Date.parse('2026-12-23T15:00:00Z'), NIGHT = Date.parse('2026-12-23T05:00:00Z')
const CLOSE = Date.parse('2026-12-24T02:57:00Z')   // 21:57 Detroit, window ends 22:00
const cfg = (over = {}) => ({mrlan: {enabled: true, dispatch: 'manual', job_kinds: ['test', 'smoke'],
  workers: {precision: {allowed_classification: 'L2'}, bessie: {allowed_classification: 'L1'}},
  projects: {alpha: {remote: true, max_classification: 'L1', trusted_job_kinds: ['test', 'smoke']}, locked: {remote: false}, secret: {remote: true, max_classification: 'L3', trusted_job_kinds: ['test']}}, ...over}})
const status = (mem, name = 'precision') => `${name} {\n  Hostname: 'DESKTOP-AAAA111',\n  User: 'fleetuser',\n  AvailableMiB: ${mem},\n  TotalMiB: 57000,\n  LogicalProcessors: 48,\n  CpuLoadPercent: 10,\n  DiskFreeGiB: 100\n}\n`
const PASS = 'ℹ tests 12\nℹ pass 11\nℹ fail 1\nuser fleetuser at 10.1.2.3 host DESKTOP-AAAA111\n'
const SID = '0123456789ab-fedcba987654'

function harness({mem = 40000, probeCode = 0, sendCode = 0, sendOut = `Snapshot ID: ${SID}\n`, runCode = 0, runOut = PASS, projects = [{id: 'alpha', status: 'APPROVED'}], now = DAY, c = cfg()} = {}) {
  const calls = [], ops = []
  const exec = async (file, args) => {
    calls.push(args.slice(1)); const k = args[1]
    if (k === 'status') return {code: probeCode, stdout: status(mem), stderr: ''}
    if (k === 'send') return {code: sendCode, stdout: sendOut, stderr: ''}
    return {code: runCode, stdout: runOut, stderr: ''}
  }
  const callOp = async (name, args) => { ops.push([name, args]); if (name === 'projects') return {projects}; return {ok: true, id: 1} }
  const tick = (() => { let t = now; return () => (t += 1000) })()
  const go = (worker = 'precision', job = 'test') => fleetRun({worker, job, cfg: c, project: {id: 'alpha'}, callOp, exec, fleet: 'fleet.mjs', now: tick, root: '/repo'})
  return {go, calls, ops}
}

test('parseTestSummary reads node:test and TAP counts, null when absent', () => {
  assert.deepEqual(parseTestSummary('x\nℹ tests 12\nℹ pass 11\nℹ fail 1\nℹ cancelled 0'), {tests: 12, pass: 11, fail: 1})
  assert.deepEqual(parseTestSummary('# tests 3\n# pass 3\n# fail 0'), {tests: 3, pass: 3, fail: 0})
  assert.equal(parseTestSummary('no summary here'), null)
  assert.deepEqual(parseTestSummary('ℹ tests 1\nℹ pass 1\nℹ tests 5\nℹ pass 4\nℹ fail 1'), {tests: 5, pass: 4, fail: 1}, 'last occurrence wins')
})

test('refusals: nothing is sent or run', async () => {
  const cases = [
    [{now: NIGHT}, 'scheduled_downtime'],
    [{now: CLOSE}, 'window_closing'],
    [{mem: 4000}, 'insufficient_memory'],
    [{mem: 2048 + 3072 - 1}, 'insufficient_memory'],
    [{mem: 8000}, 'insufficient_memory'],   // above the 2 GiB floor + budget but below 10% of TotalMiB 57000 (5700) + budget
    [{projects: []}, 'project_not_registered'],
    [{projects: [{id: 'alpha', status: 'PENDING'}]}, 'project_not_registered'],
    [{probeCode: 1}, 'telemetry_unavailable'],
    [{c: cfg({enabled: false})}, 'mrlan_disabled'],
    [{c: cfg({dispatch: 'disabled'})}, 'dispatch_disabled'],
  ]
  for (const [o, why] of cases) {
    const h = harness(o), r = await h.go()
    assert.equal(r.ok, false); assert.equal(r.dispatched, false); assert.equal(r.refused, why, why)
    assert.ok(!h.calls.some(c => c[0] === 'send' || c[0] === 'run'), why + ': no dispatch')
    assert.ok(!h.ops.some(o => o[0] === 'compute_job_record'), why + ': no ledger row for a refusal')
  }
  const down = harness({now: NIGHT}); await down.go()
  assert.equal(down.calls.length, 0, 'a worker in scheduled downtime is never contacted')
})

test('unknown memory is a refusal, not zero load', async () => {
  assert.equal(checkMemory({mem_available: null}, 'test').reason, 'memory_unknown')
  assert.equal(checkMemory(null, 'test').reason, 'memory_unknown')
  // an unknown TOTAL is also a refusal: the 10% reserve cannot be computed from it (it was once treated as a 0-sized reserve)
  assert.equal(checkMemory({mem_available: 60000}, 'test').reason, 'memory_unknown')
  // 16 GiB machine: 10% is below the 2 GiB floor, so the floor governs
  assert.equal(checkMemory({mem_total: 16384, mem_available: 5120}, 'test').ok, true)
  assert.equal(checkMemory({mem_total: 16384, mem_available: 5119}, 'test').ok, false)
  assert.equal(checkMemory({mem_total: 16384, mem_available: 2048 + 512}, 'smoke').ok, true)
  assert.equal(checkMemory({mem_total: 16384, mem_available: 6000}, 'test', 4096).ok, false, 'a raised reserve is honored')
  // a large worker: 10% of 57000 MiB (5700) applies through the full fleetRun path, not just the 2 GiB floor
  assert.equal(checkMemory({mem_total: 57000, mem_available: 5700 + 3072 - 1}, 'test').ok, false)
  // 90% ceiling: on a 32 GiB machine the reserve is 10% (3277 MiB), not 2 GiB.
  assert.equal(checkMemory({mem_total: 32768, mem_available: 6348}, 'test').ok, false)
  assert.equal(checkMemory({mem_total: 32768, mem_available: 6349}, 'test').need_mb, 3277 + 3072)
})

test('classification and authorization refusals', () => {
  const base = {worker: 'precision', job: 'test', registered: true, now: Math.floor(DAY / 1000)}
  assert.equal(checkStatic({...base, cfg: cfg(), project: {id: 'alpha'}}).ok, true)
  assert.equal(checkStatic({...base, cfg: cfg(), project: {id: 'locked'}}).reason, 'remote_not_authorized')
  assert.equal(checkStatic({...base, cfg: cfg(), project: {id: 'nobody'}}).reason, 'remote_not_authorized')
  assert.equal(checkStatic({...base, cfg: cfg(), project: {id: 'secret'}}).reason, 'never_remote')
  assert.equal(checkStatic({...base, cfg: cfg({projects: {alpha: {remote: true, max_classification: 'L2', trusted_job_kinds: ['test']}}}), worker: 'bessie', project: {id: 'alpha'}}).reason, 'above_worker_ceiling')
  assert.equal(checkStatic({...base, cfg: cfg(), job: 'build', project: {id: 'alpha'}}).reason, 'job_kind_not_allowed')
  assert.equal(checkStatic({...base, cfg: cfg(), job: 'rm -rf', project: {id: 'alpha'}}).reason, 'invalid_job')
  assert.equal(checkStatic({...base, cfg: cfg(), worker: 'ghost', project: {id: 'alpha'}}).reason, 'unknown_worker')
  assert.equal(checkStatic({...base, cfg: cfg(), worker: 'Bad;Name', project: {id: 'alpha'}}).reason, 'invalid_worker')
})

test('success: send then run, summary parsed, ledger row recorded, output redacted', async () => {
  const h = harness(), r = await h.go()
  assert.deepEqual(h.calls.map(c => c[0]), ['status', 'send', 'run'])
  assert.deepEqual(h.calls[2], ['run', 'precision', SID, 'test'])
  assert.equal(r.ok, true); assert.equal(r.exit_status, 0); assert.equal(r.snapshot, '0123456789ab')
  assert.deepEqual(r.tests, {tests: 12, pass: 11, fail: 1})
  const rec = h.ops.find(o => o[0] === 'compute_job_record')[1]
  assert.equal(rec.worker, 'precision'); assert.equal(rec.job_kind, 'test'); assert.equal(rec.exit_status, 0)
  assert.equal(rec.tests_pass, 11); assert.equal(rec.tests_fail, 1); assert.equal(rec.repo_label, 'alpha'); assert.equal(rec.snapshot_id, SID)
  assert.ok(rec.exec_s > 0 && rec.transfer_s > 0)
  const text = JSON.stringify(r)
  assert.doesNotMatch(text, /10\.1\.2\.3|DESKTOP-AAAA111|fleetuser/)
})

test('job failure is recorded with its exit status and counts', async () => {
  const h = harness({runCode: 1, runOut: 'ℹ tests 4\nℹ pass 1\nℹ fail 3\n'}), r = await h.go()
  assert.equal(r.ok, false); assert.equal(r.dispatched, true); assert.equal(r.exit_status, 1)
  const rec = h.ops.find(o => o[0] === 'compute_job_record')[1]
  assert.equal(rec.exit_status, 1); assert.equal(rec.tests_fail, 3)
})

test('no summary in output: counts are omitted, never zero', async () => {
  const h = harness({runOut: 'smoke ok\n'}), r = await h.go('precision', 'smoke')
  assert.equal(r.ok, true); assert.equal(r.tests, null)
  const rec = h.ops.find(o => o[0] === 'compute_job_record')[1]
  assert.ok(!('tests_pass' in rec) && !('tests_fail' in rec))
})

test('send failure is recorded and run is not attempted', async () => {
  for (const o of [{sendCode: 2, sendOut: 'refused: tracked changes\n'}, {sendOut: 'no id printed\n'}]) {
    const h = harness(o), r = await h.go()
    assert.equal(r.ok, false); assert.equal(r.phase, 'send')
    assert.ok(!h.calls.some(c => c[0] === 'run'))
    assert.notEqual(h.ops.find(x => x[0] === 'compute_job_record')[1].exit_status, 0)
  }
})

test('ledger op is owner-only and off MCP; recordJob stores the row in a migrated DB', () => {
  assert.equal(OPS.compute_job_record.auth, 'owner')
  assert.ok(!mcpTools().some(t => t.name === 'compute_job_record'))
  const db = new DatabaseSync(':memory:'); db.exec(M.MIGRATION_SQL); db.exec(M.MIGRATION_SQL_V5)
  const h = M.createHandlers({db, cfg: {}, now: () => 1})
  assert.equal(h.compute_job_record({}, {worker: 'precision', job_kind: 'test', snapshot_id: SID, exit_status: 0, tests_pass: 5, tests_fail: 0, exec_s: 3}).ok, true)
  assert.equal(M.jobStats(db).tests_pass, 5)
})

test('job output tail keeps the last 50 redacted lines', async () => {
  const runOut = Array.from({length: 60}, (_, i) => `line-${i + 1}`).join('\n')
  const r = await harness({runCode: 1, runOut}).go()
  const lines = r.output_tail.split('\n')
  assert.equal(lines.length, 50)
  assert.equal(lines[0], 'line-11')
  assert.equal(lines.at(-1), 'line-60')
})
