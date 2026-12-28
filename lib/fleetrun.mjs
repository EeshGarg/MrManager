// Owner-side remote job runner: `mr fleet-run --worker W --root REPO --job KIND` (CLI only; never on MCP, never an agent surface).
// Gates first (AGENTS.md section 10: capacity, storage routing, classification), then `fleet.mjs send` and `fleet.mjs run`, then one ledger row.
// Only fixed argument shapes are ever executed: node <fleet> status|send|run. No IP, host name, user name, token or path is printed (redact()).
import {execFile} from 'node:child_process'
import {normalizeConfig, withExceptions, availabilityC, scheduleGate, FLEET_JOBS, RESERVE_MB, RESERVE_FRACTION, JOB_BUDGET_MB, CLASSES, DEFAULT_EST_MIN} from './mrlan.mjs'
import {parseFleetStatus, redact, fleetPath} from './fleetmonitor.mjs'

export const SEND_TIMEOUT_MS = 10 * 60000, RUN_TIMEOUT_MS = 60 * 60000, PROBE_TIMEOUT_MS = 90000
const nameRe = /^[a-z][a-z0-9-]{0,31}$/
const cn = c => CLASSES.indexOf(c)
const SNAP_RE = /Snapshot ID:\s*([0-9a-f]{12}-[0-9a-f]{12})\b/i

// Default executor: resolves (never rejects) with {code, stdout, stderr}; a timeout or spawn failure has a non-zero/-1 code.
export const realExec = (file, args, opts = {}) => new Promise(res => execFile(file, args, {windowsHide: true, maxBuffer: 8 << 20, ...opts}, (e, stdout, stderr) =>
  res({code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), timedOut: !!e?.killed})))

// node:test prints `ℹ tests N` / `ℹ pass N` / `ℹ fail N`; TAP prints `# tests N`. The last occurrence wins. Null when absent (never zero).
export function parseTestSummary(text) {
  const t = String(text ?? ''), pick = k => { let v = null; for (const m of t.matchAll(new RegExp(`^\\s*(?:ℹ|#)\\s+${k}\\s+(\\d+)\\s*$`, 'gm'))) v = Number(m[1]); return v }
  const tests = pick('tests'), pass = pick('pass'), fail = pick('fail')
  return tests === null && pass === null && fail === null ? null : {tests, pass, fail}
}

// Pure admission gate. Returns {ok:true} or {ok:false, reason, detail}. Reasons are closed codes; nothing identifying is placed in detail.
// exceptions: active dated worker exceptions (epoch seconds, see mrlan.withExceptions); estMin: expected job minutes (ledger median) for the stop-margin gate.
export function checkStatic({cfg, worker, job, project, registered, now, exceptions = [], estMin = DEFAULT_EST_MIN}) {
  const refuse = (reason, detail) => ({ok: false, reason, detail})
  if (!nameRe.test(worker || '')) return refuse('invalid_worker')
  if (!FLEET_JOBS.includes(job)) return refuse('invalid_job', `job must be one of ${FLEET_JOBS.join(', ')}`)
  const c = normalizeConfig(cfg)
  if (!c.enabled) return refuse('mrlan_disabled')
  if (c.dispatch === 'disabled') return refuse('dispatch_disabled', c.auto_refused ? 'dispatch auto refused: mrlan.verified is not true' : undefined)
  if (!registered) return refuse('project_not_registered')
  const w = c.workers[worker]
  if (!w) return refuse('unknown_worker')
  const p = c.projects[project.id]
  if (!p?.remote) return refuse('remote_not_authorized')
  if (cn(p.max_classification) >= 3) return refuse('never_remote', 'L3 and L4 never run remotely')
  if (cn(p.max_classification) > cn(w.allowed_classification)) return refuse('above_worker_ceiling')
  if (!c.job_kinds.includes(job) || !p.trusted_job_kinds.includes(job)) return refuse('job_kind_not_allowed')
  const g = scheduleGate(availabilityC(withExceptions(c, exceptions), worker, now), now, estMin)
  if (g) return refuse(g, g === 'window_closing' ? 'inside the 5 minute stop margin' : 'outside the worker schedule window')
  return {ok: true, config: c, worker_cfg: w}
}

// Capacity from a parsed `status` snapshot (parseStatus shape). Unknown memory is a refusal, never zero load or free.
export function checkMemory(snap, job, reserveMb = RESERVE_MB) {
  if (!snap || snap.mem_available == null) return {ok: false, reason: 'memory_unknown', detail: 'worker telemetry did not report available memory'}
  // the 10% reserve needs the total: an unknown total is a refusal, never a 0-sized reserve
  if (snap.mem_total == null) return {ok: false, reason: 'memory_unknown', detail: 'worker telemetry did not report total memory'}
  const need = Math.max(RESERVE_MB, reserveMb, Math.ceil(snap.mem_total * RESERVE_FRACTION)) + (JOB_BUDGET_MB[job] ?? 3072)
  return snap.mem_available >= need ? {ok: true, need_mb: need} : {ok: false, reason: 'insufficient_memory', detail: `need ${need} MiB free (reserve of max(2 GiB, 10% of RAM) + job budget), have ${Math.floor(snap.mem_available)} MiB`}
}

// Identity values the status probe reports (user, host) are scrubbed from free text too; redact() alone only catches keyed or recognizable forms.
const identities = text => [...String(text).matchAll(/\b(?:User(?:name)?|Host(?:name)?|Computer(?:Name)?):\s*['"]([^'"]{2,})['"]/gi)].map(m => m[1])
const scrub = (s, ids) => ids.reduce((t, id) => t.split(id).join('[redacted]'), String(s))
export const TAIL_LINES = 50   // redacted output lines kept from a job; the scheduler diagnosis item is built from this tail
const tail = (s, ids = [], n = TAIL_LINES) => redact(scrub(String(s).split(/\r?\n/).filter(Boolean).slice(-n).join('\n'), ids))

// deps: {cfg, project:{id}, callOp(name,args), exec, fleet, now(): epoch ms}. Returns a result object; never throws for a refusal or job failure.
export async function fleetRun({worker, job, cfg, project, callOp, exec = realExec, fleet = fleetPath(), now = Date.now, root, exceptions = [], estMin = DEFAULT_EST_MIN}) {
  const out = res => ({worker, job, ...res})
  const sec = Math.floor(now() / 1000)
  const refused = r => out({ok: false, dispatched: false, refused: r.reason, ...(r.detail ? {detail: r.detail} : {})})
  // Registration is checked in the daemon (owner view): the repository must be an APPROVED project.
  let registered = false
  try { registered = (await callOp('projects'))?.projects?.some(p => p.id === project?.id && p.status === 'APPROVED') === true } catch { registered = false }
  const s = checkStatic({cfg, worker, job, project: project ?? {}, registered, now: sec, exceptions, estMin})
  if (!s.ok) return refused(s)
  const c = normalizeConfig(cfg)
  const fleetFile = fleet ?? c.fleet
  if (!fleetFile) return refused({reason: 'fleet_not_found'})
  // Capacity: one status probe, only after the schedule gate passed (a worker in downtime is never contacted).
  const probe = await exec(process.execPath, [fleetFile, 'status', worker], {timeout: PROBE_TIMEOUT_MS})
  if (probe.code !== 0) return refused({reason: 'telemetry_unavailable', detail: 'status probe failed'})
  const ids = identities(probe.stdout)
  const parsed = parseFleetStatus(probe.stdout)[worker]
  const snap = parsed ? {mem_available: parsed.mem_available, mem_total: parsed.mem_total ?? null} : null
  const m = checkMemory(snap, job, s.worker_cfg.reserve_mem_mb)
  if (!m.ok) return refused(m)

  // send (committed HEAD snapshot; fleet refuses tracked changes)
  const t0 = now()
  const sent = await exec(process.execPath, [fleetFile, 'send', worker, root], {timeout: SEND_TIMEOUT_MS})
  const transfer_s = (now() - t0) / 1000
  const snapId = SNAP_RE.exec(sent.stdout + '\n' + sent.stderr)?.[1] ?? null
  const base = {worker, job_kind: job, repo_label: project.id, queued: Math.floor(t0 / 1000), started: Math.floor(t0 / 1000), transfer_s}
  const record = async rec => { try { return await callOp('compute_job_record', rec) } catch (e) { return {ok: false, reason: String(e?.code ?? 'record_failed')} } }
  if (sent.code !== 0 || !snapId) {
    const exit_status = sent.code !== 0 ? sent.code : -1
    const recorded = await record({...base, finished: Math.floor(now() / 1000), exit_status})
    return out({ok: false, dispatched: true, phase: 'send', exit_status, transfer_s, recorded, output_tail: tail(sent.stdout + '\n' + sent.stderr, ids)})
  }
  // run
  const t1 = now()
  const ran = await exec(process.execPath, [fleetFile, 'run', worker, snapId, job], {timeout: RUN_TIMEOUT_MS})
  const t2 = now(), exec_s = (t2 - t1) / 1000
  const text = ran.stdout + '\n' + ran.stderr, sum = parseTestSummary(text)
  const rec = {...base, snapshot_id: snapId, finished: Math.floor(t2 / 1000), exec_s, exit_status: ran.code,
    ...(sum?.pass != null ? {tests_pass: sum.pass} : {}), ...(sum?.fail != null ? {tests_fail: sum.fail} : {})}
  const recorded = await record(rec)
  return out({ok: ran.code === 0, dispatched: true, phase: 'run', snapshot: snapId.slice(0, 12), exit_status: ran.code, timed_out: ran.timedOut === true || undefined, transfer_s, exec_s,
    tests: sum, recorded, output_tail: tail(text, ids)})
}
