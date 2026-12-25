// Legislature: 15-minute UTC legislative sessions (major at :00, mini at :15/:30/:45, plus extraordinary sessions opened by a
// passed escalation motion). Deterministic code only: no model calls, no timers of its own (the daemon tick and an aligned
// boundary timer drive it), and every value it records is either supplied by an authenticated representative or measured.
// Cadence, denominators, thresholds and missed-participation causes come from lib/constitution-rules.json, never from here.
//
// Records are append-only rows of `leg_records` (SQLite triggers refuse UPDATE and DELETE), chained by
// hash = sha256(prev_hash + canonical JSON of the row). Ballots are final: one per representative per item, no revisions.
import {createHash} from 'node:crypto'
import {check, coded, words} from './schema.mjs'
import {basisSchema, pickBasis, BASIS_FIELDS} from './basis.mjs'
import {analyze, DEFAULT_DAYS, MAX_DAYS, MAX_IMPLEMENTATIONS, MAX_EVIDENCE} from './leganalytics.mjs'
// Exact thresholds and constitutional review: the reference implementation of the constitution (owner-approved).
import {threshold, review as constitutionReview, RULES} from './constitution.mjs'

// ---- timing (derived from the rules file's session length) ----
export function timing(rules = RULES) {
  const c = rules.cadence
  check(c.timezone === 'UTC' && Number.isInteger(c.session_minutes) && c.session_minutes > 0 && 60 % c.session_minutes === 0, 'invalid cadence in constitution rules', 'E_INTERNAL')
  const slot = c.session_minutes * 60
  // Phases inside a slot, as fractions of a 15-minute slot: deliberation T+0..T+8 min, ballots T+8..T+13 min, close/tally at T+13 min.
  return {slot, ballot_open: Math.round(slot * 8 / 15), close: Math.round(slot * 13 / 15), closing_soon_before: Math.round(slot / 15),
    // Extraordinary sessions: notice and proposal review/deliberation for 5 minutes, then a 5-minute ballot window.
    extra_deliberation: Math.round(slot / 3), extra_ballot: Math.round(slot / 3),
    grace: 60, major: c.major_at_minutes, mini: c.mini_at_minutes}
}
export const T = timing()
export const MAX_CATCHUP_SLOTS = 96 * 7
export const MINI_MAX_DURATION_S = 3600            // mini decisions are temporary: at most one hour
export const MAJOR_MAX_DURATION_S = 30 * 86400
export const MAX_ITEMS_PER_SESSION = 20, MAX_PROPOSALS_PER_PROJECT = 5, MAX_MOTIONS_PER_SESSION = 5, MAX_EXPLANATIONS = 3

// Proposal types and the smallest session kind that may decide them. Major sessions may decide both.
export const TYPES = {
  allocation_adjustment: 'mini', surplus_transfer: 'mini', compute_scheduling: 'mini', starvation_relief: 'mini', underutilization: 'mini',
  balancing: 'mini', temporary_priority: 'mini', coordination: 'mini', bottleneck: 'mini', refer_to_major: 'mini',
  allocation_policy: 'major', policy: 'major', strategy: 'major', dispute: 'major', infrastructure: 'major', amendment: 'major',
}
export const MECHANISMS = ['advisory_record', 'hourly_council', 'lease_policy', 'work_queue', 'compute_queue', 'owner_config', 'documentation']
export const CAPACITY_ENUMS = {
  compute: ['available', 'limited', 'unavailable', 'unknown'],
  surplus_deficit: ['surplus', 'balanced', 'deficit', 'unknown'],
  bottleneck: ['none', 'provider_limit', 'hardware', 'owner_decision', 'dependency', 'browser_hold', 'review', 'test_capacity', 'unknown'],
}
export const CAUSES = RULES.missed_participation_causes
// SQLite reports "UNIQUE constraint failed: leg_records.<col>[, ...]". Only the chain-position columns (the primary key `seq` or the
// unique `hash`) are a concurrency collision; every other unique index is an idempotency rule.
export const isChainCollision = msg => {
  const cols = /UNIQUE constraint failed:\s*(.*)$/i.exec(String(msg))?.[1]?.split(',').map(c => c.trim().replace(/^leg_records\./, ''))
  return !!cols && cols.length === 1 && (cols[0] === 'seq' || cols[0] === 'hash')
}
export const GENESIS = '0'.repeat(64)

export const SESSION_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z\/(major|mini|extraordinary-\d{1,4})$/
export const ITEM_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z\/(major|mini|extraordinary-\d{1,4})#\d{1,3}$/
const iso = s => new Date(s * 1000).toISOString().slice(0, 16) + 'Z'
export function slotKind(start, t = T) {
  const m = (start / 60) % 60
  if (t.major.includes(m)) return 'major'
  if (t.mini.includes(m)) return 'mini'
  throw coded('E_INTERNAL', 'slot minute ' + m + ' is not in the constitution cadence')
}
export const sessionId = (start, kind = slotKind(start)) => iso(start) + '/' + kind
export function parseSession(id) {
  const m = SESSION_RE.exec(id ?? '')
  if (!m) return null
  const start = Date.parse(id.slice(0, 16) + ':00Z') / 1000
  // Non-canonical spellings ("T24:00Z", "02-31") parse to a real instant but are not the id the session opens under:
  // a proposal filed under such an alias was orphaned (it never joined an agenda and never lapsed).
  if (!Number.isFinite(start) || iso(start) !== id.slice(0, 17)) return null
  return {start, kind: m[1].startsWith('extraordinary') ? 'extraordinary' : m[1]}
}
export const kindOfSession = id => parseSession(id)?.kind ?? null

// ---- canonical JSON and the hash chain ----
export function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
  return JSON.stringify(v ?? null)
}
export const sha256 = s => createHash('sha256').update(s).digest('hex')
export const rowHash = (prev, r) => sha256(prev + canonical({seq: r.seq, t: r.t, kind: r.kind, session: r.session, item: r.item, actor: r.actor, slot: r.slot, body: r.body}))

const IMMUTABLE = 'legislative records are immutable (append-only)'
export const MIGRATION_SQL = `
CREATE TABLE leg_records(seq INTEGER PRIMARY KEY, t INTEGER NOT NULL, kind TEXT NOT NULL, session TEXT, item TEXT, actor TEXT, slot INTEGER,
  body TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL UNIQUE);
CREATE INDEX leg_records_session ON leg_records(session, kind);
CREATE INDEX leg_records_kind ON leg_records(kind, t);
CREATE INDEX leg_records_slot ON leg_records(slot) WHERE slot IS NOT NULL;
CREATE UNIQUE INDEX leg_one_ballot ON leg_records(session, item, actor) WHERE kind='ballot';
CREATE UNIQUE INDEX leg_one_ack ON leg_records(session, actor) WHERE kind='ack';
CREATE UNIQUE INDEX leg_one_missed ON leg_records(session, actor) WHERE kind='missed';
CREATE UNIQUE INDEX leg_one_result ON leg_records(session, item) WHERE kind='result';
CREATE UNIQUE INDEX leg_one_item ON leg_records(item) WHERE kind IN ('proposal','motion');
CREATE UNIQUE INDEX leg_one_session_event ON leg_records(session, kind) WHERE kind IN ('session_open','session_close','not_held');
CREATE TRIGGER leg_records_no_update BEFORE UPDATE ON leg_records BEGIN SELECT RAISE(ABORT, '${IMMUTABLE}'); END;
CREATE TRIGGER leg_records_no_delete BEFORE DELETE ON leg_records BEGIN SELECT RAISE(ABORT, '${IMMUTABLE}'); END;
CREATE TABLE leg_inbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, t INTEGER NOT NULL, session TEXT NOT NULL, event TEXT NOT NULL,
  ref TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, UNIQUE(project, session, event, ref));
CREATE INDEX leg_inbox_project ON leg_inbox(project, seq);
CREATE TRIGGER leg_inbox_no_update BEFORE UPDATE ON leg_inbox BEGIN SELECT RAISE(ABORT, 'legislative notifications are append-only'); END;
`

// ---- op schemas ----
const S = (x = {}) => ({type: 'string', maxLength: 256, ...x})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
const N = (min, max) => ({type: 'number', minimum: min, maximum: max})
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const label = S({maxLength: 64, pattern: '^[a-zA-Z0-9_-]{1,64}$'})
const ref = S({maxLength: 40, pattern: '^[a-z][a-z0-9-]{0,39}$'})        // project id, or a pseudonym (member-...)
// Session and item ids are checked against SESSION_RE / ITEM_RE by the handlers (E_INVALID), not by a schema pattern.
const sessionRef = S({maxLength: 40, minLength: 1})
const itemRef = S({maxLength: 44, minLength: 1})
const pool = S({enum: ['claude', 'codex']})
const proposalProps = {
  type: S({maxLength: 32, enum: Object.keys(TYPES)}),
  scope: obj({level: S({enum: ['organization', 'pool', 'projects']}), pool, projects: {type: 'array', maxItems: 20, items: ref}}, ['level']),
  duration_s: I(60, MAJOR_MAX_DURATION_S),
  effective_at: I(0, 4e9),
  implementation: obj({mechanism: S({enum: MECHANISMS}), owner_action_required: {type: 'boolean'}}, ['mechanism', 'owner_action_required']),
  terms: obj({pool, from: ref, to: ref, points: I(1, 100)}, ['pool', 'points']),
  rationale: S({maxLength: 1600}),
  basis: basisSchema(),
}
const PROPOSAL_REQUIRED = ['type', 'scope', 'duration_s', 'implementation', 'rationale']
const capacitySchema = obj({allowance_used_pct: N(0, 100), allowance_remaining_pct: N(0, 100), projection_pct: N(0, 200), ready_work: I(0, 100000),
  ...Object.fromEntries(Object.entries(CAPACITY_ENUMS).map(([k, e]) => [k, S({maxLength: 24, enum: e})]))}, Object.keys(CAPACITY_ENUMS))
const range = {from: I(0, 4e9), to: I(0, 4e9)}

export const OPS_FRAGMENT = {
  legislature_agenda: {auth: 'any', desc: 'Open legislative sessions (phase, roster, items, your outstanding obligations) and the next mini and major sessions with filed proposals. 15-minute UTC cadence: major at :00, mini at :15/:30/:45.', input: obj({})},
  legislature_propose: {auth: 'project', mutation: true, desc: 'File a structured proposal for the next session of the appropriate kind (or an explicit future target session). Major-only types are rejected for mini sessions. Rationale: 1-150 words; restricted authors\' text is withheld from other projects.',
    input: obj({rep_session: label, target: sessionRef, ...proposalProps}, ['rep_session', ...PROPOSAL_REQUIRED])},
  legislature_ballot: {auth: 'project', mutation: true, desc: 'Cast one final ballot (yes|no|abstain) on one item of an open session during its ballot window. One ballot per representative per item; no revisions.',
    input: obj({rep_session: label, session: sessionRef, item: itemRef, choice: S({enum: ['yes', 'no', 'abstain']})}, ['rep_session', 'session', 'item', 'choice'])},
  legislature_ack: {auth: 'project', mutation: true, desc: 'Routine no-business acknowledgment with a structured capacity assessment (attendance, not a vote). Only for an open session with no items. Omitted numbers are recorded as unknown, never zero.',
    input: obj({rep_session: label, session: sessionRef, capacity: capacitySchema, note: S({maxLength: 200})}, ['rep_session', 'session', 'capacity'])},
  legislature_escalate: {auth: 'project', mutation: true, desc: 'Move to escalate an open mini session to an extraordinary major session (deliberation phase only). Passes with 2/3 headcount and 2/3 weight of the whole roster; then an extraordinary session opens at once to consider the subject. Escalation does not enact the subject.',
    input: obj({rep_session: label, session: sessionRef, rationale: S({maxLength: 1600}), refers_to: itemRef, subject: obj(proposalProps, PROPOSAL_REQUIRED)}, ['rep_session', 'session', 'rationale', 'subject'])},
  legislature_explain: {auth: 'project', mutation: true, desc: 'Attach a documented cause to one of your own missed-participation records. Never changes attendance.',
    input: obj({rep_session: label, session: sessionRef, cause: S({maxLength: 40, enum: CAUSES}), note: S({maxLength: 200})}, ['rep_session', 'session', 'cause'])},
  legislature_session: {auth: 'any', desc: 'Full record of one session: roster snapshot, items, ballots, threshold math, results, attendance, missed records and causes', input: obj({session: sessionRef}, ['session'])},
  legislature_history: {auth: 'any', desc: 'Search results by date range, session kind, outcome and type (newest first, cursor = before)',
    input: obj({...range, kind: S({enum: ['major', 'mini', 'extraordinary']}), outcome: S({enum: ['passed', 'failed', 'blocked', 'lapsed', 'not_held']}), type: S({maxLength: 32, enum: [...Object.keys(TYPES), 'escalation']}), before: I(1, 1e12), limit: I(1, 200)})},
  legislature_attendance: {auth: 'any', desc: 'Participation rates over closed sessions (default last 24 h) and missed obligations by cause; sessions that were never held are counted separately', input: obj(range)},
  legislature_inbox: {auth: 'project', desc: 'Durable session notifications for this project after a cursor (agenda published, ballot window open, closing soon, result). Read it on wake-up instead of polling.',
    input: obj({after: I(0, 1e12), limit: I(1, 200)})},
  legislature_verify: {auth: 'owner', desc: 'Verify the legislative record hash chain (owner)', input: obj({})},
  legislature_analytics: {auth: 'any', desc: 'Read-only analytics over the hash chain (default last 7 days): per-seat attendance (sessions, present, missed, explained misses by cause, attendance %, streak, last present), per-proposal lifecycle timestamps, votes and turnout, and whether passed decisions have an implementation record (unverified otherwise). Owner: everything. Project: own seat plus aggregates.',
    input: obj({days: I(1, MAX_DAYS)})},
  legislature_implemented: {auth: 'any', mutation: true, desc: 'Owner or the proposing project: append an implementation record with evidence for a passed decision (append-only; up to 5 per decision). Advisory: it records a claim, it does not execute or prove anything.',
    input: obj({proposal: itemRef, evidence: S({maxLength: MAX_EVIDENCE, minLength: 1})}, ['proposal', 'evidence'])},
}

// ---- built-in structural review (always runs, in addition to the injected constitutional review) ----
export function structuralReview(d) {
  const v = []
  if (d.session_kind === 'mini' && TYPES[d.type] !== 'mini' && d.type !== 'escalation') v.push('major_only_type_in_mini_session')
  if (d.session_kind === 'mini' && d.duration_s > MINI_MAX_DURATION_S) v.push('mini_decision_exceeds_temporary_duration')
  if (d.effective_at < d.effective_default) v.push('retroactive_effect')
  if (d.terms?.from && d.terms.from === d.terms.to) v.push('transfer_to_self_from_self')
  return v
}
// Default constitutional review: maps a legislative decision onto lib/constitution.mjs review(). The reviewer is the
// service's review step, never the proposer (independent review); a ratification counts as having a recorded proposal
// stage only when the stage-1 item it ratifies has a recorded `passed` result.
const ALLOCATION_TYPES = new Set(['allocation_adjustment', 'allocation_policy', 'balancing', 'starvation_relief', 'underutilization'])
export const decisionKind = d => d.type === 'amendment' ? d.stage : d.type === 'escalation' ? 'escalation' : d.type === 'surplus_transfer' ? 'transfer' : ALLOCATION_TYPES.has(d.type) ? 'allocation' : 'policy'
// Review flags derived deterministically from the decision's recorded content, using only what the constitution defines:
// owner-reserved authority (Art. XV) includes the owner's configuration (tiers, weights, floors, access, billing live there),
// so a decision implemented through `owner_config` is owner-reserved. A scope or term cannot be otherwise classified without
// inventing rules, so nothing else is derived; owner_approved is never set here (only an authenticated owner action may set it).
export function reviewFlags(d) {
  return {
    retroactive: d.effective_at < d.effective_default,
    ...(d.implementation?.mechanism === 'owner_config' ? {owner_reserved: true} : {}),
  }
}
export function constitutionalReview(d, ctx = {}) {
  const r = constitutionReview({kind: decisionKind(d), proposer: d.proposer, ...reviewFlags(d)},
    {reviewer: 'legislature-review', proposal_recorded: ctx.proposal_recorded === true})
  // Independent review (12.2) needs a known proposer to be independent of: an unknown proposer is a violation, never a skip.
  if (d.proposer == null) {
    const v = {rule: 'reviewer_not_independent', immutable: false, message: 'a disputed decision must be reviewed by a component that did not propose it; the proposer is unknown, so independence cannot be shown'}
    return {ok: false, violations: [...r.violations, v]}
  }
  return r
}

// deps: db, now, tx(fn), roster() -> {id: {weight}}, representative(ctx, repSession) throws unless an authenticated non-keeper AI session,
// knownProject(id), evidence: {authFailures(project, from, to), providerExhausted(project), liveSession(project, from)}, startedAt,
// review(decision, context), onPublicResult(summary), audit(actor, op, rid, detail)
export function createLegislature({db, now, tx, roster, representative, knownProject, evidence, startedAt, review = constitutionalReview, onPublicResult = () => {}, audit = () => {}, rules = RULES, briefing = () => null, anchor = null}) {
  const t0 = timing(rules)
  const q = (sql, ...a) => db.prepare(sql).all(...a)
  const one = (sql, ...a) => db.prepare(sql).get(...a)
  const parse = r => r && {...r, body: JSON.parse(r.body)}

  function append(kind, {session = null, item = null, actor = null, slot = null, body}) {
    // A failed INSERT rolls back only itself, so a chain-position collision (seq or hash) from a concurrent writer is retried
    // here against the new chain head; only a violation of an idempotency index means "already recorded".
    for (let attempt = 0; ; attempt++) {
      const last = one('SELECT seq,hash FROM leg_records ORDER BY seq DESC LIMIT 1')
      const r = {seq: (last?.seq ?? 0) + 1, t: now(), kind, session, item, actor, slot, body}
      const hash = rowHash(last?.hash ?? GENESIS, r)
      try {
        db.prepare('INSERT INTO leg_records(seq,t,kind,session,item,actor,slot,body,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(r.seq, r.t, kind, session, item, actor, slot, JSON.stringify(body), last?.hash ?? GENESIS, hash)
        return r
      } catch (e) {
        if (!/UNIQUE/i.test(e.message)) throw e
        if (isChainCollision(e.message)) {
          if (attempt < 2) continue
          throw coded('E_UNAVAILABLE', 'legislative record chain position was taken by a concurrent writer: retry the request')
        }
        throw coded('E_CONFLICT', kind === 'ballot' ? 'one ballot per representative per item (ballots are final)' : 'already recorded: ' + kind)
      }
    }
  }
  function notify(project, session, event, body, ref = '') {
    db.prepare('INSERT OR IGNORE INTO leg_inbox(project,t,session,event,ref,body) VALUES(?,?,?,?,?,?)').run(project, now(), session, event, ref, JSON.stringify(body))
  }

  const openRecord = id => parse(one("SELECT * FROM leg_records WHERE kind='session_open' AND session=?", id))
  const closeRecord = id => parse(one("SELECT * FROM leg_records WHERE kind='session_close' AND session=?", id))
  const openSessions = () => q("SELECT * FROM leg_records o WHERE o.kind='session_open' AND NOT EXISTS(SELECT 1 FROM leg_records c WHERE c.kind='session_close' AND c.session=o.session) ORDER BY seq").map(parse)
  const itemsOf = id => q("SELECT * FROM leg_records WHERE session=? AND kind IN ('proposal','motion') ORDER BY seq", id).map(parse)
  const ballotsOf = id => q("SELECT * FROM leg_records WHERE session=? AND kind='ballot' ORDER BY seq", id).map(parse)
  const acksOf = id => q("SELECT * FROM leg_records WHERE session=? AND kind='ack' ORDER BY seq", id).map(parse)
  const phaseOf = (o, t) => closeRecord(o.session) ? 'closed' : t < o.body.ballot_open_at ? 'deliberation' : t < o.body.close_at ? 'ballot' : 'closing'
  const effectiveDefault = closeAt => Math.ceil((closeAt + 1) / t0.slot) * t0.slot

  function snapshot() {
    const r = roster()
    const list = Object.keys(r).sort().map(id => ({id, weight: r[id].weight}))
    return {roster: list, roster_heads: list.length, roster_weight: list.reduce((a, x) => a + x.weight, 0)}
  }
  function open(start) {
    const kind = slotKind(start, t0), id = sessionId(start, kind), t = now()
    const agenda = itemsOf(id).map(r => r.item)
    // Read-only resource docket (pacing + queue totals, no names, no tiers): an input for deliberation, never an agenda item.
    let docket = null
    try { docket = briefing() } catch {}
    const o = append('session_open', {session: id, slot: start, body: {id, kind, slot_start: start, opened_at: t, late_by_s: Math.max(0, t - start), ...(docket ? {resource_docket: docket} : {}),
      ballot_open_at: start + t0.ballot_open, close_at: start + t0.close, effective_default: start + t0.slot, agenda}})
    // Constitution 4.2: the roster is fixed when the session's first proposal is recorded. Proposals filed in advance become part
    // of the session's record when it opens, so a session with a filed agenda freezes now; otherwise at its first ballot,
    // acknowledgment or motion, or at close.
    if (agenda.length) freeze(o, 'proposal')
    else for (const m of seats(o).roster) notify(m.id, id, 'agenda_published', publishedBody(o))
    return o
  }
  const publishedBody = o => {
    const n = itemsOf(o.session).length, b = o.body
    return {kind: b.kind, items: n, ballot_open_at: b.ballot_open_at, close_at: b.close_at,
      ...(b.kind === 'extraordinary' ? {notice: 'extraordinary major session opened by a passed escalation motion'} : {}),
      obligation: n ? 'ballot on every item' : 'no business: acknowledge with a capacity assessment'}
  }
  // The roster record of a session: frozen (roster_freeze record; legacy sessions kept it in session_open) or null.
  function frozen(o) {
    if (o.body.roster) return {roster: o.body.roster, roster_heads: o.body.roster_heads, roster_weight: o.body.roster_weight, frozen_at: o.body.opened_at, trigger: 'session_open', provisional: false}
    const f = parse(one("SELECT * FROM leg_records WHERE kind='roster_freeze' AND session=?", o.session))
    return f ? {...f.body, provisional: false} : null
  }
  // Frozen roster, or (before the freeze) the roster that would be seated now, marked provisional.
  const seats = o => frozen(o) ?? {...snapshot(), frozen_at: null, trigger: null, provisional: true}
  // Records the freeze exactly once (callers hold the write transaction; a failed call rolls it back with its own record).
  function freeze(o, trigger) {
    const have = frozen(o)
    if (have) return have
    const r = append('roster_freeze', {session: o.session, body: {...snapshot(), frozen_at: now(), trigger}})
    for (const m of r.body.roster) notify(m.id, o.session, 'agenda_published', publishedBody(o))
    return {...r.body, provisional: false}
  }
  function openExtraordinary(fromSession, motion) {
    const t = now(), minute = iso(t - t % 60)
    const n = one("SELECT count(*) n FROM leg_records WHERE kind='session_open' AND session LIKE ?", minute + '/extraordinary-%').n + 1
    const id = minute + '/extraordinary-' + n
    const close = t + t0.extra_deliberation + t0.extra_ballot
    const subject = motion.body.subject
    const item = id + '#1'
    append('proposal', {session: id, item, actor: motion.actor, body: {...subject, threshold: subject.type === 'amendment' ? 'amendment_proposal' : 'ordinary',
      target: id, filed_by: 'procedure', escalated_from: {session: fromSession, motion: motion.item}}})
    const o = append('session_open', {session: id, body: {id, kind: 'extraordinary', slot_start: null, opened_at: t, late_by_s: 0, ballot_open_at: t + t0.extra_deliberation,
      close_at: close, effective_default: effectiveDefault(close), agenda: [item], escalated_from: {session: fromSession, motion: motion.item}}})
    freeze(o, 'proposal')
    return id
  }
  function notHeld(start) {
    const kind = slotKind(start, t0), id = sessionId(start, kind)
    const lapsed = itemsOf(id)
    append('not_held', {session: id, slot: start, body: {id, kind, slot_start: start, detected_at: now(), cause: 'scheduling_failure', cause_basis: 'inferred',
      evidence: 'service_not_running_during_ballot_window', roster: null, note: 'roster unknown: it was never frozen, so no attendance is recorded for this slot', lapsed: lapsed.map(r => r.item)}})
    for (const p of lapsed) append('result', {session: id, item: p.item, actor: p.actor, body: {outcome: 'lapsed', type: p.body.type, reason: 'session_not_held'}})
  }

  function inferCause(project, o, closedAt) {
    const b = o.body
    if (b.opened_at > b.ballot_open_at) return ['scheduling_failure', 'session_opened_after_ballot_window_began']
    if (startedAt > b.ballot_open_at && startedAt <= Math.max(closedAt, b.close_at)) return ['scheduling_failure', 'service_restarted_after_ballot_window_began']
    if (evidence.authFailures(project, b.opened_at, closedAt)) return ['authentication_failure', 'representative_credentials_rejected_during_session']
    if (evidence.providerExhausted(project)) return ['provider_allowance_exhausted', 'all_member_pools_exhausted']
    if (!evidence.liveSession(project, b.opened_at)) return ['representative_unavailable', 'no_live_representative_session']
    return ['other_documented', 'no_evidence_available']
  }

  function close(o) {
    const id = o.session, t = now(), kind = o.body.kind
    const b = {...o.body, ...freeze(o, 'close')}
    const items = itemsOf(id), ballots = ballotsOf(id), acks = new Set(acksOf(id).map(a => a.actor))
    const weight = Object.fromEntries(b.roster.map(m => [m.id, m.weight]))
    const results = []
    for (const it of items) {
      const bs = ballots.filter(x => x.item === it.item && Object.hasOwn(weight, x.actor))
      const yes = bs.filter(x => x.body.choice === 'yes')
      const tally = {yes: yes.length, no: bs.filter(x => x.body.choice === 'no').length, abstain: bs.filter(x => x.body.choice === 'abstain').length}
      tally.missing = b.roster_heads - tally.yes - tally.no - tally.abstain
      const th = threshold(it.body.threshold, {headcountRoster: b.roster_heads, weightRoster: b.roster_weight, yesHeads: yes.length, yesWeight: yes.reduce((a, x) => a + weight[x.actor], 0)})
      const p = it.body, eff = Math.max(p.effective_at ?? b.effective_default, b.effective_default)
      const decision = {item: it.item, proposer: it.actor, type: it.kind === 'motion' ? 'escalation' : p.type, stage: p.threshold, session_kind: kind, scope: p.scope ?? null, terms: p.terms ?? null,
        effective_at: eff, effective_default: b.effective_default, effective_clamped: (p.effective_at ?? eff) < b.effective_default || undefined,
        duration_s: p.duration_s ?? null, expires_at: p.duration_s ? eff + p.duration_s : null, implementation: p.implementation ?? null}
      let outcome = th.passed ? 'passed' : 'failed', rv = {ok: true, violations: []}
      if (th.passed) {
        const structural = structuralReview(decision)
        let ext
        const ratified = p.ratifies ? parse(one("SELECT * FROM leg_records WHERE kind='result' AND item=?", p.ratifies)) : null
        try { ext = review(decision, {rules, session: id, roster_heads: b.roster_heads, roster_weight: b.roster_weight, proposal_recorded: ratified?.body.outcome === 'passed'}) ?? {ok: false, violations: [rule('review_returned_nothing')]} }
        catch { ext = {ok: false, violations: [rule('review_failed')]} }   // fail closed
        rv = {ok: !structural.length && ext.ok === true, violations: [...structural.map(rule), ...(ext.violations ?? [])]}
        if (!rv.ok) outcome = 'blocked'
      }
      const body = {outcome, type: decision.type, stage: p.threshold, tally, threshold: th, review: rv}
      if (outcome === 'passed') {
        if (it.kind === 'motion') body.escalated_to = openExtraordinary(id, it)
        else if (p.threshold === 'amendment_proposal') {
          // Separate recorded stage: ratification is filed for the next regular major session (procedure, not a new proposal).
          const next = nextOfKind('major', Math.max(t, b.close_at))
          const n = itemsOf(next).length + 1
          const rItem = next + '#' + n
          append('proposal', {session: next, item: rItem, actor: it.actor, body: {...stripFiling(p), threshold: 'amendment_ratification', target: next, filed_by: 'procedure', ratifies: it.item}})
          body.ratification_item = rItem
        } else body.decision = {...decision, status: p.threshold === 'amendment_ratification' ? 'ratified_pending_owner_approval' : 'adopted', advisory: true}
      }
      append('result', {session: id, item: it.item, actor: it.actor, body})
      results.push({item: it.item, type: decision.type, outcome})
    }
    const attendance = b.roster.map(m => ({id: m.id, present: items.length ? items.every(it => ballots.some(x => x.item === it.item && x.actor === m.id)) : acks.has(m.id)}))
    for (const a of attendance.filter(a => !a.present)) {
      const [cause, ev] = inferCause(a.id, o, t)
      append('missed', {session: id, actor: a.id, body: {cause, cause_basis: 'inferred', evidence: ev, items_outstanding: items.filter(it => !ballots.some(x => x.item === it.item && x.actor === a.id)).length}})
    }
    append('session_close', {session: id, body: {closed_at: t, close_due: b.close_at, late_by_s: Math.max(0, t - b.close_at), items: items.length, present: attendance.filter(a => a.present).length,
      roster_heads: b.roster_heads, attendance, results}})
    for (const m of b.roster) notify(m.id, id, 'result', {kind, results, present: attendance.find(a => a.id === m.id).present})
    if (kind !== 'mini') try { onPublicResult({kind, slot: b.slot_start, opened_at: b.opened_at, closed_at: t, roster_heads: b.roster_heads, present: attendance.filter(a => a.present).length, results: results.map(({type, outcome}) => ({type, outcome}))}) } catch {}
  }
  const rule = r => typeof r === 'string' ? {rule: r, immutable: false, message: 'structural review: ' + r.replace(/_/g, ' ')} : r
  const stripFiling = ({target, filed_by, escalated_from, ratifies, ...rest}) => rest

  function nextOfKind(kind, after) {
    let s = Math.floor(after / t0.slot) * t0.slot + t0.slot
    for (let i = 0; i < 96; i++, s += t0.slot) if (kind === 'any' || slotKind(s, t0) === kind) return sessionId(s)
    throw coded('E_INTERNAL', 'no ' + kind + ' slot in the next day')
  }

  // Opens/closes sessions at slot boundaries using the daemon clock only. Caller holds a transaction. Idempotent.
  function tick() {
    const t = now(), cur = t - t % t0.slot
    const last = one('SELECT max(slot) s FROM leg_records WHERE slot IS NOT NULL').s
    if (last !== null && last !== undefined && cur < last) return {clock_behind: true}   // never reopen, never backdate
    // First run: start with the current slot only if it can still be held; nothing is recorded for time before the legislature existed.
    let from = last === null || last === undefined ? (t < cur + t0.close ? cur : cur + t0.slot) : last + t0.slot
    if ((cur - from) / t0.slot > MAX_CATCHUP_SLOTS) {
      append('gap', {body: {from_slot: from, to_slot: cur - MAX_CATCHUP_SLOTS * t0.slot - t0.slot, cause: 'scheduling_failure', cause_basis: 'inferred', evidence: 'service_not_running', detected_at: t}})
      from = cur - MAX_CATCHUP_SLOTS * t0.slot
    }
    for (let s = from; s <= cur; s += t0.slot) { if (t < s + t0.close) open(s); else notHeld(s) }
    for (const o of openSessions().sort((a, b) => a.body.close_at - b.body.close_at || a.seq - b.seq)) {
      const b = o.body
      if (t >= b.close_at) { close(o); continue }
      const seated = seats(o).roster
      if (t >= b.ballot_open_at) for (const m of seated) notify(m.id, o.session, 'ballot_window_open', {close_at: b.close_at})
      if (t >= b.close_at - t0.closing_soon_before) for (const m of seated) if (!presentNow(o, m.id)) notify(m.id, o.session, 'closing_soon', {close_at: b.close_at, obligation: 'outstanding'})
    }
    return {}
  }
  function presentNow(o, project) {
    const items = itemsOf(o.session)
    if (!items.length) return !!one("SELECT 1 FROM leg_records WHERE kind='ack' AND session=? AND actor=?", o.session, project)
    return items.every(it => one("SELECT 1 FROM leg_records WHERE kind='ballot' AND session=? AND item=? AND actor=?", o.session, it.item, project))
  }
  // Seconds until the next boundary this module acts on (slot start, ballot window, closing-soon, close), for an aligned timer.
  function nextBoundary() {
    const t = now(), cands = [t - t % t0.slot + t0.slot]
    for (const o of openSessions()) for (const x of [o.body.ballot_open_at, o.body.close_at - t0.closing_soon_before, o.body.close_at]) if (x > t) cands.push(x)
    return Math.min(...cands) - t
  }

  // ---- validation shared by propose and escalate ----
  function proposalBody(ctx, a, input, sessionKind) {
    check(Object.hasOwn(TYPES, a.type), 'unknown proposal type')
    check(typeof a.rationale === 'string' && words(a.rationale) >= 1 && words(a.rationale) <= 150, 'rationale must be 1-150 words')
    const scope = {level: a.scope.level}
    if (a.scope.level === 'pool') { check(a.scope.pool, 'scope.pool is required for level pool'); scope.pool = a.scope.pool }
    if (a.scope.level === 'projects') {
      check(a.scope.projects?.length, 'scope.projects is required for level projects')
      scope.projects = [...new Set(a.scope.projects.map(input))]
      for (const p of scope.projects) check(knownProject(p), 'unknown project', 'E_NOT_FOUND')
    }
    let terms = null
    if (a.terms) {
      terms = {pool: a.terms.pool, points: a.terms.points}
      for (const k of ['from', 'to']) if (a.terms[k] !== undefined) { terms[k] = input(a.terms[k]); check(knownProject(terms[k]), 'unknown project', 'E_NOT_FOUND') }
      check(!terms.from || terms.from !== terms.to, 'terms.from and terms.to must differ')
    }
    check(sessionKind !== 'mini' || a.duration_s <= MINI_MAX_DURATION_S, `mini decisions are temporary: duration_s at most ${MINI_MAX_DURATION_S}`)
    const basis = pickBasis(a.basis, BASIS_FIELDS)
    return {type: a.type, scope, duration_s: a.duration_s, effective_at: a.effective_at ?? null, implementation: {...a.implementation}, terms, rationale: a.rationale, basis: basis ?? null}
  }
  function liveSession(id, t) {
    const o = openRecord(id)
    if (!o) {
      if (one("SELECT 1 FROM leg_records WHERE kind='not_held' AND session=?", id)) throw coded('E_PHASE', 'session was not held')
      const ps = regular(id)
      check(ps && ps.start + t0.close > t, 'unknown session', 'E_NOT_FOUND')
      throw coded('E_PHASE', 'session is not open yet')
    }
    check(!closeRecord(id), 'session is closed', 'E_PHASE')
    check(t < o.body.close_at, 'session is closing: ballots are no longer accepted', 'E_PHASE')
    return o
  }
  function regular(id) {
    const ps = parseSession(id)
    if (!ps || ps.kind === 'extraordinary' || !Number.isFinite(ps.start) || ps.start % t0.slot) return null
    try { return slotKind(ps.start, t0) === ps.kind ? ps : null } catch { return null }
  }
  const onRoster = (o, project, trigger) => check(freeze(o, trigger).roster.some(m => m.id === project), 'not on the frozen roster of this session (the roster is fixed when its first proposal, ballot, acknowledgment or motion is recorded)', 'E_FORBIDDEN')

  // ---- views (real ids; the daemon's shape() pseudonymizes and redacts for non-owner callers) ----
  const pub = r => ({seq: r.seq, at: r.t})
  function itemView(it) {
    const {target, filed_by, ...p} = it.body
    return {item: it.item, kind: it.kind, author: it.actor, filed_by, ...p, ...pub(it)}
  }
  function sessionView(id, viewer) {
    const t = now()
    const nh = parse(one("SELECT * FROM leg_records WHERE kind='not_held' AND session=?", id))
    if (nh) return {session: id, status: 'not_held', ...nh.body, ...pub(nh)}
    const o = openRecord(id)
    if (!o) {
      const ps = regular(id)
      check(ps, 'unknown session', 'E_NOT_FOUND')
      return {session: id, status: ps.start > t ? 'scheduled' : 'not_recorded', kind: ps.kind, slot_start: ps.start, items: itemsOf(id).map(itemView)}
    }
    const c = closeRecord(id), b = o.body, st = seats(o)
    const results = Object.fromEntries(q("SELECT * FROM leg_records WHERE session=? AND kind='result'", id).map(parse).map(r => [r.item, r.body]))
    const ballots = ballotsOf(id)
    const items = itemsOf(id).map(it => ({...itemView(it), ballots: ballots.filter(x => x.item === it.item).map(x => ({actor: x.actor, choice: x.body.choice, ...pub(x)})), result: results[it.item] ?? null}))
    const missed = q("SELECT * FROM leg_records WHERE session=? AND kind='missed' ORDER BY seq", id).map(parse)
    const explained = q("SELECT * FROM leg_records WHERE session=? AND kind='cause_statement' ORDER BY seq", id).map(parse)
    const phase = phaseOf(o, t)
    return {session: id, status: c ? 'closed' : 'open', kind: b.kind, phase, slot_start: b.slot_start, opened_at: b.opened_at, late_by_s: b.late_by_s,
      ballot_open_at: b.ballot_open_at, close_at: b.close_at, effective_default: b.effective_default, escalated_from: b.escalated_from, resource_docket: b.resource_docket ?? null,
      seconds_to_next_phase: phase === 'deliberation' ? b.ballot_open_at - t : phase === 'ballot' ? b.close_at - t : null,
      roster: st.roster, roster_heads: st.roster_heads, roster_weight: st.roster_weight, roster_frozen: !st.provisional, roster_frozen_at: st.frozen_at, roster_freeze_trigger: st.trigger, items,
      acks: acksOf(id).map(a => ({actor: a.actor, capacity: a.body.capacity, note: a.body.note ?? null, ...pub(a)})),
      attendance: c ? c.body.attendance : st.roster.map(m => ({id: m.id, present: presentNow(o, m.id), provisional: true})),
      missed: missed.map(m => ({actor: m.actor, ...m.body, ...pub(m), documented: explained.filter(e => e.actor === m.actor).map(e => ({cause: e.body.cause, note: e.body.note ?? null, cause_basis: 'documented', actor: e.actor, ...pub(e)}))})),
      closed: c ? {closed_at: c.body.closed_at, late_by_s: c.body.late_by_s, present: c.body.present} : null,
      your_obligations: viewer ? obligations(o, viewer) : undefined}
  }
  function obligations(o, project) {
    if (!seats(o).roster.some(m => m.id === project)) return {on_roster: false}
    const items = itemsOf(o.session)
    if (!items.length) return {on_roster: true, ack_needed: !one("SELECT 1 FROM leg_records WHERE kind='ack' AND session=? AND actor=?", o.session, project)}
    return {on_roster: true, ballots_needed: items.filter(it => !one("SELECT 1 FROM leg_records WHERE kind='ballot' AND session=? AND item=? AND actor=?", o.session, it.item, project)).map(it => it.item)}
  }

  // ---- handlers ----
  const H = {
    legislature_agenda: ctx => tx(() => {
      tick()
      const t = now()
      const upcoming = [...new Set([nextOfKind('any', t), nextOfKind('major', t)])].map(id => ({session: id, kind: kindOfSession(id), slot_start: parseSession(id).start, items: itemsOf(id).map(itemView)}))
      return {now: t, cadence: {session_minutes: rules.cadence.session_minutes, major_at_minutes: rules.cadence.major_at_minutes, mini_at_minutes: rules.cadence.mini_at_minutes, timezone: 'UTC'},
        phases: {deliberation: [0, t0.ballot_open], ballot: [t0.ballot_open, t0.close], close_at: t0.close, extraordinary: {deliberation_s: t0.extra_deliberation, ballot_s: t0.extra_ballot}},
        open: openSessions().map(o => sessionView(o.session, ctx.project ?? null)), upcoming, rules_status: rules.status,
        note: 'Every representative on a session roster must ballot on every item, or acknowledge a session with no business. Silence is recorded as missed, never as abstention. Records are advisory and immutable.'}
    }),
    legislature_propose: (ctx, a, rid) => tx(() => {
      representative(ctx, a.rep_session)
      tick()
      const t = now(), input = ctx.input ?? (x => x)
      const need = TYPES[a.type]
      let target = a.target
      if (target === undefined) target = nextOfKind(need === 'major' ? 'major' : 'any', t)
      check(kindOfSession(target) !== 'extraordinary', 'proposals are filed for a regular future session (extraordinary sessions consider only their escalated subject)')
      const ps = regular(target)
      check(ps, 'target is not a session of the constitution cadence (major at :00, mini at the other quarter hours)')
      check(ps.start > t, 'agenda for ' + target + ' is frozen (agendas freeze at session open)', 'E_PHASE')
      check(ps.start <= t + 7 * 86400, 'target session is more than 7 days ahead')
      check(!(ps.kind === 'mini' && need === 'major'), `type ${a.type} is major-only and cannot be filed for mini session ${target}; file it for the next major session (${nextOfKind('major', t)})`)
      const body = proposalBody(ctx, a, input, ps.kind)
      check(body.effective_at === null || body.effective_at >= ps.start + t0.slot, 'effective_at would be retroactive: decisions of ' + target + ' take effect no earlier than ' + (ps.start + t0.slot))
      const existing = itemsOf(target)
      check(existing.length < MAX_ITEMS_PER_SESSION, 'session agenda is full', 'E_RATE_LIMIT')
      check(existing.filter(r => r.actor === ctx.project).length < MAX_PROPOSALS_PER_PROJECT, 'at most ' + MAX_PROPOSALS_PER_PROJECT + ' proposals per project per session', 'E_RATE_LIMIT')
      const item = target + '#' + (existing.length + 1)
      const r = append('proposal', {session: target, item, actor: ctx.project, body: {...body, threshold: a.type === 'amendment' ? 'amendment_proposal' : 'ordinary', target, filed_by: 'representative'}})
      audit(ctx.project, 'legislature_propose', rid, {item, type: a.type})
      return {item, session: target, kind: ps.kind, threshold: r.body.threshold, opens_at: ps.start, seq: r.seq}
    }),
    legislature_ballot: (ctx, a, rid) => tx(() => {
      representative(ctx, a.rep_session)
      tick()
      const t = now(), o = liveSession(a.session, t)
      onRoster(o, ctx.project, 'ballot')
      check(t >= o.body.ballot_open_at, 'ballot window opens at ' + o.body.ballot_open_at, 'E_PHASE')
      const it = itemsOf(a.session).find(r => r.item === a.item)
      check(it, 'unknown item', 'E_NOT_FOUND')
      check(!one("SELECT 1 FROM leg_records WHERE kind='ballot' AND session=? AND item=? AND actor=?", a.session, a.item, ctx.project), 'one ballot per representative per item (ballots are final)', 'E_CONFLICT')
      const r = append('ballot', {session: a.session, item: a.item, actor: ctx.project, body: {choice: a.choice, rep_session: a.rep_session}})
      audit(ctx.project, 'legislature_ballot', rid, {session: a.session, item: a.item})
      return {recorded: true, session: a.session, item: a.item, choice: a.choice, seq: r.seq, obligations: obligations(o, ctx.project)}
    }),
    legislature_ack: (ctx, a, rid) => tx(() => {
      representative(ctx, a.rep_session)
      tick()
      const t = now(), o = liveSession(a.session, t)
      onRoster(o, ctx.project, 'acknowledgment')
      check(!itemsOf(a.session).length, 'this session has business: ballot on every item instead (an acknowledgment is only for sessions with no items)', 'E_CONFLICT')
      const cap = Object.fromEntries(['allowance_used_pct', 'allowance_remaining_pct', 'projection_pct', 'ready_work'].map(k => [k, a.capacity[k] ?? 'unknown']))
      for (const k of Object.keys(CAPACITY_ENUMS)) cap[k] = a.capacity[k]
      const r = append('ack', {session: a.session, actor: ctx.project, body: {capacity: cap, note: a.note ?? null, rep_session: a.rep_session}})
      audit(ctx.project, 'legislature_ack', rid, {session: a.session})
      return {recorded: true, session: a.session, attendance: 'present', seq: r.seq}
    }),
    legislature_escalate: (ctx, a, rid) => tx(() => {
      representative(ctx, a.rep_session)
      tick()
      const t = now(), o = liveSession(a.session, t)
      check(o.body.kind === 'mini', 'only a mini session can be escalated to an extraordinary major session')
      onRoster(o, ctx.project, 'motion')
      check(t < o.body.ballot_open_at, 'escalation motions are filed during deliberation, before the ballot window opens', 'E_PHASE')
      check(typeof a.rationale === 'string' && words(a.rationale) >= 1 && words(a.rationale) <= 150, 'rationale must be 1-150 words')
      const items = itemsOf(a.session)
      if (a.refers_to !== undefined) check(items.some(r => r.item === a.refers_to), 'unknown item', 'E_NOT_FOUND')
      check(items.length < MAX_ITEMS_PER_SESSION && items.filter(r => r.kind === 'motion').length < MAX_MOTIONS_PER_SESSION, 'too many motions in this session', 'E_RATE_LIMIT')
      const subject = proposalBody(ctx, a.subject, ctx.input ?? (x => x), 'major')
      const item = a.session + '#' + (items.length + 1)
      const r = append('motion', {session: a.session, item, actor: ctx.project, body: {threshold: 'escalation', type: 'escalation', rationale: a.rationale, refers_to: a.refers_to ?? null, subject, filed_by: 'representative'}})
      for (const m of seats(o).roster) notify(m.id, a.session, 'agenda_amended', {item, kind: 'escalation_motion', ballot_open_at: o.body.ballot_open_at}, item)
      audit(ctx.project, 'legislature_escalate', rid, {session: a.session, item})
      return {item, session: a.session, threshold: 'escalation', seq: r.seq, note: 'Needs 2/3 of all representatives and 2/3 of total weight. Passing opens an extraordinary session; it does not enact the subject.'}
    }),
    legislature_explain: (ctx, a, rid) => tx(() => {
      representative(ctx, a.rep_session)
      tick()
      const m = parse(one("SELECT * FROM leg_records WHERE kind='missed' AND session=? AND actor=?", a.session, ctx.project))
      check(m, 'no missed-participation record of yours for this session', 'E_NOT_FOUND')
      check(one("SELECT count(*) n FROM leg_records WHERE kind='cause_statement' AND session=? AND actor=?", a.session, ctx.project).n < MAX_EXPLANATIONS, 'explanation limit reached', 'E_RATE_LIMIT')
      const r = append('cause_statement', {session: a.session, actor: ctx.project, body: {missed_seq: m.seq, cause: a.cause, note: a.note ?? null, cause_basis: 'documented'}})
      audit(ctx.project, 'legislature_explain', rid, {session: a.session, cause: a.cause})
      return {recorded: true, session: a.session, cause: a.cause, attendance: 'missed (unchanged)', seq: r.seq}
    }),
    legislature_session: (ctx, a) => tx(() => { tick(); return sessionView(a.session, ctx.project ?? null) }),
    legislature_history: (ctx, a) => tx(() => {
      tick()
      const from = a.from ?? 0, to = a.to ?? 4e9, limit = a.limit ?? 50
      const kinds = a.outcome === 'not_held' ? ['not_held'] : a.outcome || a.type ? ['result'] : ['result', 'not_held']
      const like = a.kind === 'extraordinary' ? '%/extraordinary-%' : a.kind ? '%/' + a.kind : '%'
      const rows = q(`SELECT * FROM leg_records WHERE kind IN (${kinds.map(() => '?').join(',')}) AND t>=? AND t<=? AND seq<? AND session LIKE ?
        AND (? IS NULL OR kind<>'result' OR json_extract(body,'$.outcome')=?) AND (? IS NULL OR json_extract(body,'$.type')=?) ORDER BY seq DESC LIMIT ?`,
        ...kinds, from, to, a.before ?? 1e12, like, a.outcome ?? null, a.outcome ?? null, a.type ?? null, a.type ?? null, limit + 1).map(parse)
      const page = rows.slice(0, limit)
      return {results: page.map(r => r.kind === 'not_held' ? {session: r.session, kind: kindOfSession(r.session), outcome: 'not_held', cause: r.body.cause, cause_basis: r.body.cause_basis, ...pub(r)}
        : {session: r.session, kind: kindOfSession(r.session), item: r.item, author: r.actor, ...r.body, ...pub(r)}), next_before: rows.length > limit ? page.at(-1).seq : null}
    }),
    legislature_attendance: (ctx, a) => tx(() => {
      tick()
      const to = a.to ?? now(), from = a.from ?? to - 86400
      const closes = q("SELECT * FROM leg_records WHERE kind='session_close' AND t>=? AND t<=? ORDER BY seq", from, to).map(parse)
      const missed = q("SELECT * FROM leg_records WHERE kind='missed' AND t>=? AND t<=?", from, to).map(parse)
      const per = {}
      for (const c of closes) for (const x of c.body.attendance) { const p = per[x.id] ??= {id: x.id, on_roster: 0, present: 0, missed: 0, missed_by_cause: {}}; p.on_roster++; x.present ? p.present++ : p.missed++ }
      const byCause = Object.fromEntries(CAUSES.map(c => [c, 0]))
      for (const m of missed) { byCause[m.body.cause]++; const p = per[m.actor]; if (p) p.missed_by_cause[m.body.cause] = (p.missed_by_cause[m.body.cause] ?? 0) + 1 }
      const seats = closes.reduce((s, c) => s + c.body.roster_heads, 0), present = closes.reduce((s, c) => s + c.body.present, 0)
      const rate = (n, d) => d ? Math.round(n / d * 10000) / 10000 : null   // no seats = unknown, never 0
      const notHeldN = one("SELECT count(*) n FROM leg_records WHERE kind='not_held' AND t>=? AND t<=?", from, to).n
      return {from, to, sessions_held: closes.length, sessions_not_held: notHeldN, roster_seats: seats, present, participation_rate: rate(present, seats),
        missed_by_cause: byCause, representatives: Object.values(per).map(p => ({...p, participation_rate: rate(p.present, p.on_roster)})),
        note: 'Rates count only sessions that were held and closed. Missed causes are inferred conservatively unless a representative documented one; not-held slots have no roster and are counted separately.'}
    }),
    legislature_inbox: (ctx, a) => tx(() => {
      tick()
      const limit = a.limit ?? 50
      const rows = q('SELECT seq,t,session,event,ref,body FROM leg_inbox WHERE project=? AND seq>? ORDER BY seq LIMIT ?', ctx.project, a.after ?? 0, limit + 1)
      const page = rows.slice(0, limit).map(r => ({cursor: r.seq, at: r.t, session: r.session, event: r.event, ref: r.ref || null, ...JSON.parse(r.body)}))
      return {events: page, cursor: page.length ? page.at(-1).cursor : (a.after ?? 0), more: rows.length > limit}
    }),
    legislature_verify: () => verify(),
    legislature_analytics: (ctx, a) => tx(() => {
      tick()
      return analyze({q, one, now: now(), days: a.days ?? DEFAULT_DAYS, causes: CAUSES, viewer: ctx.kind === 'owner' ? null : {project: ctx.project ?? null}})
    }),
    legislature_implemented: (ctx, a, rid) => tx(() => {
      check(ctx.kind === 'owner' || ctx.kind === 'project', 'only the owner or the proposing project may record an implementation', 'E_FORBIDDEN')
      const it = parse(one("SELECT * FROM leg_records WHERE kind IN ('proposal','motion') AND item=?", a.proposal))
      check(it, 'unknown proposal', 'E_NOT_FOUND')
      check(ctx.kind === 'owner' || it.actor === ctx.project, 'only the proposer or the owner may record an implementation', 'E_FORBIDDEN')
      const r = parse(one("SELECT * FROM leg_records WHERE kind='result' AND item=?", a.proposal))
      check(r?.body.outcome === 'passed' && r.body.decision, 'only a passed decision can be recorded as implemented', 'E_CONFLICT')
      check(one("SELECT count(*) n FROM leg_records WHERE kind='implementation' AND item=?", a.proposal).n < MAX_IMPLEMENTATIONS, 'implementation record limit reached for this decision', 'E_RATE_LIMIT')
      const w = a.evidence.trim()
      check(w.length > 0, 'evidence is required')
      const rec = append('implementation', {session: it.session, item: a.proposal, actor: ctx.kind === 'owner' ? 'owner' : ctx.project, body: {evidence: w, by: ctx.kind}})
      audit(ctx.kind === 'owner' ? 'owner' : ctx.project, 'legislature_implemented', rid, {item: a.proposal})
      return {recorded: true, proposal: a.proposal, status: 'verified', seq: rec.seq, note: 'advisory evidence record; append-only'}
    }),
  }
  // Ids are validated exactly here (the schema bounds only their length).
  for (const [op, fn] of Object.entries(H)) H[op] = (ctx, a = {}, rid) => {
    for (const k of ['session', 'target']) if (a[k] !== undefined) check(SESSION_RE.test(a[k]), k + ' must be a session id such as 2026-12-23T14:15Z/mini')
    for (const k of ['item', 'refers_to', 'proposal']) if (a[k] !== undefined) check(ITEM_RE.test(a[k]), k + ' must be an item id such as 2026-12-23T14:15Z/mini#1')
    return fn(ctx, a, rid)
  }
  // Head anchor {records, head}, persisted OUTSIDE the database (anchor.read()/anchor.write(obj)), so deleting the newest records
  // (which leaves a valid shorter chain) is detectable. syncAnchor() runs after commits, never inside a transaction that may roll back,
  // and only advances while the chain still contains the anchored head. A lagging anchor (crash before sync) is harmless; one ahead of the chain fails verify.
  let anchored = null
  const hashAt = seq => one('SELECT hash FROM leg_records WHERE seq=?', seq)?.hash
  function syncAnchor() {
    if (!anchor || db.isTransaction) return
    const last = one('SELECT seq,hash FROM leg_records ORDER BY seq DESC LIMIT 1')
    if (!last || (anchored && last.seq <= anchored.records)) return
    anchored ??= anchor.read() ?? {records: 0, head: GENESIS}
    if (anchored.records > 0 && hashAt(anchored.records) !== anchored.head) return   // tampered: leave the anchor for verify() to report
    anchor.write(anchored = {records: last.seq, head: last.hash})
  }
  function checkAnchor(n) {
    if (!anchor) return null
    let a
    try { a = anchor.read() } catch { return 'head anchor file is unreadable or corrupt' }
    if (!a || !(a.records > 0)) return null
    if (n < a.records) return `tail truncated: head anchor records ${a.records}, chain has ${n}`
    if (hashAt(a.records) !== a.head) return 'chain differs from the head anchor (history rewritten)'
    return null
  }
  function verify() {
    let prev = GENESIS, n = 0
    for (const r of db.prepare('SELECT * FROM leg_records ORDER BY seq').iterate()) {
      n++
      if (r.seq !== n) return {ok: false, records: n - 1, first_bad_seq: r.seq, problem: 'sequence gap (a record is missing)'}
      if (r.prev_hash !== prev) return {ok: false, records: n - 1, first_bad_seq: r.seq, problem: 'prev_hash does not link to the previous record'}
      let body
      try { body = JSON.parse(r.body) } catch { return {ok: false, records: n - 1, first_bad_seq: r.seq, problem: 'body is not valid JSON'} }
      if (rowHash(prev, {...r, body}) !== r.hash) return {ok: false, records: n - 1, first_bad_seq: r.seq, problem: 'hash mismatch (record altered)'}
      prev = r.hash
    }
    const trig = q("SELECT name FROM sqlite_master WHERE type='trigger' AND name IN ('leg_records_no_update','leg_records_no_delete')").length
    const bad = checkAnchor(n)
    if (bad) return {ok: false, records: n, problem: bad, head: prev, immutability_triggers: trig === 2 ? 'present' : 'MISSING'}
    return {ok: trig === 2, records: n, head: prev, immutability_triggers: trig === 2 ? 'present' : 'MISSING'}
  }
  // Routine resource request: an append-only record with no ballot and no effect (see lib/legresources.mjs).
  const recordRoutine = (actor, body) => append('resource_routine', {actor, body})
  return {tick, nextBoundary, handlers: H, verify, syncAnchor, sessionView, recordRoutine}
}
