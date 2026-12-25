// Legislative analytics (lib/leganalytics.mjs) over the real legislature module: in-memory SQLite, injected clock.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createLegislature, MIGRATION_SQL, sessionId, OPS_FRAGMENT} from '../lib/legislature.mjs'
import {check} from '../lib/schema.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'

const DAY0 = Date.UTC(2026, 11, 23) / 1000
const P = (over = {}) => ({type: 'coordination', scope: {level: 'organization'}, duration_s: 900, implementation: {mechanism: 'advisory_record', owner_action_required: false}, rationale: 'align the build windows', ...over})

function world() {
  const db = new DatabaseSync(':memory:')
  db.exec(MIGRATION_SQL)
  let clock = DAY0 + 1700
  const tx = fn => { if (db.isTransaction) return fn(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e } }
  const ids = ['rep1', 'rep2', 'rep3', 'rep4', 'rep5']
  const L = createLegislature({db, now: () => clock, tx, roster: () => Object.fromEntries(ids.map(i => [i, {weight: 10}])), startedAt: 0,
    evidence: {authFailures: () => false, providerExhausted: () => false, liveSession: () => true},
    representative: (ctx, s) => check(ctx.kind === 'project', 'no', 'E_FORBIDDEN'), knownProject: id => ids.includes(id)})
  const as = id => (op, a = {}) => L.handlers[op]({kind: 'project', project: id}, {rep_session: 's-' + id, ...a})
  const owner = (op, a = {}) => L.handlers[op]({kind: 'owner'}, a)
  const code = fn => { try { fn(); return null } catch (e) { return e.code } }
  return {db, L, as, owner, code, now: () => clock, set: t => { clock = t }, tick: () => tx(() => L.tick())}
}
function session(w, start, ballots) {
  w.set(Math.max(w.now(), start - 300))
  const {item} = w.as('rep1')('legislature_propose', P({target: sessionId(start)}))
  w.set(start + 1); w.tick()
  w.set(start + 480)
  for (const [id, choice] of Object.entries(ballots)) w.as(id)('legislature_ballot', {session: sessionId(start), item, choice})
  w.set(start + 780); w.tick()
  return {item, sid: sessionId(start)}
}

test('registry: analytics and implemented are project-readable ops (not owner-only)', () => {
  assert.equal(OPS.legislature_analytics.auth, 'any'); assert.equal(OPS.legislature_implemented.auth, 'any')
  assert.equal(OPS.legislature_implemented.mutation, true)
  assert.ok(mcpTools().some(t => t.name === 'legislature_analytics'))
  assert.ok(OPS_FRAGMENT.legislature_analytics)
})

test('attendance, voting, lifecycle and implementation verification; the chain is only appended to', () => {
  const w = world()
  const yes = {rep1: 'yes', rep2: 'yes', rep3: 'yes', rep4: 'no'}      // rep5 silent
  const s1 = session(w, DAY0 + 1800, yes)
  const s2 = session(w, DAY0 + 2700, {...yes, rep5: 'abstain'})
  const s3 = session(w, DAY0 + 3600, {rep1: 'yes', rep2: 'no', rep3: 'no', rep4: 'no', rep5: 'no'})
  w.as('rep5')('legislature_explain', {session: s1.sid, cause: 'application_defect', note: 'lapsed session'})
  const a = w.owner('legislature_analytics', {})
  assert.equal(a.scope, 'full')
  assert.equal(a.aggregate.sessions_held, 3); assert.equal(a.aggregate.roster_seats, 15); assert.equal(a.aggregate.present, 14)
  assert.equal(a.aggregate.missed, 1)
  const r5 = a.seats.find(s => s.id === 'rep5'), r1 = a.seats.find(s => s.id === 'rep1')
  assert.deepEqual([r5.sessions_on_roster, r5.present, r5.missed, r5.attendance_pct], [3, 2, 1, 66.67])
  assert.deepEqual(r5.explained_by_cause, {application_defect: 1}); assert.equal(r5.unexplained, 0)
  assert.deepEqual(r5.current_streak, {kind: 'present', sessions: 2}); assert.equal(r1.current_streak.sessions, 3)
  assert.equal(r5.last_present_session, s3.sid)
  const p1 = a.proposals.find(p => p.item === s1.item), p3 = a.proposals.find(p => p.item === s3.item)
  assert.equal(p1.status, 'passed'); assert.deepEqual(p1.votes, {yes: 3, no: 1, abstain: 0, missing: 1}); assert.equal(p1.turnout, 0.8)
  assert.deepEqual(p1.lifecycle.map(x => x.stage), ['proposed', 'deliberation', 'ballot', 'passed'])
  assert.ok(p1.lifecycle.every((x, i, l) => !i || x.at >= l[i - 1].at))
  assert.equal(p3.status, 'failed'); assert.equal(p3.implementation, undefined)
  assert.equal(p1.implementation.status, 'unverified')
  assert.deepEqual(Object.keys(a.aggregate.implementation), ['unverified'])
  const before = w.db.prepare('SELECT count(*) n, max(seq) m FROM leg_records').get()
  const head = w.db.prepare('SELECT hash FROM leg_records WHERE seq=?').get(before.m).hash
  // implementation: proposer or owner only, passed decisions only, append-only
  assert.equal(w.code(() => w.as('rep2')('legislature_implemented', {proposal: s1.item, evidence: 'done'})), 'E_FORBIDDEN')
  assert.equal(w.code(() => w.owner('legislature_implemented', {proposal: s3.item, evidence: 'done'})), 'E_CONFLICT')
  assert.equal(w.code(() => w.owner('legislature_implemented', {proposal: '2026-12-23T00:15Z/mini#9', evidence: 'x'})), 'E_NOT_FOUND')
  w.as('rep1')('legislature_implemented', {proposal: s1.item, evidence: 'config applied'})
  w.owner('legislature_implemented', {proposal: s1.item, evidence: 'owner confirmed'})
  const b = w.owner('legislature_analytics', {})
  const q1 = b.proposals.find(p => p.item === s1.item)
  assert.equal(q1.implementation.status, 'verified'); assert.equal(q1.implementation.records, 2)
  assert.equal(q1.lifecycle.at(-1).stage, 'implemented')
  assert.equal(b.aggregate.implementation.verified, 1); assert.equal(b.aggregate.implementation.unverified, 1)
  assert.equal(w.db.prepare('SELECT hash FROM leg_records WHERE seq=?').get(before.m).hash, head)   // existing chain untouched
  assert.equal(w.db.prepare("SELECT count(*) n FROM leg_records WHERE kind='implementation'").get().n, 2)
  assert.equal(w.L.verify().ok, true)
  assert.throws(() => w.db.prepare("UPDATE leg_records SET body='{}' WHERE kind='implementation'").run())
  // window
  const none = w.owner('legislature_analytics', {days: 1})
  assert.equal(none.aggregate.sessions_held, 3)
})

test('a project sees its own seat plus aggregates; other seats, authors and evidence text stay hidden', () => {
  const w = world()
  const s1 = session(w, DAY0 + 1800, {rep1: 'yes', rep2: 'yes', rep3: 'yes', rep4: 'yes'})
  w.owner('legislature_implemented', {proposal: s1.item, evidence: 'SECRET-EVIDENCE'})
  const v = w.as('rep2')('legislature_analytics', {})
  assert.equal(v.scope, 'own_row_and_aggregate')
  assert.deepEqual(v.seats.map(s => s.id), ['rep2'])
  assert.equal(v.aggregate.roster_seats, 5)
  assert.equal(v.proposals[0].author, null)
  assert.equal(v.proposals[0].implementation.status, 'verified')
  assert.ok(!JSON.stringify(v).includes('SECRET-EVIDENCE'))
  const mine = w.as('rep1')('legislature_analytics', {})
  assert.equal(mine.proposals[0].author, 'rep1'); assert.ok(JSON.stringify(mine).includes('SECRET-EVIDENCE'))
})
