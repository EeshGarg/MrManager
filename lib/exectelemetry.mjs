// Distributed-execution telemetry, honest by construction (read-only; `exec_telemetry`, owner only).
// Remote result files (run-<job>.json, one per snapshot directory) are parsed tolerantly: a field that is absent is `unknown`, never 0.
// Every optional measurement carries a provenance flag: {value, measured:true|false|null}. A measured value comes from the worker wrapper's own
// sampling; an estimate never becomes a measurement. Output never carries a path, host name, user name or IP: workers appear as config aliases.
import {readdirSync, readFileSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {JOB_BUDGET_MB, FLEET_JOBS} from './mrlan.mjs'

export const FIELDS = ['peak_mem_mib', 'peak_cpu_pct', 'wall_s', 'dispatch_latency_s']
const MAX = {peak_mem_mib: 4194304, peak_cpu_pct: 100000, wall_s: 1e7, dispatch_latency_s: 1e7}
export const MAX_RESULT_BYTES = 64 * 1024, MAX_DIRS = 5000
const aliasRe = /^[a-z][a-z0-9-]{0,31}$/, snapRe = /^[0-9a-f]{12}-[0-9a-f]{12}$/i, fileRe = /^run-([a-z][a-z0-9-]{0,31})\.json$/
const UNKNOWN = Object.freeze({value: null, measured: null})
const num = (v, f) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX[f] ? v : null

// One optional field. Accepts {value, measured} or a bare number with a sibling `<field>_measured`. Absent or invalid: unknown (value null, measured null).
// A value without an explicit measured:true is reported measured:false (provenance is never assumed).
export function parseField(raw, f) {
  const o = raw?.[f]
  const isObj = o !== null && typeof o === 'object' && !Array.isArray(o)
  const value = num(isObj ? o.value : o, f)
  if (value === null) return UNKNOWN
  const flag = isObj ? o.measured : raw[`${f}_measured`]
  return {value, measured: flag === true}
}

const ms = v => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null }

// Parses one result document (old or extended format). Never throws. Returns null for a non-object.
export function parseResult(doc) {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return null
  const started = ms(doc.started), finished = ms(doc.finished)
  const r = {state: typeof doc.state === 'string' ? doc.state.slice(0, 16) : null, exit: Number.isInteger(doc.exit) ? doc.exit : null,
    started_s: started === null ? null : Math.floor(started / 1000), finished_s: finished === null ? null : Math.floor(finished / 1000)}
  for (const f of FIELDS) r[f] = parseField(doc, f)
  // wall_s may be derived from the two timestamps; a derived value is never labelled measured.
  if (r.wall_s.value === null && r.started_s !== null && r.finished_s !== null && r.finished_s >= r.started_s) r.wall_s = {value: r.finished_s - r.started_s, measured: false}
  return r
}

// Reads results/<snapshot>/run-<job>.json files (read-only; the .log files are never opened). Returns {available, entries:[{snap, job_kind, ...parsed}]}.
export function readResultsDir(dir, {fromS = 0} = {}) {
  if (!dir) return {available: false, entries: []}
  let snaps
  try { snaps = readdirSync(dir) } catch { return {available: false, entries: []} }
  const entries = []
  // newest by mtime (readdir order is alphabetical and would drop the newest results)
  const mt = n => { try { return statSync(join(dir, n)).mtimeMs } catch { return 0 } }
  const newest = snaps.filter(n => snapRe.test(n)).map(n => [n, mt(n)]).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).slice(-MAX_DIRS).map(x => x[0])
  for (const s of newest) {
    let files
    try { files = readdirSync(join(dir, s)) } catch { continue }
    for (const fn of files) {
      const m = fileRe.exec(fn)
      if (!m || !FLEET_JOBS.includes(m[1])) continue
      try {
        const p = join(dir, s, fn), st = statSync(p)
        if (st.size > MAX_RESULT_BYTES || st.mtimeMs / 1000 < fromS - 86400) continue
        // Worker result files are written by PowerShell, which prefixes a UTF-8 byte-order mark that JSON.parse rejects.
        const r = parseResult(JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')))
        if (r) entries.push({snap: s.slice(0, 12).toLowerCase(), job_kind: m[1], ...r})
      } catch { /* unreadable or malformed result: no evidence */ }
    }
  }
  return {available: true, entries}
}

// Joins result files with ledger rows (compute_jobs: worker alias, job_kind, snapshot_prefix, exit_status, finished) on (snapshot prefix, job kind).
// A remote job is COMPLETED only with execution evidence: an exit code and a result file in a final state (and, when both sources report one, the same exit code).
export function joinRemote({results = [], ledger = []}) {
  const jobs = new Map(), key = (p, k) => `${p}:${k}`
  for (const r of results) jobs.set(key(r.snap, r.job_kind), {job_kind: r.job_kind, result: r})
  let n = 0
  for (const l of ledger) {
    const k = l.snapshot_prefix ? key(String(l.snapshot_prefix).slice(0, 12).toLowerCase(), l.job_kind) : `ledger:${n++}`
    const j = jobs.get(k) ?? {job_kind: l.job_kind, result: null}
    j.ledger = l
    jobs.set(k, j)
  }
  return [...jobs.values()].map(j => {
    const {result: r, ledger: l} = j, worker = aliasRe.test(l?.worker ?? '') ? l.worker : 'unknown'
    const exit = r?.exit ?? null, finished_s = r?.finished_s ?? (Number.isFinite(l?.finished) && l.finished > 0 ? l.finished : null)
    let reason = null
    if (!r) reason = 'no_result_file'
    else if (exit === null) reason = 'no_exit_code'
    else if (r.state !== 'done') reason = 'not_final'
    else if (Number.isInteger(l?.exit_status) && l.exit_status !== exit) reason = 'exit_mismatch'
    return {worker, job_kind: j.job_kind, finished_s, exit, verified: reason === null, unverified_reason: reason,
      peak_mem_mib: r?.peak_mem_mib ?? UNKNOWN, peak_cpu_pct: r?.peak_cpu_pct ?? UNKNOWN, wall_s: r?.wall_s ?? UNKNOWN, dispatch_latency_s: r?.dispatch_latency_s ?? UNKNOWN}
  })
}

// Nearest-rank percentile; null for an empty sample (never 0).
export function percentile(values, p) {
  const v = values.filter(x => Number.isFinite(x)).sort((a, b) => a - b)
  return v.length ? v[Math.min(v.length - 1, Math.max(0, Math.ceil(p / 100 * v.length) - 1))] : null
}
const r2 = x => x === null ? null : Math.round(x * 100) / 100
const dist = values => ({n: values.length, p50: r2(percentile(values, 50)), p95: r2(percentile(values, 95))})

// Pure aggregator. jobs: joinRemote() output. local: optional [{ok, finished_s}] (null when local jobs are not recorded: reported unknown).
// estimates: job_kind -> MiB (default: the dispatcher's per-kind budget). A completed remote job lands in exactly one memory bucket:
// measured (it carries a measured peak_mem_mib) or estimated (everything else); the two are never added together.
// local counts cover only runs made through `mr local-run`; anything else run on the coordinator is not seen, so 0 never means 'no local work'
export const LOCAL_BASIS = 'recorded mr local-run runs only; other local runs are not seen'
export function aggregate({jobs = [], local = null, window, estimates = JOB_BUDGET_MB} = {}) {
  const from = window?.from_s ?? 0, to = window?.to_s ?? Infinity
  const inWin = x => x.finished_s !== null && x.finished_s >= from && x.finished_s <= to
  const remote = jobs.filter(inWin), undated = jobs.filter(x => x.finished_s === null).length
  const done = remote.filter(j => j.verified), unverified = remote.filter(j => !j.verified)
  const reasons = {}
  for (const j of unverified) reasons[j.unverified_reason] = (reasons[j.unverified_reason] ?? 0) + 1
  const meas = [], est = []
  for (const j of done) {
    if (j.peak_mem_mib?.measured === true) meas.push(j.peak_mem_mib.value)
    else if (Number.isFinite(estimates[j.job_kind])) est.push(estimates[j.job_kind])
  }
  const bucket = a => ({jobs: a.length, sum_mib: a.reduce((s, x) => s + x, 0), max_mib: a.length ? Math.max(...a) : null})
  const lat = done.filter(j => j.dispatch_latency_s?.measured === true).map(j => j.dispatch_latency_s.value)
  const byWorker = Object.create(null)   // worker aliases like 'constructor' must not hit Object.prototype
  for (const j of remote) {
    const w = byWorker[j.worker] ??= {completed: 0, pass: 0, fail: 0, unverified: 0}
    if (!j.verified) w.unverified++
    else { w.completed++; if (j.exit === 0) w.pass++; else w.fail++ }
  }
  const lj = local === null ? null : local.filter(inWin)
  const pick = f => done.filter(j => j[f]?.measured === true).map(j => j[f].value)   // an absent figure is unmeasured, never a crash
  return {
    window: {from_s: from, to_s: Number.isFinite(to) ? to : null},
    local: lj === null ? {jobs: null, note: 'local jobs are not recorded; unknown, not zero'} : {jobs: lj.length, pass: lj.filter(j => j.ok).length, fail: lj.filter(j => !j.ok).length, basis: LOCAL_BASIS},
    remote: {completed: done.length, pass: done.filter(j => j.exit === 0).length, fail: done.filter(j => j.exit !== 0).length, unverified: unverified.length,
      unverified_reasons: reasons, undated_excluded: undated, by_worker: Object.fromEntries(Object.entries(byWorker))},
    dispatch_latency_s: {...dist(lat), basis: 'measured queued-to-started only', unmeasured_jobs: done.length - lat.length},
    wall_s: {...dist(pick('wall_s')), basis: 'measured only', unmeasured_jobs: done.length - pick('wall_s').length},
    peak_cpu_pct: {...dist(pick('peak_cpu_pct')), basis: 'measured only', unmeasured_jobs: done.length - pick('peak_cpu_pct').length},
    coordinator_memory_avoided: {measured_mib: bucket(meas), estimated_mib: bucket(est), note: 'two separate buckets from different sources; never added together. Estimates come from per-kind job budgets, not measurements.'},
  }
}

// ---- op ----
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
export const OPS_FRAGMENT = {
  exec_telemetry: {auth: 'owner', desc: 'Owner only (never on MCP): read-only distributed-execution telemetry over a window. Local vs remote job counts, pass/fail, dispatch latency p50/p95 and coordinator memory avoided as separate measured and estimated buckets. A remote job counts as completed only with an exit code and a result file; otherwise it is unverified. Unknown measurements are null, never 0. Workers appear as aliases only.',
    input: obj({window_s: {type: 'integer', minimum: 60, maximum: 2592000}})},
}

// Jobs run by `mr local-run` (worker alias 'local'): null (unknown) when the ledger is unreadable, never an invented zero.
export function localJobs(db, from, to) {
  try { return db.prepare("SELECT exit_status,finished FROM compute_jobs WHERE worker='local' AND finished IS NOT NULL AND finished >= ? AND finished <= ?").all(from, to).map(r => ({ok: r.exit_status === 0, finished_s: r.finished})) } catch { return null }
}

const defaultDir = () => process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'MrManager', 'LAN', 'results') : null

export function createHandlers({db, now = () => Math.floor(Date.now() / 1000), resultsDir = defaultDir, local = (from, to) => localJobs(db, from, to)}) {
  return {
    exec_telemetry(ctx, a = {}) {
      const t = now(), w = a.window_s ?? 86400, from_s = t - w
      const dir = typeof resultsDir === 'function' ? resultsDir() : resultsDir
      const res = readResultsDir(dir, {fromS: from_s})
      let ledger = []
      try { ledger = db.prepare('SELECT worker,job_kind,snapshot_prefix,exit_status,finished FROM compute_jobs WHERE worker<>\'local\' AND COALESCE(finished,0) >= ?').all(from_s) } catch { /* no ledger table */ }
      const out = aggregate({jobs: joinRemote({results: res.entries, ledger}), local: local(from_s, t), window: {from_s, to_s: t}})
      return {...out, sources: {result_files: res.available ? 'read' : 'unavailable', ledger_rows: ledger.length}}
    },
  }
}
