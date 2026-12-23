// Legislature module in isolation: in-memory SQLite, injected clock, roster, representative check and evidence.
// Covers cadence, exact threshold boundaries (stand-in for lib/constitution.mjs), cause inference, the hash chain and triggers.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import {createLegislature, constitutionalReview, reviewFlags, isChainCollision, decisionKind, MIGRATION_SQL, slotKind, sessionId, timing, TYPES, canonical, rowHash, GENESIS, structuralReview, CAUSES} from '../lib/legislature.mjs'
import {threshold, RULES, sessionAt} from '../lib/constitution.mjs'
import {check} from '../lib/schema.mjs'

const DAY0 = Date.UTC(2026, 11, 23) / 1000          // 2026-12-23T00:00Z
const RULES_JSON = JSON.parse(readFileSync(new URL('../lib/constitution-rules.json', import.meta.url), 'utf8'))

function world({n = 5, weights = [], review, onPublicResult, startedAt = 0, evidence = {}, db: shared} = {}) {
  const db = shared ?? new DatabaseSync(':memory:')
  if (!shared) db.exec(MIGRATION_SQL)
  let clock = DAY0 + 10
  const now = () => clock
  const tx = fn => { if (db.isTransaction) return fn(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e } }
  const ids = Array.from({length: n}, (_, i) => 'rep' + (i + 1))
  let roster = Object.fromEntries(ids.map((id, i) => [id, {weight: weights[i] ?? 10}]))
  const keeperSessions = new Set(['keeper-1'])
  const published = []
  const ev = {authFailures: () => false, providerExhausted: () => false, liveSession: () => true, ...evidence}
  const L = createLegislature({db, now, tx, roster: () => roster, startedAt, review, evidence: ev,
    representative: (ctx, s) => { check(ctx.kind === 'project', 'no', 'E_FORBIDDEN'); check(!keeperSessions.has(s), 'keeper', 'E_FORBIDDEN') },
    knownProject: id => ids.includes(id), onPublicResult: s => { published.push(s); onPublicResult?.(s) }})
  const as = id => (op, a = {}) => L.handlers[op]({kind: 'project', project: id}, {rep_session: 's-' + id, ...a})
  const code = fn => { try { fn(); return null } catch (e) { return e.code } }
  return {db, L, ids, as, code, published, set: t => { clock = t }, get t() { return clock }, setRoster: r => { roster = r }, tick: () => tx(() => L.tick())}
}
const P = (over = {}) => ({type: 'coordination', scope: {level: 'organization'}, duration_s: 900, implementation: {mechanism: 'advisory_record', owner_action_required: false}, rationale: 'align the build windows', ...over})
const rec = (db, kind) => db.prepare('SELECT * FROM leg_records WHERE kind=? ORDER BY seq').all(kind).map(r => ({...r, body: JSON.parse(r.body)}))

test('cadence: 96 sessions per UTC day, major exactly at :00, ids deterministic and unique, timing from the rules file', () => {
  const t = timing()
  assert.equal(t.slot, RULES_JSON.cadence.session_minutes * 60)
  assert.deepEqual([t.ballot_open, t.close], [480, 780])
  const ids = Array.from({length: 96}, (_, i) => sessionId(DAY0 + i * t.slot))
  assert.equal(new Set(ids).size, 96)
  assert.equal(ids.filter(x => x.endsWith('/major')).length, 24)
  assert.equal(ids.filter(x => x.endsWith('/mini')).length, 72)
  for (const id of ids.filter(x => x.endsWith('/major'))) assert.match(id, /T\d{2}:00Z\/major$/)
  assert.equal(ids[0], '2026-12-23T00:00Z/major'); assert.equal(ids[1], '2026-12-23T00:15Z/mini'); assert.equal(ids[95], '2026-12-23T23:45Z/mini')
  assert.throws(() => slotKind(DAY0 + 7 * 60), /cadence/)
  // the mandated classification is total over the proposal types
  for (let i = 0; i < 96; i++) assert.equal(slotKind(DAY0 + i * t.slot), sessionAt((DAY0 + i * t.slot) * 1000).kind, 'agrees with constitution sessionAt')
  assert.deepEqual(Object.keys(TYPES).filter(k => TYPES[k] === 'major').sort(), ['allocation_policy', 'amendment', 'dispute', 'infrastructure', 'policy', 'strategy'])
})

test('a day of ticks with the injected clock opens and closes exactly 96 sessions with the right kinds', () => {
  const w = world({n: 2})
  for (let i = 0; i < 96; i++) {
    w.set(DAY0 + i * 900 + 1); w.tick()
    const sid = sessionId(DAY0 + i * 900)
    w.as('rep1')('legislature_ack', {session: sid, capacity: {compute: 'available', surplus_deficit: 'balanced', bottleneck: 'none', ready_work: 3}})
    w.set(DAY0 + i * 900 + 780); w.tick()
  }
  const opens = rec(w.db, 'session_open'), closes = rec(w.db, 'session_close')
  assert.equal(opens.length, 96); assert.equal(closes.length, 96)
  assert.equal(opens.filter(o => o.body.kind === 'major').length, 24)
  for (const o of opens) assert.equal(o.body.kind === 'major', (o.slot / 60) % 60 === 0)
  assert.equal(rec(w.db, 'not_held').length, 0)
  // rep1 attended every session; rep2 never did and is recorded missed each time (silence is not abstention)
  const missed = rec(w.db, 'missed')
  assert.equal(missed.length, 96); assert.ok(missed.every(m => m.actor === 'rep2' && CAUSES.includes(m.body.cause) && m.body.cause_basis === 'inferred'))
  const att = w.as('rep1')('legislature_attendance', {from: DAY0, to: DAY0 + 86400})
  assert.equal(att.sessions_held, 96); assert.equal(att.roster_seats, 192); assert.equal(att.present, 96); assert.equal(att.participation_rate, 0.5)
  assert.equal(att.representatives.find(r => r.id === 'rep1').participation_rate, 1)
  assert.equal(w.L.verify().ok, true)
})

test('constitution threshold() as used by the tally: exact boundaries for every kind, both chambers, whole-roster denominators', () => {
  const T = (kind, n, W, y, yw) => threshold(kind, {headcountRoster: n, weightRoster: W, yesHeads: y, yesWeight: yw})
  // ordinary: strict majority of BOTH chambers
  assert.equal(T('ordinary', 4, 40, 2, 20).passed, false)      // exactly half fails
  assert.equal(T('ordinary', 4, 40, 3, 30).passed, true)
  assert.equal(T('ordinary', 5, 50, 3, 30).passed, true)
  assert.equal(T('ordinary', 5, 50, 3, 25).passed, false)      // heads pass, weight exactly half fails
  assert.equal(T('ordinary', 5, 51, 2, 50).passed, false)      // weight passes, heads fail
  assert.deepEqual([T('ordinary', 4, 40, 0, 0).need_heads, T('ordinary', 4, 41, 0, 0).need_weight_exact], [3, '41/2'])
  // escalation and amendment proposal: two-thirds, inclusive
  for (const k of ['escalation', 'amendment_proposal']) {
    assert.equal(T(k, 3, 30, 2, 20).passed, true)
    assert.equal(T(k, 6, 60, 4, 40).passed, true)
    assert.equal(T(k, 6, 60, 3, 60).passed, false)
    assert.equal(T(k, 6, 60, 4, 39).passed, false)
    assert.equal(T(k, 5, 50, 4, 40).need_heads, 4)
  }
  // amendment ratification: three-fourths, inclusive
  assert.equal(T('amendment_ratification', 4, 40, 3, 30).passed, true)
  assert.equal(T('amendment_ratification', 4, 40, 2, 40).passed, false)
  assert.equal(T('amendment_ratification', 8, 80, 6, 60).passed, true)
  assert.equal(T('amendment_ratification', 8, 80, 5, 79).passed, false)
  assert.equal(T('amendment_ratification', 5, 50, 4, 38).passed, true)     // 38*4=152 >= 150
  assert.equal(T('amendment_ratification', 5, 50, 4, 37).passed, false)
  assert.equal(T('ordinary', 0, 0, 0, 0).passed, false)                 // an empty roster passes nothing
  assert.throws(() => T('nonsense', 1, 1, 1, 1), /unknown threshold/)
  assert.throws(() => T('ordinary', 1, 1, 0.5, 1), /integer/)
  // the values come from the rules file
  assert.equal(T('ordinary', 3, 3, 0, 0).heads_strict, RULES.thresholds.ordinary.headcount.strict)
})

test('proposal filing: next session of the right kind, major-only types refused for minis, frozen agendas, no retroactivity', () => {
  const w = world()
  w.set(DAY0 + 100)        // inside the 00:00 major
  const a = w.as('rep1')
  const r = a('legislature_propose', P())
  assert.equal(r.session, '2026-12-23T00:15Z/mini')
  const m = a('legislature_propose', P({type: 'policy'}))
  assert.equal(m.session, '2026-12-23T01:00Z/major')
  assert.equal(w.code(() => a('legislature_propose', P({type: 'policy', target: '2026-12-23T00:30Z/mini'}))), 'E_INVALID')
  try { a('legislature_propose', P({type: 'amendment', target: '2026-12-23T00:30Z/mini'})) } catch (e) { assert.match(e.message, /major-only.*next major session \(2026-12-23T01:00Z\/major\)/) }
  assert.equal(w.code(() => a('legislature_propose', P({target: '2026-12-23T00:00Z/major'}))), 'E_PHASE')            // already open: frozen
  assert.equal(w.code(() => a('legislature_propose', P({target: '2026-12-23T00:15Z/major'}))), 'E_INVALID')          // kind mismatch
  assert.equal(w.code(() => a('legislature_propose', P({target: '2026-12-23T00:07Z/mini'}))), 'E_INVALID')           // not a slot
  assert.equal(w.code(() => a('legislature_propose', P({target: 'not-a-session'}))), 'E_INVALID')
  assert.equal(w.code(() => a('legislature_ballot', {session: '2026-12-23T00:00Z/major', item: 'x#1', choice: 'yes'})), 'E_INVALID')
  assert.equal(w.code(() => a('legislature_propose', P({effective_at: DAY0 + 900}))), 'E_INVALID')                   // before T(next)+15m
  assert.equal(w.code(() => a('legislature_propose', P({duration_s: 7200}))), 'E_INVALID')                           // minis are temporary
  assert.equal(w.code(() => a('legislature_propose', P({rationale: ''}))), 'E_INVALID')
  assert.equal(w.code(() => a('legislature_propose', P({terms: {pool: 'claude', from: 'rep2', to: 'rep2', points: 5}}))), 'E_INVALID')
  assert.equal(w.code(() => a('legislature_propose', P({scope: {level: 'projects', projects: ['nope']}}))), 'E_NOT_FOUND')
  assert.equal(w.code(() => w.as('rep1')('legislature_propose', {...P(), rep_session: 'keeper-1'})), 'E_FORBIDDEN')
})

function runSession(w, start, ballots, {proposals = [P()]} = {}) {
  w.set(start - 300)
  const items = proposals.map(p => w.as('rep1')('legislature_propose', {...p, target: sessionId(start)}).item)
  w.set(start + 1); w.tick()
  w.set(start + 480)
  for (const [id, choice] of Object.entries(ballots)) for (const item of items) w.as(id)('legislature_ballot', {session: sessionId(start), item, choice})
  w.set(start + 780); w.tick()
  return {items, results: items.map(i => rec(w.db, 'result').find(r => r.item === i).body)}
}

test('ballots: window enforced, duplicates refused, abstentions attend but are not yes, missing ballots recorded with cause', () => {
  const w = world()
  const S = DAY0 + 900
  w.set(S - 300)
  const {item} = w.as('rep1')('legislature_propose', P({target: sessionId(S)}))
  w.set(S + 5); w.tick()
  const sid = sessionId(S)
  assert.equal(w.code(() => w.as('rep2')('legislature_ballot', {session: sid, item, choice: 'yes'})), 'E_PHASE')   // deliberation
  assert.equal(w.code(() => w.as('rep2')('legislature_ack', {session: sid, capacity: {compute: 'available', surplus_deficit: 'balanced', bottleneck: 'none'}})), 'E_CONFLICT')
  w.set(S + 480)
  w.as('rep1')('legislature_ballot', {session: sid, item, choice: 'yes'})
  assert.equal(w.code(() => w.as('rep1')('legislature_ballot', {session: sid, item, choice: 'no'})), 'E_CONFLICT')  // final, no revisions
  w.as('rep2')('legislature_ballot', {session: sid, item, choice: 'yes'})
  w.as('rep3')('legislature_ballot', {session: sid, item, choice: 'abstain'})
  w.as('rep4')('legislature_ballot', {session: sid, item, choice: 'no'})
  assert.equal(w.code(() => w.as('rep9')('legislature_ballot', {session: sid, item, choice: 'yes'})), 'E_FORBIDDEN')   // not on roster
  assert.equal(w.code(() => w.as('rep5')('legislature_ballot', {session: sid, item: sid + '#9', choice: 'yes'})), 'E_NOT_FOUND')
  w.set(S + 780); w.tick()
  assert.equal(w.code(() => w.as('rep5')('legislature_ballot', {session: sid, item, choice: 'yes'})), 'E_PHASE')    // closed
  const res = rec(w.db, 'result').find(r => r.item === item).body
  assert.deepEqual(res.tally, {yes: 2, no: 1, abstain: 1, missing: 1})
  assert.equal(res.outcome, 'failed')                        // 2 of 5 is not a majority of the whole roster
  assert.deepEqual([res.threshold.need_heads, res.threshold.need_weight_exact, res.threshold.headcount_roster, res.threshold.weight_roster, res.threshold.weight_strict], [3, '25', 5, 50, true])
  const close = rec(w.db, 'session_close').find(c => c.session === sid).body
  assert.deepEqual(close.attendance.filter(a => a.present).map(a => a.id), ['rep1', 'rep2', 'rep3', 'rep4'])
  const missed = rec(w.db, 'missed').filter(m => m.session === sid)
  assert.deepEqual(missed.map(m => [m.actor, m.body.cause, m.body.cause_basis]), [['rep5', 'other_documented', 'inferred']])
  // documented cause later: appended, attendance untouched
  w.as('rep5')('legislature_explain', {session: sid, cause: 'network_interruption', note: 'link down'})
  const v = w.L.sessionView(sid)
  assert.equal(v.attendance.find(a => a.id === 'rep5').present, false)
  assert.equal(v.missed[0].cause, 'other_documented'); assert.equal(v.missed[0].documented[0].cause, 'network_interruption')
  assert.equal(w.code(() => w.as('rep1')('legislature_explain', {session: sid, cause: 'other_documented'})), 'E_NOT_FOUND')
})

test('ordinary decisions: passes at strict majority of both chambers; weights frozen at open; decision carries effect, scope, duration', () => {
  const w = world({weights: [10, 10, 10, 10, 40]})
  const S = DAY0 + 3600
  let r = runSession(w, S, {rep1: 'yes', rep2: 'yes', rep3: 'yes', rep4: 'no', rep5: 'no'}).results[0]
  assert.equal(r.outcome, 'failed'); assert.equal(r.threshold.heads_ok, true); assert.equal(r.threshold.weight_ok, false)   // 30 of 80
  r = runSession(w, S + 900, {rep1: 'yes', rep2: 'yes', rep5: 'yes'}, {proposals: [P({effective_at: S + 2 * 900 + 1800, duration_s: 1800, scope: {level: 'pool', pool: 'claude'}})]}).results[0]
  assert.equal(r.outcome, 'passed')
  assert.deepEqual([r.decision.effective_at, r.decision.expires_at, r.decision.duration_s, r.decision.scope], [S + 2 * 900 + 1800, S + 2 * 900 + 3600, 1800, {level: 'pool', pool: 'claude'}])
  assert.equal(r.decision.status, 'adopted'); assert.equal(r.decision.advisory, true)
  // roster weights frozen at open: a policy change after open does not change the tally
  const S3 = S + 1800
  w.set(S3 - 100); const {item} = w.as('rep1')('legislature_propose', P({target: sessionId(S3)}))
  w.set(S3 + 1); w.tick()
  w.setRoster({rep1: {weight: 1000}, rep2: {weight: 10}, rep3: {weight: 10}, rep4: {weight: 10}, rep5: {weight: 40}})
  w.set(S3 + 480)
  for (const id of ['rep1', 'rep2', 'rep3']) w.as(id)('legislature_ballot', {session: sessionId(S3), item, choice: 'yes'})
  w.set(S3 + 780); w.tick()
  const r3 = rec(w.db, 'result').find(x => x.item === item).body
  assert.equal(r3.threshold.weight_roster, 80); assert.equal(r3.outcome, 'failed')
})

test('escalation: 2/3 + 2/3 opens an extraordinary major session at once; it does not enact; failed motion opens nothing', () => {
  const w = world()
  const S = DAY0 + 900   // 00:15 mini
  w.set(S + 1); w.tick()
  const sid = sessionId(S)
  // major-only subject is fine as the subject of an escalation
  const mo = w.as('rep2')('legislature_escalate', {session: sid, rationale: 'provider outage needs a policy now', subject: P({type: 'policy', duration_s: 86400})})
  w.set(S + 480)
  assert.equal(w.code(() => w.as('rep3')('legislature_escalate', {session: sid, rationale: 'late', subject: P()})), 'E_PHASE')
  for (const id of ['rep1', 'rep2', 'rep3', 'rep4']) w.as(id)('legislature_ballot', {session: sid, item: mo.item, choice: 'yes'})
  w.as('rep5')('legislature_ballot', {session: sid, item: mo.item, choice: 'no'})
  w.set(S + 780); w.tick()
  const res = rec(w.db, 'result').find(r => r.item === mo.item).body
  assert.equal(res.outcome, 'passed'); assert.equal(res.decision, undefined, 'escalation does not enact the subject')
  const xid = res.escalated_to
  assert.match(xid, /^2026-12-23T00:28Z\/extraordinary-1$/)
  const xo = rec(w.db, 'session_open').find(o => o.session === xid).body
  assert.equal(xo.opened_at, S + 780); assert.equal(xo.ballot_open_at, S + 780 + 300); assert.equal(xo.close_at, S + 780 + 600)
  const xf = rec(w.db, 'roster_freeze').find(r => r.session === xid).body
  assert.deepEqual([xf.roster_heads, xf.trigger, xf.frozen_at], [5, 'proposal', S + 780])   // its subject is on the agenda at open
  assert.equal(w.code(() => w.as('rep2')('legislature_escalate', {session: xid, rationale: 'again', subject: P()})), 'E_INVALID')   // only minis escalate
  const inbox = w.as('rep5')('legislature_inbox', {})
  assert.ok(inbox.events.some(e => e.session === xid && e.event === 'agenda_published' && /extraordinary/.test(e.notice)))
  // deliberation, then vote on the subject; concurrent with the next regular session (00:30 mini opens meanwhile)
  w.set(S + 900 + 2); w.tick()
  assert.ok(rec(w.db, 'session_open').some(o => o.session === '2026-12-23T00:30Z/mini'))
  assert.equal(w.code(() => w.as('rep1')('legislature_ballot', {session: xid, item: xid + '#1', choice: 'yes'})), 'E_PHASE')
  w.set(S + 780 + 300)
  for (const id of ['rep1', 'rep2', 'rep3']) w.as(id)('legislature_ballot', {session: xid, item: xid + '#1', choice: 'yes'})
  w.set(S + 780 + 600); w.tick()
  const xr = rec(w.db, 'result').find(r => r.item === xid + '#1').body
  assert.equal(xr.outcome, 'passed'); assert.equal(xr.decision.type, 'policy'); assert.equal(xr.decision.session_kind, 'extraordinary')
  assert.equal(xr.decision.effective_at, DAY0 + 2700)       // next slot boundary after the extraordinary close
  assert.equal(w.published.filter(p => p.kind === 'extraordinary').length, 1)
  assert.equal(w.published.filter(p => p.kind === 'mini').length, 0, 'mini results are not published to the channel')
  // failed escalation: 3 of 5 < 2/3
  const S2 = DAY0 + 2 * 900
  w.set(S2 + 5); w.tick()
  const mo2 = w.as('rep1')('legislature_escalate', {session: sessionId(S2), rationale: 'not urgent enough', subject: P()})
  w.set(S2 + 480)
  for (const id of ['rep1', 'rep2', 'rep3']) w.as(id)('legislature_ballot', {session: sessionId(S2), item: mo2.item, choice: 'yes'})
  w.set(S2 + 780); w.tick()
  assert.equal(rec(w.db, 'result').find(r => r.item === mo2.item).body.outcome, 'failed')
  assert.equal(rec(w.db, 'session_open').filter(o => o.body.kind === 'extraordinary').length, 1)
})

test('amendments: proposal stage 2/3 then a separately recorded ratification stage 3/4 at the next major session', () => {
  const w = world()
  const S = DAY0 + 3600       // 01:00 major
  const amend = P({type: 'amendment', duration_s: 30 * 86400, implementation: {mechanism: 'documentation', owner_action_required: true}, rationale: 'add a quorum notice rule'})
  const one = runSession(w, S, {rep1: 'yes', rep2: 'yes', rep3: 'yes', rep4: 'yes'}, {proposals: [amend]})
  const r1 = one.results[0]
  assert.equal(r1.stage, 'amendment_proposal'); assert.equal(r1.outcome, 'passed'); assert.equal(r1.decision, undefined)
  assert.equal(r1.ratification_item, '2026-12-23T02:00Z/major#1')
  const rat = rec(w.db, 'proposal').find(p => p.item === r1.ratification_item)
  assert.equal(rat.body.threshold, 'amendment_ratification'); assert.equal(rat.body.ratifies, one.items[0]); assert.equal(rat.body.filed_by, 'procedure')
  // ratification: 3 of 5 is below 3/4 -> fails
  const S2 = S + 3600
  w.set(S2 + 1); w.tick(); w.set(S2 + 480)
  for (const id of ['rep1', 'rep2', 'rep3']) w.as(id)('legislature_ballot', {session: sessionId(S2), item: r1.ratification_item, choice: 'yes'})
  w.set(S2 + 780); w.tick()
  assert.equal(rec(w.db, 'result').find(r => r.item === r1.ratification_item).body.outcome, 'failed')
  // a second amendment: both stages pass with 4 of 5 (>= 3/4)
  const two = runSession(w, S2 + 3600, {rep1: 'yes', rep2: 'yes', rep3: 'yes', rep4: 'yes', rep5: 'no'}, {proposals: [amend]})
  const S4 = S2 + 7200
  w.set(S4 + 1); w.tick(); w.set(S4 + 480)
  for (const id of ['rep1', 'rep2', 'rep3', 'rep4']) w.as(id)('legislature_ballot', {session: sessionId(S4), item: two.results[0].ratification_item, choice: 'yes'})
  w.set(S4 + 780); w.tick()
  const fin = rec(w.db, 'result').find(r => r.item === two.results[0].ratification_item).body
  assert.equal(fin.outcome, 'passed'); assert.equal(fin.decision.status, 'ratified_pending_owner_approval'); assert.equal(fin.decision.stage, 'amendment_ratification')
  // amendment proposal stage below 2/3 fails and files nothing
  const three = runSession(w, S4 + 3600, {rep1: 'yes', rep2: 'yes', rep3: 'yes'}, {proposals: [amend]})
  assert.equal(three.results[0].outcome, 'failed'); assert.equal(three.results[0].ratification_item, undefined)
})

test('constitutional review: a violation blocks enactment; a throwing review fails closed; structural review is always applied', () => {
  const calls = []
  const w = world({review: (d, ctx) => { calls.push([d, ctx]); return d.type === 'strategy' ? {ok: false, violations: ['no_removal_of_security_boundaries']} : {ok: true, violations: []} }})
  const S = DAY0 + 3600
  const all = {rep1: 'yes', rep2: 'yes', rep3: 'yes', rep4: 'yes', rep5: 'yes'}
  const r = runSession(w, S, all, {proposals: [P({type: 'strategy', duration_s: 86400}), P()]}).results
  assert.equal(r[0].outcome, 'blocked'); assert.deepEqual(r[0].review.violations, ['no_removal_of_security_boundaries']); assert.equal(r[0].decision, undefined)
  assert.equal(r[1].outcome, 'passed')
  assert.equal(calls[0][1].rules.schema, RULES.schema)
  const w2 = world({review: () => { throw Error('boom') }})
  assert.equal(runSession(w2, S, all).results[0].outcome, 'blocked')
  assert.deepEqual(structuralReview({session_kind: 'mini', type: 'policy', duration_s: 60, effective_at: 1, effective_default: 1}), ['major_only_type_in_mini_session'])
  assert.deepEqual(structuralReview({session_kind: 'mini', type: 'coordination', duration_s: 7200, effective_at: 0, effective_default: 1}), ['mini_decision_exceeds_temporary_duration', 'retroactive_effect'])
})

test('missed causes are inferred conservatively from evidence and labeled inferred', () => {
  const S = DAY0 + 900
  const causes = opts => {
    const w = world({n: 1, ...opts})
    w.set(S + (opts.openAt ?? 1)); w.tick(); w.set(S + 780); w.tick()
    return rec(w.db, 'missed').map(m => [m.body.cause, m.body.evidence, m.body.cause_basis])
  }
  assert.deepEqual(causes({evidence: {liveSession: () => false}}), [['representative_unavailable', 'no_live_representative_session', 'inferred']])
  assert.deepEqual(causes({evidence: {providerExhausted: () => true}}), [['provider_allowance_exhausted', 'all_member_pools_exhausted', 'inferred']])
  assert.deepEqual(causes({evidence: {authFailures: () => true, providerExhausted: () => true}}), [['authentication_failure', 'representative_credentials_rejected_during_session', 'inferred']])
  assert.deepEqual(causes({openAt: 500}), [['scheduling_failure', 'session_opened_after_ballot_window_began', 'inferred']])
  assert.deepEqual(causes({startedAt: S + 600}), [['scheduling_failure', 'service_restarted_after_ballot_window_began', 'inferred']])
  assert.deepEqual(causes({}), [['other_documented', 'no_evidence_available', 'inferred']])
})

test('restart catch-up: overdue sessions close with actual timestamps, never-opened slots are not_held, ballots are never backdated', () => {
  const w = world()
  const S = DAY0 + 900
  w.set(S - 60); const {item} = w.as('rep1')('legislature_propose', P())
  w.set(S + 1); w.tick(); w.set(S + 500)
  w.as('rep1')('legislature_ballot', {session: sessionId(S), item, choice: 'yes'})
  // the service is down from S+501 until S+3*900+100: two slots never opened, one overdue close
  w.set(S + 3 * 900 + 100); w.tick()
  const close = rec(w.db, 'session_close')[0]
  assert.equal(close.session, sessionId(S)); assert.equal(close.body.closed_at, S + 3 * 900 + 100); assert.equal(close.body.late_by_s, 3 * 900 + 100 - 780)
  const nh = rec(w.db, 'not_held')
  assert.deepEqual(nh.map(r => r.session), [sessionId(S + 900), sessionId(S + 1800)])
  assert.ok(nh.every(r => r.body.cause === 'scheduling_failure' && r.body.roster === null))
  assert.ok(rec(w.db, 'session_open').some(o => o.session === sessionId(S + 2700)))
  assert.ok(rec(w.db, 'ballot').every(b => b.t >= S + 480 && b.t < S + 780), 'ballots carry their real time')
  assert.equal(w.code(() => w.as('rep2')('legislature_ballot', {session: sessionId(S), item, choice: 'yes'})), 'E_PHASE')
  // clock moved backwards: nothing reopens, nothing is recorded
  const n = w.db.prepare('SELECT count(*) n FROM leg_records').get().n
  w.set(S + 10); assert.deepEqual(w.tick(), {clock_behind: true})
  assert.equal(w.db.prepare('SELECT count(*) n FROM leg_records').get().n, n)
  w.tick(); w.tick()
  assert.equal(w.L.verify().ok, true)
})

test('hash chain: verify passes, UPDATE and DELETE are refused by triggers, tampering is detected', () => {
  const w = world()
  w.set(DAY0 + 1); w.tick(); w.set(DAY0 + 780); w.tick()
  const v = w.L.verify()
  assert.equal(v.ok, true); assert.ok(v.records >= 3); assert.equal(v.immutability_triggers, 'present')
  assert.throws(() => w.db.exec("UPDATE leg_records SET body='{}' WHERE seq=1"), /immutable/)
  assert.throws(() => w.db.exec('DELETE FROM leg_records WHERE seq=1'), /immutable/)
  assert.throws(() => w.db.exec("UPDATE leg_inbox SET body='{}'"), /append-only/)
  // the first record links to the genesis hash and recomputes
  const r1 = w.db.prepare('SELECT * FROM leg_records WHERE seq=1').get()
  assert.equal(r1.prev_hash, GENESIS); assert.equal(rowHash(GENESIS, {...r1, body: JSON.parse(r1.body)}), r1.hash)
  // an operator with file access drops the triggers and edits a record: verify names the record
  const r1o = JSON.parse(r1.body).opened_at
  w.db.exec('DROP TRIGGER leg_records_no_update; DROP TRIGGER leg_records_no_delete')
  assert.equal(w.L.verify().ok, false)
  w.db.exec(`UPDATE leg_records SET body=json_set(body,'$.opened_at',99) WHERE seq=1`)
  const bad = w.L.verify()
  assert.equal(bad.first_bad_seq, 1); assert.match(bad.problem, /hash mismatch/)
  w.db.exec(`UPDATE leg_records SET body=json_set(body,'$.opened_at',${r1o}) WHERE seq=1`)
  w.db.exec('DELETE FROM leg_records WHERE seq=2')
  assert.match(w.L.verify().problem, /sequence gap/)
  assert.equal(canonical({b: 1, a: [1, {d: 2, c: 3}]}), '{"a":[1,{"c":3,"d":2}],"b":1}')
})

test('notifications: durable cursor-based inbox per project; a representative that was offline catches up', () => {
  const w = world({n: 2})
  const S = DAY0 + 900
  w.set(S - 30); const {item} = w.as('rep1')('legislature_propose', P())
  const c0 = w.as('rep2')('legislature_inbox', {}).cursor
  w.set(S + 1); w.tick(); w.set(S + 480); w.tick()
  w.as('rep1')('legislature_ballot', {session: sessionId(S), item, choice: 'yes'})
  w.set(S + 720); w.tick()
  const box = w.as('rep2')('legislature_inbox', {after: c0})
  assert.deepEqual(box.events.map(e => e.event), ['agenda_published', 'ballot_window_open', 'closing_soon'])
  assert.equal(box.events[0].obligation, 'ballot on every item')
  w.as('rep2')('legislature_ballot', {session: sessionId(S), item, choice: 'yes'})
  w.set(S + 780); w.tick()
  const more = w.as('rep2')('legislature_inbox', {after: box.cursor})
  assert.deepEqual(more.events.map(e => e.event), ['result'])
  assert.equal(more.events[0].present, true)
  assert.equal(w.as('rep2')('legislature_inbox', {after: more.cursor}).events.length, 0)
  // repeated ticks never duplicate notifications
  w.tick(); w.tick()
  assert.equal(w.db.prepare("SELECT count(*) n FROM leg_inbox WHERE project='rep2' AND session=?").get(sessionId(S)).n, 4)
  // rep1 was present and never got closing_soon
  assert.ok(!w.as('rep1')('legislature_inbox', {}).events.some(e => e.event === 'closing_soon' && e.session === sessionId(S)))
})

test('history search by kind, outcome and type; lapsed items of a slot that was not held', () => {
  const w = world()
  const S = DAY0 + 3600
  runSession(w, S, {rep1: 'yes', rep2: 'yes', rep3: 'yes'})
  runSession(w, S + 900, {rep1: 'no'})
  w.set(S + 1700); w.as('rep1')('legislature_propose', P({target: sessionId(S + 2700)}))
  w.set(S + 2700 + 800); w.tick()     // 01:30 was skipped while proposals were pending for 01:45? no: 01:45 opened too late
  const h = w.as('rep1')('legislature_history', {})
  assert.ok(h.results.length >= 3)
  assert.deepEqual(w.as('rep1')('legislature_history', {outcome: 'passed'}).results.map(r => r.session), [sessionId(S)])
  assert.deepEqual(w.as('rep1')('legislature_history', {kind: 'mini', outcome: 'failed'}).results.map(r => r.session), [sessionId(S + 900)])
  assert.ok(w.as('rep1')('legislature_history', {outcome: 'not_held'}).results.every(r => r.cause === 'scheduling_failure'))
  assert.deepEqual(w.as('rep1')('legislature_history', {outcome: 'lapsed'}).results.map(r => r.session), [sessionId(S + 2700)])
  assert.equal(w.as('rep1')('legislature_history', {type: 'policy'}).results.length, 0)
  const page = w.as('rep1')('legislature_history', {limit: 1})
  assert.equal(page.results.length, 1); assert.ok(page.next_before)
  assert.notEqual(w.as('rep1')('legislature_history', {limit: 1, before: page.next_before}).results[0].seq, page.results[0].seq)
})

test('default constitutional review: decision kinds mapped, independent reviewer, ratification needs a recorded passed proposal stage', () => {
  assert.deepEqual(['surplus_transfer', 'balancing', 'policy', 'coordination', 'escalation'].map(type => decisionKind({type})), ['transfer', 'allocation', 'policy', 'policy', 'escalation'])
  assert.equal(decisionKind({type: 'amendment', stage: 'amendment_ratification'}), 'amendment_ratification')
  const base = {type: 'amendment', stage: 'amendment_ratification', proposer: 'rep1', effective_at: 10, effective_default: 10}
  assert.equal(constitutionalReview(base, {proposal_recorded: true}).ok, true)
  assert.deepEqual(constitutionalReview(base, {}).violations.map(v => v.rule), ['ratification_without_recorded_proposal'])
  assert.deepEqual(constitutionalReview({...base, type: 'policy', effective_at: 5}).violations.map(v => v.rule), ['no_retroactive_legitimization'])
  // end to end with the default review: both amendment stages pass review because stage 1 is recorded as passed
  const w = world()
  const S = DAY0 + 3600, yes = {rep1: 'yes', rep2: 'yes', rep3: 'yes', rep4: 'yes'}
  const amend = P({type: 'amendment', duration_s: 86400, implementation: {mechanism: 'documentation', owner_action_required: true}})
  const r1 = runSession(w, S, yes, {proposals: [amend]}).results[0]
  assert.equal(r1.outcome, 'passed'); assert.equal(r1.review.ok, true)
  w.set(S + 3600 + 1); w.tick(); w.set(S + 3600 + 480)
  for (const id of Object.keys(yes)) w.as(id)('legislature_ballot', {session: sessionId(S + 3600), item: r1.ratification_item, choice: 'yes'})
  w.set(S + 3600 + 780); w.tick()
  const r2 = rec(w.db, 'result').find(r => r.item === r1.ratification_item).body
  assert.equal(r2.outcome, 'passed'); assert.equal(r2.review.ok, true); assert.equal(r2.decision.status, 'ratified_pending_owner_approval')
})
test('constitution 4.2: the roster freezes at the first recorded proposal, ballot, acknowledgment or motion, not at open', () => {
  const CAP = {compute: 'available', surplus_deficit: 'balanced', bottleneck: 'none'}
  const r5 = Object.fromEntries(['rep1', 'rep2', 'rep3', 'rep4', 'rep5'].map(id => [id, {weight: 10}]))
  const w = world()
  // no agenda: open does not freeze
  const S = DAY0 + 900, sid = sessionId(S)
  w.set(S + 1); w.tick()
  assert.equal(rec(w.db, 'roster_freeze').filter(r => r.session === sid).length, 0)
  assert.equal(w.L.sessionView(sid).roster_frozen, false)
  // rep6 enrolls after open but before the first record: seated
  w.setRoster({...r5, rep6: {weight: 30}})
  w.set(S + 60); w.as('rep1')('legislature_ack', {session: sid, capacity: CAP})
  const f = rec(w.db, 'roster_freeze').find(r => r.session === sid)
  assert.deepEqual([f.body.trigger, f.body.frozen_at, f.body.roster_heads, f.body.roster_weight], ['acknowledgment', S + 60, 6, 80])
  assert.ok(f.seq > rec(w.db, 'session_open').find(r => r.session === sid).seq)
  w.as('rep6')('legislature_ack', {session: sid, capacity: CAP})
  // rep7 enrolls after the first record: not seated; weights stay as frozen
  w.setRoster({...r5, rep6: {weight: 999}, rep7: {weight: 10}})
  assert.equal(w.code(() => w.as('rep7')('legislature_ack', {session: sid, capacity: CAP})), 'E_FORBIDDEN')
  assert.equal(w.L.sessionView(sid).roster.find(m => m.id === 'rep6').weight, 30)
  w.set(S + 780); w.tick()
  const att = rec(w.db, 'session_close').find(c => c.session === sid).body.attendance
  assert.deepEqual(att.map(a => a.id), ['rep1', 'rep2', 'rep3', 'rep4', 'rep5', 'rep6'])
  assert.ok(!rec(w.db, 'missed').some(m => m.actor === 'rep7'))
  assert.equal(rec(w.db, 'roster_freeze').filter(r => r.session === sid).length, 1, 'frozen exactly once')
  // a failed call does not freeze: rep7 (not eligible) is refused and no freeze is left behind
  const S2 = S + 900, sid2 = sessionId(S2)
  w.setRoster(r5)
  w.set(S2 + 1); w.tick()
  assert.equal(w.code(() => w.as('rep7')('legislature_ack', {session: sid2, capacity: CAP})), 'E_FORBIDDEN')
  assert.equal(rec(w.db, 'roster_freeze').filter(r => r.session === sid2).length, 0)
  // no records before close: frozen at close with the roster eligible then
  w.setRoster({rep1: {weight: 10}, rep2: {weight: 10}})
  w.set(S2 + 780); w.tick()
  const f2 = rec(w.db, 'roster_freeze').find(r => r.session === sid2).body
  assert.deepEqual([f2.trigger, f2.frozen_at, f2.roster_heads], ['close', S2 + 780, 2])
  assert.equal(rec(w.db, 'missed').filter(m => m.session === sid2).length, 2)
  // a filed agenda is part of the session's record when it opens: frozen at open
  const S3 = S2 + 900, sid3 = sessionId(S3)
  w.set(S3 - 100); w.as('rep1')('legislature_propose', P({target: sid3}))
  w.set(S3 + 1); w.tick()
  assert.deepEqual([rec(w.db, 'roster_freeze').find(r => r.session === sid3).body.trigger, rec(w.db, 'roster_freeze').find(r => r.session === sid3).body.roster_heads], ['proposal', 2])
  w.setRoster(r5)
  w.set(S3 + 480)
  assert.equal(w.code(() => w.as('rep3')('legislature_ballot', {session: sid3, item: sid3 + '#1', choice: 'yes'})), 'E_FORBIDDEN')
  // an escalation motion is the first record of a mini with no agenda
  const S4 = S3 + 1800, sid4 = sessionId(S4)
  w.set(S4 + 1); w.tick()
  w.as('rep2')('legislature_escalate', {session: sid4, rationale: 'needs a major decision', subject: P()})
  assert.equal(rec(w.db, 'roster_freeze').find(r => r.session === sid4).body.trigger, 'motion')
  assert.equal(w.L.verify().ok, true)
})

test('the freeze survives a restart: a new engine on the same records keeps the frozen roster and freezes unfrozen sessions at close', () => {
  const CAP = {compute: 'available', surplus_deficit: 'balanced', bottleneck: 'none'}
  const w = world({n: 3})
  const S = DAY0 + 900, sid = sessionId(S)
  w.set(S + 1); w.tick()
  w.as('rep1')('legislature_ack', {session: sid, capacity: CAP})
  // restart: a second engine over the same database, with a larger eligible roster
  const w2 = world({n: 6, db: w.db, startedAt: S + 100})
  w2.set(S + 200)
  assert.equal(w2.code(() => w2.as('rep5')('legislature_ack', {session: sid, capacity: CAP})), 'E_FORBIDDEN')
  w2.as('rep2')('legislature_ack', {session: sid, capacity: CAP})
  w2.set(S + 780); w2.tick()
  assert.deepEqual(rec(w.db, 'session_close').find(c => c.session === sid).body.attendance.map(a => a.id), ['rep1', 'rep2', 'rep3'])
  // a session opened before the restart with no records freezes at close under the new engine
  const S2 = S + 900, sid2 = sessionId(S2)
  w2.set(S2 + 1); w2.tick()
  const w3 = world({n: 4, db: w.db})
  w3.set(S2 + 780); w3.tick()
  const f = rec(w.db, 'roster_freeze').find(r => r.session === sid2).body
  assert.deepEqual([f.trigger, f.roster_heads], ['close', 4])
  assert.equal(w3.L.verify().ok, true)
})
test('append: only chain-position collisions are retried; idempotency violations stay E_CONFLICT; exhausted retries are retryable E_UNAVAILABLE', () => {
  const raw = new DatabaseSync(':memory:'); raw.exec(MIGRATION_SQL)
  const msg = sql => { try { raw.exec(sql); return null } catch (e) { return e.message } }
  const ins = (seq, hash, kind, session, actor) => `INSERT INTO leg_records(seq,t,kind,session,actor,body,prev_hash,hash) VALUES(${seq},1,'${kind}','${session}','${actor}','{}','p','${hash}')`
  raw.exec(ins(1, 'h1', 'ack', 's', 'x'))
  assert.equal(isChainCollision(msg(ins(1, 'h2', 'result', 's2', 'y'))), true, 'seq')
  assert.equal(isChainCollision(msg(ins(2, 'h1', 'result', 's2', 'y'))), true, 'hash')
  assert.equal(isChainCollision(msg(ins(2, 'h3', 'ack', 's', 'x'))), false, 'one_ack idempotency index')
  assert.equal(isChainCollision('something else'), false)

  const db = new DatabaseSync(':memory:'); db.exec(MIGRATION_SQL)
  let stale = 0, head = null
  const proxy = {isTransaction: false, exec: s => db.exec(s), prepare: sql => {
    const st = db.prepare(sql)
    if (!/SELECT seq,hash FROM leg_records ORDER BY seq DESC/.test(sql)) return st
    return {get: () => { if (stale > 0 && head) { stale--; return head } return st.get() }}
  }}
  const L = createLegislature({db: proxy, now: () => DAY0 + 10, tx: fn => fn(), roster: () => ({}), representative() {}, knownProject: () => true,
    evidence: {authFailures: () => false, providerExhausted: () => false, liveSession: () => true}, startedAt: 0})
  L.recordRoutine('p', {n: 1})
  head = db.prepare('SELECT seq,hash FROM leg_records ORDER BY seq DESC LIMIT 1').get()
  L.recordRoutine('p', {n: 2})
  stale = 1                                              // a concurrent writer moved the head: first attempt collides on seq, retry succeeds
  L.recordRoutine('p', {n: 3})
  assert.deepEqual(db.prepare('SELECT seq FROM leg_records ORDER BY seq').all().map(r => r.seq), [1, 2, 3])
  assert.equal(L.verify().ok, true)
  stale = 99
  assert.throws(() => L.recordRoutine('p', {n: 4}), e => e.code === 'E_UNAVAILABLE' && /retry/.test(e.message))
  assert.equal(db.prepare('SELECT count(*) n FROM leg_records').get().n, 3)
})

test('review flags are derived from content: owner_config implementation is owner-reserved; a null proposer fails independence', () => {
  const base = {type: 'policy', proposer: 'rep1', effective_at: 10, effective_default: 10, implementation: {mechanism: 'advisory_record', owner_action_required: false}}
  assert.equal(constitutionalReview(base).ok, true)
  assert.deepEqual(reviewFlags(base), {retroactive: false})
  const reserved = {...base, implementation: {mechanism: 'owner_config', owner_action_required: true}}
  assert.deepEqual(constitutionalReview(reserved).violations.map(v => v.rule), ['owner_reserved_changes_need_owner_approval'])
  // the proposer cannot approve for the owner: no flag input from the proposal body can set owner_approved
  assert.equal(constitutionalReview({...reserved, owner_approved: true}).ok, false)
  for (const proposer of [null, undefined]) {
    const r = constitutionalReview({...base, proposer})
    assert.equal(r.ok, false); assert.deepEqual(r.violations.map(v => v.rule), ['reviewer_not_independent'])
  }
})
