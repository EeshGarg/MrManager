// `mr local-run`: run one program on THIS machine with evidence. CLI only, owner authenticated, never on MCP and never an HTTP op that runs anything.
// The child is started by the CLI process (spawn, argument array, shell:false). The daemon only receives the outcome record (`local_job_record`)
// and a read-only memory-reserve reading (`local_run_gate`). Nothing here is an agent surface.
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {resolve, extname} from 'node:path'
import {FLEET_JOBS, JOB_BUDGET_MB, LOCAL_WORKER, recordJob} from './mrlan.mjs'

const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
export const LABEL_RE = /^[a-zA-Z0-9_-]{1,64}$/

export const OPS_FRAGMENT = {
  local_run_gate: {auth: 'owner', desc: 'Owner only (never on MCP): read-only coordinator memory reading for `mr local-run`: the current max_used_pct (70 normally, 90 only when every worker is verified full) and this machine\'s measured memory. Runs nothing.', input: obj()},
  local_job_record: {auth: 'owner', mutation: true, desc: 'Owner only (never on MCP): append one local-run evidence row (worker alias `local`) to the compute_jobs ledger. Evidence only; executes nothing. Local rows are excluded from remote counts.',
    input: obj({job_kind: {type: 'string', maxLength: 32, enum: FLEET_JOBS}, repo_label: {type: 'string', maxLength: 64, pattern: '^[a-zA-Z0-9_-]{1,64}$'},
      started: I(0, 1e12), finished: I(0, 1e12), exec_s: {type: 'number', minimum: 0, maximum: 1e7}, exit_status: I(-1e6, 1e6)}, ['job_kind', 'started', 'finished', 'exit_status'])},
}

// gate: () => {max_used_pct, reason, mem_total_mib, mem_free_mib} measured on the daemon's machine
export function createHandlers({db, gate}) {
  return {
    local_run_gate() { return gate() },
    local_job_record(ctx, a) { return recordJob(db, {...a, worker: LOCAL_WORKER, queued: a.started}) },
  }
}

// Opaque default label: first 12 hex of sha256 of the resolved root. Never a path.
export const defaultLabel = root => createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12)

// Pure memory gate. reading: {max_used_pct, mem_total_mib, mem_free_mib, reason?}. Refuses when the machine would pass max_used_pct after
// the job kind's memory budget (the same JOB_BUDGET_MB the remote dispatcher uses; a budget, not a measurement). Unknown memory is a refusal.
export function memoryGate(reading, kind) {
  const total = reading?.mem_total_mib, free = reading?.mem_free_mib, max = reading?.max_used_pct
  if (![total, free, max].every(Number.isFinite) || total <= 0) return {ok: false, reason: 'memory_unknown', detail: 'memory reading unavailable; unknown is not capacity'}
  const budget = JOB_BUDGET_MB[kind] ?? 3072, used = total - free
  const used_pct = Math.round(used / total * 1000) / 10, projected_pct = Math.round((used + budget) / total * 1000) / 10
  const base = {used_pct, projected_pct, max_used_pct: max, budget_mib: budget, basis: reading.reason ?? null}
  return projected_pct > max ? {ok: false, reason: 'coordinator_memory_limit', detail: `starting a ${kind} job (budget ${budget} MiB) would put memory at ${projected_pct}% used, above the ${max}% limit (now ${used_pct}%)`, ...base} : {ok: true, ...base}
}

// ---- spawn plan (no shell) ----
// Node >= 22 refuses to spawn .cmd/.bat directly (EINVAL). On Windows those are run as: cmd.exe /d /s /c "<program> <args>" with
// windowsVerbatimArguments, and ONLY when every token is free of cmd metacharacters; otherwise the run is refused. The user must name
// the file explicitly (npm.cmd, not npm). Everything else is spawned directly with shell:false so arguments are passed literally.
const CMD_UNSAFE = /[&|<>^%!"'`\r\n\0;()]/
export function spawnPlan(program, args, {platform = process.platform, comspec = process.env.ComSpec || 'cmd.exe'} = {}) {
  if (typeof program !== 'string' || !program) return {ok: false, reason: 'no_program'}
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string' || a.includes('\0'))) return {ok: false, reason: 'invalid_args'}
  if (platform === 'win32' && /^\.(cmd|bat)$/i.test(extname(program))) {
    const toks = [program, ...args]
    if (toks.some(t => CMD_UNSAFE.test(t))) return {ok: false, reason: 'unsafe_cmd_argument', detail: 'a .cmd/.bat run goes through cmd.exe, so no argument may contain & | < > ^ % ! " \' ` ; ( ) or a line break; run the underlying program directly instead'}
    const q = t => (t === '' || /[\s]/.test(t)) ? `"${t}"` : t
    return {ok: true, shell: false, file: comspec, args: ['/d', '/s', '/c', `"${toks.map(q).join(' ')}"`], options: {windowsVerbatimArguments: true}, via: 'cmd.exe'}
  }
  return {ok: true, shell: false, file: program, args, options: {}, via: 'direct'}
}

// deps: {callOp(name,args), gate: async () => reading, now(): epoch ms, spawnFn, mono(): ms}. Never throws for a refusal or a child failure.
export async function localRun({kind = 'check', root = '.', label, program, args = [], callOp, gate, now = Date.now, mono = () => performance.now(), spawnFn = spawn, platform = process.platform}) {
  if (!FLEET_JOBS.includes(kind)) return {ok: false, refused: 'invalid_kind', detail: `kind must be one of ${FLEET_JOBS.join(', ')}`, exit: 2}
  if (label != null && !LABEL_RE.test(String(label))) return {ok: false, refused: 'invalid_label', detail: 'label must match [a-zA-Z0-9_-]{1,64}', exit: 2}
  const repo_label = label == null ? defaultLabel(root) : String(label)
  const plan = spawnPlan(program, args, {platform})
  if (!plan.ok) return {ok: false, refused: plan.reason, ...(plan.detail ? {detail: plan.detail} : {}), exit: 2}
  let reading = null
  try { reading = await gate() } catch { reading = null }
  const g = memoryGate(reading, kind)
  if (!g.ok) return {ok: false, refused: g.reason, detail: g.detail, gate: g, exit: 3}
  const started = Math.floor(now() / 1000), t0 = mono()
  const res = await new Promise(done => {
    let child
    try { child = spawnFn(plan.file, plan.args, {...plan.options, cwd: resolve(root), stdio: 'inherit', shell: false}) } catch (e) { return done({spawn_error: String(e?.code ?? 'spawn_failed')}) }
    child.once('error', e => done({spawn_error: String(e?.code ?? 'spawn_failed')}))
    child.once('close', (code, signal) => done({code, signal}))
  })
  const wall_s = Math.round((mono() - t0)) / 1000, finished = Math.floor(now() / 1000)
  // A program that never started is not a job run: nothing is recorded (no fabricated evidence).
  if (res.spawn_error) return {ok: false, refused: 'spawn_failed', detail: res.spawn_error, exit: 127}
  const exit_status = Number.isInteger(res.code) ? res.code : -1   // -1: ended by a signal, no exit code
  const out = {ok: exit_status === 0, kind, repo_label, started_s: started, finished_s: Math.max(finished, started), wall_s, exit_status, ...(res.signal ? {signal: res.signal} : {}),
    peak_mem_mib: {value: null, measured: false}, gate: g, exit: exit_status === 0 ? 0 : (exit_status > 0 && exit_status < 256 ? exit_status : 1)}
  try {
    const r = await callOp('local_job_record', {job_kind: kind, repo_label, started, finished: out.finished_s, exec_s: wall_s, exit_status})
    out.recorded = r?.ok === true ? {ok: true, id: r.id} : {ok: false, reason: String(r?.reason ?? 'record_failed')}
  } catch (e) { out.recorded = {ok: false, reason: String(e?.code ?? 'daemon_unreachable')} }
  return out
}
