// Deterministic representative logic for MrManager's own repository. Pure functions; no I/O, no model calls.
// The tool (tools/representative.mjs) feeds these measured daemon data and records what happened.
// Constitutional limit: legislature_ack requires a live, non-keeper AI session of the project (rep_session). Nothing here
// creates, registers or impersonates one. Without a session supplied by a live AI session, the tick records
// `needs_ai_session` and files nothing.

export const PROJECT_ID = 'mrmanager-d84d2d'
export const POOL = 'claude'
const NUM = v => typeof v === 'number' && Number.isFinite(v)
const round1 = v => Math.round(v * 10) / 10

// Open sessions where this project is on the roster, has no business to ballot on, and has not yet acknowledged.
export function ackTargets(agenda, me = PROJECT_ID) {
  const out = [], other = []
  for (const s of Array.isArray(agenda?.open) ? agenda.open : []) {
    if (!s || typeof s.session !== 'string') continue
    const ob = s.your_obligations ?? {}
    if (ob.on_roster !== true) continue
    const known = Array.isArray(s.items)
    if (known && s.items.length === 0 && ob.ack_needed === true) out.push({session: s.session, phase: s.phase ?? null})
    else if (!known || s.items.length > 0) other.push({session: s.session, items: known ? s.items.length : null, reason: 'has business or unknown items: needs a ballot by a live AI session'})
  }
  return {ack: out, ballot: other}
}

// Structured capacity from measured data only. Unmeasured fields are omitted (recorded as unknown) or 'unknown'.
// usage: the `usage` op result; pacing: the `pacing` op result; ready: optional integer count of ready work.
export function capacityFrom({usage, pacing, ready} = {}) {
  const w = usage?.pools?.[POOL]?.windows?.five_hour
  const p = pacing?.pools?.[POOL]
  const c = {compute: 'unknown', surplus_deficit: 'unknown', bottleneck: 'unknown'}
  if (w?.state === 'current' && NUM(w.used)) {
    c.allowance_used_pct = round1(w.used)
    c.allowance_remaining_pct = round1(Math.max(0, 100 - w.used))
    c.compute = w.used >= 100 ? 'unavailable' : w.used >= 90 ? 'limited' : 'available'
  }
  const cls = p?.class
  if (cls === 'dragging') { c.surplus_deficit = 'surplus'; c.bottleneck = 'none' }
  else if (cls === 'sweet_spot') { c.surplus_deficit = 'balanced'; c.bottleneck = 'none' }
  else if (cls === 'pushing' || cls === 'overheating') { c.surplus_deficit = 'deficit'; c.bottleneck = 'provider_limit'; if (c.compute === 'available') c.compute = 'limited' }
  const proj = p?.projected_at_reset?.value
  if (NUM(proj) && proj >= 0 && proj <= 200) c.projection_pct = Math.round(proj)
  if (Number.isInteger(ready) && ready >= 0) c.ready_work = ready
  return c
}

// Decide what a tick does. repSession is supplied by a live AI session (env or flag); the tool never invents one.
export function decide({agenda, usage, pacing, repSession, ready, me = PROJECT_ID} = {}) {
  const t = ackTargets(agenda, me)
  const actions = [], notes = []
  if (t.ballot.length) notes.push({kind: 'needs_ai_session', sessions: t.ballot.map(x => x.session), why: 'ballots are a judgement call: never cast by this tool'})
  if (t.ack.length && !(typeof repSession === 'string' && repSession.length)) {
    notes.push({kind: 'needs_ai_session', sessions: t.ack.map(x => x.session), why: 'acknowledgment requires a live non-keeper AI session as rep_session; none supplied, nothing filed'})
  } else {
    const capacity = capacityFrom({usage, pacing, ready})
    for (const s of t.ack) actions.push({op: 'legislature_ack', args: {rep_session: repSession, session: s.session, capacity, note: 'deterministic measured assessment'}})
  }
  return {actions, notes, attendance: actions.length ? 'will-acknowledge' : t.ack.length || t.ballot.length ? 'obligation-unmet' : 'none-due'}
}
