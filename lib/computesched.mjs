// Deterministic compute scheduler (MrLAN automatic dispatch). No model calls: a pure policy step runs on the daemon tick.
// Default OFF (owner op compute_autodispatch) and per project opt-in (mrlan.projects.<id>.auto_dispatch + remote). It only ever runs the existing
// lib/fleetrun.mjs path (gates, send, run, ledger row); it never accepts a path, command or host from a caller. The repository root is read
// from the registered project, daemon-side. Unknown telemetry is not capacity. It never wakes a worker outside its window.
import {freemem as osFreemem, totalmem as osTotalmem} from 'node:os'
import {execFile} from 'node:child_process'
import {coded} from './schema.mjs'
import {scrub} from './channel.mjs'
import {fleetRun, realExec} from './fleetrun.mjs'
import * as M from './mrlan.mjs'
import * as W from './workqueue.mjs'
import {reserveFor} from './leases.mjs'
import {TIER_WQ_FLOOR} from './tiers.mjs'

export const STATES = ['queued', 'dispatching', 'running', 'done', 'failed', 'cancelled']
const ACTIVE = "('queued','dispatching','running')"
export const MAX_ACTIVE_PER_PROJECT = 100
export const MAX_ATTEMPTS = 5
// Job kinds with a bounded, short run. A worker on a time-window schedule (not always-on) only receives these.
export const BOUNDED_JOBS = ['smoke', 'demo', 'check', 'validate', 'test']
export const REFUSAL_RETRY_S = 120                  // a transient gate refusal is retried after this long, without using an attempt
export const BACKOFF_BASE_S = 60, BACKOFF_MAX_S = 3600
// Closed codes only: never free text from a worker.
const PERMANENT = new Set(['invalid_worker', 'invalid_job', 'mrlan_disabled', 'dispatch_disabled', 'project_not_registered', 'unknown_worker', 'remote_not_authorized',
  'never_remote', 'above_worker_ceiling', 'job_kind_not_allowed', 'fleet_not_found'])

export const MIGRATION_SQL = `CREATE TABLE compute_queue(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, repo_ref TEXT NOT NULL, job_kind TEXT NOT NULL,
     priority INTEGER NOT NULL DEFAULT 3, state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','dispatching','running','done','failed','cancelled')),
     attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, not_before INTEGER NOT NULL DEFAULT 0, worker TEXT, snapshot_id TEXT,
     created INTEGER NOT NULL, updated INTEGER NOT NULL, last_error TEXT, drain INTEGER NOT NULL DEFAULT 0, avoid_worker TEXT);
   CREATE INDEX compute_queue_ready ON compute_queue(state, priority, id);
   CREATE INDEX compute_queue_project ON compute_queue(project, state);
   CREATE TABLE compute_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);`

const S = (extra = {}) => ({type: 'string', maxLength: 256, ...extra})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
export const OPS_FRAGMENT = {
  compute_enqueue: {auth: 'project', mutation: true, desc: 'Queue a remote job for this project (repo_ref is an opaque label; the repository is resolved by the daemon from the registered project). job_kind must be in the project\'s trusted_job_kinds. Priority 0 is highest. Queues only: dispatch needs the owner switch and the project\'s auto_dispatch opt-in.',
    input: obj({repo_ref: S({maxLength: 64, pattern: '^[a-zA-Z0-9_.@-]{1,64}$'}), job_kind: S({maxLength: 32, pattern: '^[a-z][a-z0-9-]{0,31}$'}), priority: I(0, 5), max_attempts: I(1, MAX_ATTEMPTS)}, ['repo_ref', 'job_kind'])},
  compute_queue_list: {auth: 'any', desc: 'Own compute queue items (the owner sees all). Read-only.', input: obj({state: S({enum: STATES}), limit: I(1, 200)})},
  compute_cancel: {auth: 'project', mutation: true, desc: 'Cancel an own queued or in-flight compute queue item (an in-flight remote run is not killed; its result is only recorded in the ledger)', input: obj({id: I(1, 1e12)}, ['id'])},
  compute_autodispatch: {auth: 'owner', mutation: true, desc: 'Owner only (never on MCP): enable or disable automatic dispatch of queued compute jobs (default off); omit enabled to read the state.', input: obj({enabled: {type: 'boolean'}})},
}

const err = coded
const row = (db, sql, ...a) => db.prepare(sql).get(...a)
const rows = (db, sql, ...a) => db.prepare(sql).all(...a)
const cn = c => M.CLASSES.indexOf(c)
const repoRe = /^[a-zA-Z0-9_.@-]{1,64}$/, kindRe = /^[a-z][a-z0-9-]{0,31}$/

const view = (r, owner) => ({id: r.id, ...(owner ? {project: r.project} : {}), repo_ref: r.repo_ref, job_kind: r.job_kind, priority: r.priority, state: r.state, attempts: r.attempts,
  max_attempts: r.max_attempts, not_before: r.not_before, worker: r.worker, snapshot_id: r.snapshot_id, created: r.created, updated: r.updated, last_error: r.last_error, drain: r.drain === 1})

// Failing test names from a (redacted, tail-only) job output. node:test prints `✖ name (1.2ms)`, TAP prints `not ok N - name`. Sanitized, bounded.
export function failingTests(text) {
  const names = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:✖|×)\s+(.+?)\s*$/.exec(line) ?? /^\s*not ok\s+\d+\s*-?\s*(.+?)\s*$/.exec(line)
    if (!m) continue
    const n = scrub(m[1].replace(/\s*\(\d[\d.]*\s*m?s\)\s*$/, '')).replace(/[^\w .:/()#-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80)
    if (n.length >= 2 && !/^failing tests:?$/i.test(n) && !names.includes(n)) names.push(n)
    if (names.length >= 8) break
  }
  return names
}

// Network readiness (opt-in mrlan.network_gate, default off): Rapid Auto VPN's `python -m ravpn ready` exits 0 when network-sensitive jobs may
// run. It only looks and never connects a VPN. Any other exit, a timeout or an error is "unknown", which means wait.
// Compute is scarce, so the probe is lazy: the scheduler asks only when the gate is on and work is waiting, at most one check runs at a time,
// and a result is reused for NETWORK_RECHECK_S. A result older than NETWORK_STALE_S is not trusted.
export const NETWORK_RECHECK_S = 60, NETWORK_STALE_S = 180, NETWORK_PROBE_TIMEOUT_MS = 10000
const ravpnReady = python => new Promise(resolve => {
  try {
    execFile(python, ['-m', 'ravpn', 'ready'], {timeout: NETWORK_PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024},
      e => resolve(!e ? 0 : typeof e.code === 'number' ? e.code : -1))
  } catch { resolve(-1) }
})
// Returns () => true | false | null (null: no fresh result yet). It never blocks: a check runs in the background.
export function createNetworkProbe({now, python = () => 'python', run = ravpnReady}) {
  let ready = null, at = -Infinity, running = false
  return () => {
    const t = now()
    if (!running && t - at >= NETWORK_RECHECK_S) {
      running = true
      Promise.resolve().then(() => run(python())).then(code => { ready = code === 0 }, () => { ready = null })
        .finally(() => { at = now(); running = false })
    }
    return t - at <= NETWORK_STALE_S ? ready : null
  }
}

// deps: {db, cfg, now(): epoch s, exec, freemem(): bytes, callOp(name,args): owner-level, audit?, networkReady?(): true|false|null}
export function createScheduler({db, cfg, now, exec = realExec, freemem = osFreemem, totalmem = osTotalmem, tierOf = () => 'standard', callOp, audit = () => {}, networkReady}) {
  const netReady = networkReady ?? createNetworkProbe({now, python: () => M.normalizeConfig(cfg).network_gate_python ?? 'python'})
  const inflight = new Map(), pending = new Set()   // worker -> item id; promises (for idle())
  const flag = () => row(db, "SELECT value FROM compute_settings WHERE key='autodispatch'")?.value === '1'
  const setFlag = on => db.prepare("INSERT INTO compute_settings(key,value) VALUES('autodispatch',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(on ? '1' : '0')
  const upd = (id, patch) => { const ks = Object.keys(patch); db.prepare(`UPDATE compute_queue SET ${ks.map(k => k + '=?').join(', ')} WHERE id=?`).run(...ks.map(k => patch[k]), id) }
  // Reconnection recovery: anything a previous daemon process left in flight is returned to the queue shortly (attempt already counted).
  const t0 = now()
  db.prepare("UPDATE compute_queue SET state='queued', worker=NULL, not_before=?, last_error='interrupted', updated=? WHERE state IN ('dispatching','running')").run(t0 + 30, t0)

  function diagnose(item, res, t) {
    const snap = res.snapshot ?? 'unknown-snapshot', objective = `Diagnose failing ${item.job_kind} on ${snap}`
    if (row(db, 'SELECT 1 x FROM work_items WHERE project=? AND objective=?', item.project, objective)) return {deduped: true}
    const p = M.normalizeConfig(cfg).projects[item.project]
    const names = failingTests(res.output_tail)
    try {
      W.enqueue(db, {project: item.project, now: t, repo_ref: item.repo_ref, objective, required_capability: 'model:strong', priority: Math.min(2, item.priority), classification: p?.max_classification ?? 'L1', floor: TIER_WQ_FLOOR[tierOf(item.project)],
        evidence: [`${item.job_kind} failed: ${res.tests?.fail ?? '?'} failing, ${res.tests?.pass ?? '?'} passing`, ...names.map(n => `failing: ${n}`)].slice(0, W.LIMITS.evidence),
        remaining_steps: ['Reproduce on the named snapshot', 'Find the root cause', 'Fix and re-queue the job']})
      return {enqueued: true}
    } catch { return {enqueued: false} }
  }

  // Outcome of one fleetRun result, applied only if the item is still the same in-flight dispatch (cancelled or re-queued items are left alone).
  function settle(item, worker, res, t) {
    const cur = row(db, 'SELECT * FROM compute_queue WHERE id=?', item.id)
    if (!cur || cur.worker !== worker || !['dispatching', 'running'].includes(cur.state)) return 'ignored'
    const retry = (why, penalty) => {   // transient: backoff by attempts used, reconnect later
      const drained = cur.drain === 1
      if (!drained && cur.attempts >= cur.max_attempts) { upd(cur.id, {state: 'failed', last_error: 'transient_exhausted', updated: t}); return 'failed' }
      const wait = drained ? 0 : Math.min(BACKOFF_MAX_S, BACKOFF_BASE_S * 2 ** Math.max(0, cur.attempts - 1))
      upd(cur.id, {state: 'queued', worker: null, drain: 0, last_error: why, not_before: t + wait, attempts: penalty && !drained ? cur.attempts : Math.max(0, cur.attempts - 1),
        avoid_worker: drained ? worker : cur.avoid_worker, updated: t})
      return 'requeued'
    }
    if (res.refused) {
      if (PERMANENT.has(res.refused)) { upd(cur.id, {state: 'failed', last_error: res.refused, updated: t}); return 'failed' }
      upd(cur.id, {state: 'queued', worker: null, attempts: Math.max(0, cur.attempts - 1), not_before: t + REFUSAL_RETRY_S, last_error: res.refused, updated: t}); return 'requeued'
    }
    if (res.ok) { upd(cur.id, {state: 'done', last_error: null, updated: t}); return 'done' }
    const names = res.phase === 'run' && !res.timed_out ? failingTests(res.output_tail) : []
    if (res.phase === 'run' && !res.timed_out && ((res.tests?.fail ?? 0) > 0 || names.length)) {
      upd(cur.id, {state: 'failed', last_error: 'tests_failed', updated: t})
      diagnose(cur, res, t); return 'failed'
    }
    const transient = res.phase === 'send' || res.timed_out === true || res.exit_status === 255 || res.exit_status === -1 || cur.drain === 1
    if (transient) return retry(res.timed_out ? 'timeout' : res.phase === 'send' ? 'send_failed' : 'connection', true)
    upd(cur.id, {state: 'failed', last_error: 'job_failed', updated: t}); return 'failed'
  }

  function dispatch(item, worker, c, t) {
    const proj = row(db, "SELECT id,root FROM projects WHERE id=? AND status='APPROVED'", item.project)
    upd(item.id, {state: 'dispatching', worker, attempts: item.attempts + 1, last_error: null, drain: 0, updated: t})
    inflight.set(worker, item.id)
    // Mark `running` and record the snapshot once the remote `run` starts (the send already succeeded).
    const wrapped = async (file, args, opts) => {
      if (args?.[1] === 'run') { try { upd(item.id, {state: 'running', snapshot_id: String(args[3]).slice(0, 12), updated: now()}) } catch {} }
      return exec(file, args, opts)
    }
    const p = (async () => {
      let res
      try {
        res = await fleetRun({worker, job: item.job_kind, cfg, project: {id: item.project}, callOp, exec: wrapped, fleet: c.fleet ?? undefined, now: () => now() * 1000, root: proj?.root,
          exceptions: M.loadExceptions(db, t), estMin: M.estimateMinutes(db, item.job_kind)})
      } catch { res = {ok: false, dispatched: true, phase: 'send', exit_status: -1} }
      // settle writes the DB; a failure there (e.g. SQLITE_BUSY) must never become an unhandled rejection that ends the daemon.
      // The item is put back in the queue so the worker is not left looking busy until a restart.
      let outcome
      try { outcome = settle(item, worker, res, now()) } catch {
        outcome = 'settle_failed'
        try { upd(item.id, {state: 'queued', worker: null, drain: 0, not_before: now() + 60, last_error: 'settle_failed', updated: now()}) } catch {}
      }
      try { audit('daemon', 'compute.dispatch.done', null, {id: item.id, outcome}) } catch {}
    })().catch(() => {}).finally(() => { if (inflight.get(worker) === item.id) inflight.delete(worker); pending.delete(p) })
    pending.add(p)
    return p
  }

  // One deterministic policy pass. Never awaits: dispatches run in the background.
  function step() {
    const out = {dispatched: [], requeued: [], drain_marked: []}
    const c = M.normalizeConfig(cfg), t = now()
    if (!flag()) return {...out, skipped: 'autodispatch_off'}
    if (!c.enabled || c.dispatch === 'disabled') return {...out, skipped: 'mrlan_off'}
    const cc = M.withExceptions(c, M.loadExceptions(db, t))
    // Drain: a worker whose window is closing/closed. Advisory checkpoint mark; once the window has closed the run is considered lost and the
    // item goes back to the queue for a different worker (the remote run is not killed by us).
    for (const it of rows(db, "SELECT * FROM compute_queue WHERE state IN ('dispatching','running') AND worker IS NOT NULL")) {
      const av = M.availabilityC(cc, it.worker, t)
      if (!av.available) {
        upd(it.id, {state: 'queued', worker: null, drain: 0, avoid_worker: it.worker, not_before: t, attempts: Math.max(0, it.attempts - 1), last_error: 'window_closed', updated: t})
        if (inflight.get(it.worker) === it.id) inflight.delete(it.worker)
        out.requeued.push(it.id)
      } else if (it.drain === 0 && av.window_end != null && t >= av.window_end - M.STOP_MARGIN_S) { upd(it.id, {drain: 1, updated: t}); out.drain_marked.push(it.id) }
    }
    // This machine keeps the owner reserve (max of 2 GiB and 10% of RAM, so at most 90% in use): the send reads and packs the local repository.
    if (freemem() / 1048576 < reserveFor(totalmem() / 1048576)) return {...out, skipped: 'local_memory_low'}
    // Opt-in network gate: probe only when work is waiting; anything but a fresh "ready" holds dispatch (unknown is not ready).
    if (c.network_gate) {
      if (!row(db, "SELECT 1 x FROM compute_queue WHERE state='queued' AND not_before<=? LIMIT 1", t)) return out
      if (netReady() !== true) return {...out, skipped: 'network_not_ready'}
    }
    const busy = new Set(rows(db, "SELECT worker FROM compute_queue WHERE state IN ('dispatching','running') AND worker IS NOT NULL").map(r => r.worker))
    for (const w of inflight.keys()) busy.add(w)
    let slots = c.autodispatch_max - inflight.size
    for (const worker of Object.keys(c.workers).sort()) {
      if (slots <= 0) break
      if (busy.has(worker) || inflight.has(worker)) continue
      const av = M.availabilityC(cc, worker, t)
      if (!av.available) continue
      const v = M.workerView(db, cfg, worker, t)
      if (v.state !== 'ok' || v.mem_available == null || v.mem_total == null || v.admissible_slots <= 0) continue   // unknown telemetry is not capacity
      const wc = c.workers[worker], always = !c.schedule[worker] || c.schedule[worker].always === true
      const pick = rows(db, "SELECT * FROM compute_queue WHERE state='queued' AND not_before<=? ORDER BY priority, id", t).find(it => {
        const p = c.projects[it.project]
        if (!p?.remote || !p.auto_dispatch || it.avoid_worker === worker) return false
        if (!c.job_kinds.includes(it.job_kind) || !p.trusted_job_kinds.includes(it.job_kind)) return false
        // L2 and above are never dispatched automatically (docs/MRLAN.md); they can still be sent by hand through the manual fleet path.
        if (cn(p.max_classification) >= 2 || cn(p.max_classification) > cn(wc.allowed_classification)) return false
        const tier = tierOf(it.project)   // classification tier: strict is never dispatched; elevated only with elevated_auto and only to trusted_ip workers
        if (tier === 'strict' || (tier === 'elevated' && !(p.elevated_auto && wc.trusted_ip))) return false
        if (!always && !BOUNDED_JOBS.includes(it.job_kind)) return false
        if (!row(db, "SELECT 1 x FROM projects WHERE id=? AND status='APPROVED'", it.project)) return false
        if (M.scheduleGate(av, t, M.estimateMinutes(db, it.job_kind)) !== null) return false
        return v.mem_available >= Math.max(M.RESERVE_MB, wc.reserve_mem_mb, Math.ceil(v.mem_total * M.RESERVE_FRACTION)) + (M.JOB_BUDGET_MB[it.job_kind] ?? 3072)
      })
      if (!pick) continue
      dispatch(pick, worker, c, t)
      out.dispatched.push({id: pick.id, worker}); slots--
    }
    return out
  }

  return {step, idle: () => Promise.allSettled([...pending]), inflight: () => new Map(inflight), enabled: flag,
    setEnabled(on) { setFlag(on); return on }}
}

// ---- ops ----
export function createHandlers({db, cfg, now, sched, audit = () => {}, tierOf = () => 'standard'}) {
  const own = ctx => { if (ctx?.kind !== 'project' || !ctx.project) throw err('E_FORBIDDEN', 'a registered project is required'); return ctx.project }
  const owned = (project, id) => { const r = row(db, 'SELECT * FROM compute_queue WHERE id=?', id); if (!r || r.project !== project) throw err('E_NOT_FOUND', 'queue item not found'); return r }   // foreign ids answer like missing ones
  return {
    compute_enqueue(ctx, a) {
      const project = own(ctx)
      if (!repoRe.test(a.repo_ref ?? '') || /^[a-zA-Z]:/.test(a.repo_ref)) throw err('E_INVALID', 'repo_ref must be an opaque label, not a path')
      if (!kindRe.test(a.job_kind ?? '') || !M.FLEET_JOBS.includes(a.job_kind)) throw err('E_INVALID', 'job_kind must be one of ' + M.FLEET_JOBS.join(', '))
      const c = M.normalizeConfig(cfg), p = c.projects[project]
      if (!p?.remote || !p.trusted_job_kinds.includes(a.job_kind)) throw err('E_FORBIDDEN', 'job_kind is not trusted for this project')
      // The scheduler never dispatches these tiers, so queueing them would only strand an item: refuse up front (same rule as dispatch()).
      const tier = tierOf(project)
      if (tier === 'strict') throw err('E_FORBIDDEN', 'tier_strict: remote jobs are refused for this project')
      if (tier === 'elevated' && !p.elevated_auto) throw err('E_FORBIDDEN', 'tier_elevated: remote jobs need the project elevated_auto opt-in')
      const t = now()
      const dup = row(db, `SELECT * FROM compute_queue WHERE project=? AND repo_ref=? AND job_kind=? AND state IN ('queued','dispatching','running')`, project, a.repo_ref, a.job_kind)
      if (dup) return {ok: true, existing: true, item: view(dup, false)}
      if (row(db, `SELECT COUNT(*) n FROM compute_queue WHERE project=? AND state IN ${ACTIVE}`, project).n >= MAX_ACTIVE_PER_PROJECT) throw err('E_RATE_LIMIT', 'compute queue full for project')
      const r = db.prepare('INSERT INTO compute_queue(project,repo_ref,job_kind,priority,max_attempts,created,updated) VALUES(?,?,?,?,?,?,?)').run(project, a.repo_ref, a.job_kind, a.priority ?? 3, a.max_attempts ?? 3, t, t)
      return {ok: true, item: view(row(db, 'SELECT * FROM compute_queue WHERE id=?', Number(r.lastInsertRowid)), false), dispatch: 'owner switch and project auto_dispatch opt-in required'}
    },
    compute_queue_list(ctx, a = {}) {
      const owner = ctx?.kind === 'owner'
      if (!owner) own(ctx)
      const lim = Math.min(200, a.limit ?? 100)
      const list = rows(db, `SELECT * FROM compute_queue WHERE (? = 1 OR project = ?) AND (? IS NULL OR state = ?) ORDER BY id DESC LIMIT ?`, owner ? 1 : 0, owner ? '' : ctx.project, a.state ?? null, a.state ?? null, lim)
      return {items: list.map(r => view(r, owner)), autodispatch: owner ? sched.enabled() : undefined}
    },
    compute_cancel(ctx, a) {
      const project = own(ctx), r = owned(project, a.id)
      if (!['queued', 'dispatching', 'running'].includes(r.state)) throw err('E_CONFLICT', 'item is ' + r.state)
      db.prepare("UPDATE compute_queue SET state='cancelled', updated=? WHERE id=?").run(now(), r.id)
      return {ok: true, item: view(row(db, 'SELECT * FROM compute_queue WHERE id=?', r.id), false)}
    },
    compute_autodispatch(ctx, a = {}) {
      if (ctx?.kind !== 'owner') throw err('E_FORBIDDEN', 'owner token required')
      if (typeof a.enabled === 'boolean') { sched.setEnabled(a.enabled); try { audit('owner', 'compute_autodispatch', null, {enabled: a.enabled}) } catch {} }
      const c = M.normalizeConfig(cfg)
      return {enabled: sched.enabled(), mrlan_enabled: c.enabled, dispatch: c.dispatch, in_flight: sched.inflight().size, max_in_flight: c.autodispatch_max,
        queued: row(db, "SELECT COUNT(*) n FROM compute_queue WHERE state='queued'").n,
        opted_in_projects: Object.values(c.projects).filter(p => p.remote && p.auto_dispatch).length, network_gate: c.network_gate}
    },
  }
}
