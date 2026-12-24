// Resource requests in the legislature (advisory). Pure classification and docket construction plus two ops:
//   resource_docket  (any)     read-only docket: pacing (class, action, binding constraint) and the compute queue summary
//   resource_request (project) routine requests are recorded (type `resource_routine`, no ballot, no vote, no effect);
//                              legislative requests are filed as an ordinary proposal through the existing legislature_propose path
// Deterministic code only: no model calls. A legislative item exists only because a representative submitted a real request;
// telemetry (pacing, queue) never creates a request, a proposal or a ballot. Thresholds, cadence and review stay in
// lib/constitution-rules.json / lib/constitution.mjs. Tier names are never recorded or shown to non-owners.
import {check, coded, words} from './schema.mjs'

export const REQUEST_KINDS = ['concurrency_raise', 'concurrency_lower', 'priority_bump', 'worker_allocation', 'policy_change', 'threshold_change', 'tier_change', 'reserve_change']
// Kinds that always change policy, thresholds, tiers or reserves: never routine.
const POLICY_KINDS = {policy_change: 'changes_policy', threshold_change: 'changes_threshold', tier_change: 'changes_tier', reserve_change: 'changes_reserve'}
// Default routine bounds (owner-overridable under config `legislature_resources`).
export const DEFAULT_BOUNDS = {max_priority_step: 1, max_workers: 1, best_priority: 1}   // priority P0 is reserved: never routine
const PROPOSAL = {
  concurrency_raise: {type: 'allocation_adjustment', mechanism: 'lease_policy', owner: false},
  priority_bump: {type: 'temporary_priority', mechanism: 'work_queue', owner: false},
  worker_allocation: {type: 'compute_scheduling', mechanism: 'compute_queue', owner: true},
  policy_change: {type: 'policy', mechanism: 'owner_config', owner: true},
  threshold_change: {type: 'amendment', mechanism: 'documentation', owner: true},
  tier_change: {type: 'policy', mechanism: 'owner_config', owner: true},
  reserve_change: {type: 'allocation_policy', mechanism: 'owner_config', owner: true},
  concurrency_lower: {type: 'allocation_adjustment', mechanism: 'lease_policy', owner: false},
}
export const MAX_ROUTINE_PER_PROJECT_HOUR = 20

// ---- classification (pure) ----
// req: {kind, amount?, levels?}; ctx: {pacing: pacing brief or null, tier, bounds}. Returns {class, reasons, proposal}.
export function classifyRequest(req, ctx = {}) {
  const b = {...DEFAULT_BOUNDS, ...(ctx.bounds ?? {})}, kind = req?.kind
  if (!REQUEST_KINDS.includes(kind)) throw coded('E_INVALID', 'unknown resource request kind')
  const out = (cls, ...reasons) => ({class: cls, reasons, proposal: cls === 'legislative' ? PROPOSAL[kind] : null})
  if (POLICY_KINDS[kind]) return out('legislative', POLICY_KINDS[kind])
  if (kind === 'concurrency_lower') return out('routine', 'reduces_load_within_policy')
  if (kind === 'concurrency_raise') {
    const p = ctx.pacing
    if (!p || p.state !== 'estimated') return out('legislative', 'pacing_unknown_bounds_unverifiable')   // unavailable is never treated as headroom
    if (p.action !== 'accelerate') return out('legislative', 'exceeds_pacing_bounds:action_' + p.action)
    const room = Number.isInteger(p.concurrency_delta) ? p.concurrency_delta : 0
    if (!Number.isInteger(req.amount) || req.amount < 1 || req.amount > room) return out('legislative', 'exceeds_pacing_bounds:delta_' + room)
    return out('routine', 'within_pacing_bounds')
  }
  if (kind === 'priority_bump') {
    const levels = req.levels ?? 1
    if (!Number.isInteger(levels) || levels < 1 || levels > b.max_priority_step) return out('legislative', 'exceeds_priority_step')
    // the current priority must be known (server-side lookup, or supplied); unknown is never headroom, so the P0/best_priority ceiling cannot be skipped
    if (!Number.isInteger(req.from_priority)) return out('legislative', 'priority_unknown_bounds_unverifiable')
    if (req.from_priority - levels < b.best_priority) return out('legislative', 'above_routine_priority_ceiling')
    return out('routine', 'within_priority_step')
  }
  // worker_allocation
  // strict projects get the shape of an ordinary non-routine refusal for every amount, so the response does not reveal the tier (the handler refuses it)
  if (ctx.tier === 'strict') return {class: 'legislative', reasons: ['exceeds_routine_worker_allocation'], proposal: null, refused: true}
  if (!Number.isInteger(req.amount) || req.amount < 1 || req.amount > b.max_workers) return out('legislative', 'exceeds_routine_worker_allocation')
  return out('routine', 'within_routine_worker_allocation')
}

// ---- docket (pure) ----
const bucket = () => ({queued: 0, running: 0})
const add = (b, state) => { if (state === 'queued') b.queued++; else if (state === 'dispatching' || state === 'running') b.running++ }
const pacingPart = p => p ? {state: p.state ?? 'unknown', class: p.class ?? null, action: p.action ?? null, binding: p.binding ?? null, advisory: true}
  : {state: 'unknown', class: null, action: null, binding: null, advisory: true}
// rows: [{project, state}] (compute_queue). mode: 'record' (stored with each session: pacing + anonymous totals only),
// 'owner' (breakdown by classification tier: names only for standard projects; elevated and strict are counts) or
// {project} (that project's own counts plus organization totals; no breakdown, so no tier is inferable).
export function buildDocket({pacing = null, rows = [], tierOf = () => 'standard', mode = 'record'} = {}) {
  const total = bucket(), by = {standard: bucket(), elevated: bucket(), strict: bucket()}, std = new Map(), own = bucket()
  for (const r of rows) {
    const t = tierOf(r.project)
    add(total, r.state)
    add(by[t] ?? by.standard, r.state)
    if (t === 'standard') { if (!std.has(r.project)) std.set(r.project, bucket()); add(std.get(r.project), r.state) }
    if (mode?.project === r.project) add(own, r.state)
  }
  const base = {pacing: pacingPart(pacing), queue: {organization: total}, advisory: true, note: 'read-only briefing input; no proposal or ballot is created from it'}
  if (mode === 'owner') return {...base, queue: {organization: total, by_tier: {...by, standard: {...by.standard, projects: [...std].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([project, c]) => ({project, ...c}))}}}}
  if (mode?.project) return {...base, queue: {organization: total, own}}
  return base
}

// ---- ops ----
const S = (x = {}) => ({type: 'string', maxLength: 256, ...x})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
export const OPS_FRAGMENT = {
  resource_docket: {auth: 'any', desc: 'Read-only resource docket attached to each legislative session: allowance pacing (class, action, binding constraint) and the compute queue summary (queued/running). Non-owners see their own counts and organization totals; strict and elevated projects appear only as counts. Advisory; creates nothing.',
    input: obj({pool: S({enum: ['claude', 'codex']})})},
  resource_request: {auth: 'project', mutation: true, desc: 'Submit a resource request (raise or lower concurrency, priority bump, worker allocation, or a policy, threshold, tier or reserve change). Routine requests within existing policy and pacing bounds are recorded with no vote. Legislative requests (anything changing policy, thresholds, tiers or reserves, or exceeding pacing bounds) need rep_session and a rationale and are filed as an ordinary proposal; they take effect only if passed and reviewed. Advisory.',
    input: obj({kind: S({enum: REQUEST_KINDS}), pool: S({enum: ['claude', 'codex']}), amount: I(1, 100), levels: I(1, 5), from_priority: I(0, 5), rep_session: S({maxLength: 64, pattern: '^[a-zA-Z0-9_-]{1,64}$'}), rationale: S({maxLength: 1600}),
      duration_s: I(60, 30 * 86400)}, ['kind'])},
}

// deps: db, now, tx, leg (createLegislature result), pacingBrief(pool), tierOf(project), pools() -> [pool], propose(ctx, args, rid), bounds(), audit
export function createHandlers({db, now, tx, leg, pacingBrief, tierOf, pools, propose, bounds = () => ({}), audit = () => {}}) {
  const queueRows = () => db.prepare("SELECT project, state FROM compute_queue WHERE state IN ('queued','dispatching','running')").all()
  const poolOf = a => a.pool ?? pools()[0] ?? null
  return {
    resource_docket: (ctx, a = {}) => buildDocket({pacing: (() => { const p = poolOf(a); return p ? pacingBrief(p) : null })(), rows: queueRows(), tierOf,
      mode: ctx.kind === 'owner' ? 'owner' : {project: ctx.project}}),
    resource_request: (ctx, a, rid) => tx(() => {
      check(ctx.kind === 'project' && ctx.project, 'a registered project is required', 'E_FORBIDDEN')
      const tier = tierOf(ctx.project), pacing = (a.kind === 'concurrency_raise') ? pacingBrief(poolOf(a)) : null
      // the caller's current priority is looked up server-side (best priority among its active leases); a caller-supplied value can only be stricter
      let from = null
      if (a.kind === 'priority_bump') {
        try { from = db.prepare("SELECT MIN(priority) p FROM leases WHERE project=? AND state IN ('active','yield_requested')").get(ctx.project)?.p ?? null } catch { from = null }
        if (Number.isInteger(a.from_priority)) from = from === null ? a.from_priority : Math.min(from, a.from_priority)
      }
      const c = classifyRequest(a.kind === 'priority_bump' ? {...a, from_priority: from} : a, {pacing, tier, bounds: bounds()})
      if (c.class === 'routine') {
        const since = now() - 3600
        check(db.prepare("SELECT count(*) n FROM leg_records WHERE kind='resource_routine' AND actor=? AND t>=?").get(ctx.project, since).n < MAX_ROUTINE_PER_PROJECT_HOUR, 'too many routine resource requests this hour', 'E_RATE_LIMIT')
        const r = leg.recordRoutine(ctx.project, {kind: a.kind, pool: a.pool ?? null, amount: a.amount ?? null, levels: a.levels ?? null, reasons: c.reasons, pacing: pacingPart(pacing), ballot: false, effect: 'recorded_only', advisory: true})
        audit(ctx.project, 'resource_request', rid, {kind: a.kind, class: 'routine'})
        return {class: 'routine', reasons: c.reasons, recorded: true, seq: r.seq, vote: false, effect: 'recorded_only'}
      }
      const needs = 'a legislative request needs rep_session and a rationale (it is filed as a proposal)'
      check(typeof a.rep_session === 'string' && typeof a.rationale === 'string' && words(a.rationale) >= 1, needs)
      if (c.refused) throw coded('E_INVALID', needs)   // same code and message as any other incomplete legislative request
      const p = c.proposal, major = ['policy', 'amendment', 'allocation_policy'].includes(p.type)
      const prop = propose(ctx, {rep_session: a.rep_session, type: p.type, scope: {level: 'projects', projects: [ctx.project]}, duration_s: a.duration_s ?? (major ? 7 * 86400 : 3600),
        implementation: {mechanism: p.mechanism, owner_action_required: p.owner}, rationale: a.rationale}, rid)
      audit(ctx.project, 'resource_request', rid, {kind: a.kind, class: 'legislative', item: prop.item})
      return {class: 'legislative', reasons: c.reasons, proposal: prop, vote: 'required (constitution thresholds apply)'}
    }),
  }
}
