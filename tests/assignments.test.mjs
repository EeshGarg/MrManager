// Remote-engineering providers and the durable assignment registry. Deterministic: injected clock, no network, fake executor only.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {MIGRATIONS, open} from '../lib/store.mjs'
import {SCHEMA_VERSION} from '../lib/paths.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import {validate} from '../lib/schema.mjs'
import {createHandlers, assignmentId, MIGRATION_SQL_ASSIGNMENTS, MIGRATION_SQL_PAID_FLAGS, TRANSITIONS, STATUSES} from '../lib/assignments.mjs'
import {parseManifest, parseStatusReport, buildManifest, renderBody, MANIFEST_MARKER, STATUS_MARKER, MAX_REPORT_BYTES} from '../lib/assignment-manifest.mjs'
import {createGithubAdapter} from '../lib/assignment-github.mjs'
import {sandbox} from './helpers/sandbox.mjs'

const T0 = 1_800_000_000
const OWNER = {kind: 'owner', project: null}, P1 = {kind: 'project', project: 'alpha'}, P2 = {kind: 'project', project: 'beta'}
const SHA = 'a'.repeat(40), SHA2 = 'b'.repeat(40)
const REPO = 'example/repo'
const fresh = () => {
  const db = new DatabaseSync(':memory:')
  for (let i = 1; i <= SCHEMA_VERSION; i++) db.exec(MIGRATIONS[i])
  const clock = {t: T0}
  return {db, clock, h: createHandlers({db, now: () => clock.t})}
}
const code = fn => { try { fn() } catch (e) { return e.code } return null }
const input = (n, a) => (validate(OPS[n].input, a), a)
const base = (o = {}) => ({repo: REPO, base_commit: SHA, provider: 'duet', scope: ['src/render'], ...o})
function ready(w, {level = 'write', limit = 2} = {}) {
  w.h.provider_register(OWNER, {id: 'duet', environment: 'remote sandbox', capabilities: ['code'], concurrency_limit: limit})
  w.h.provider_update(OWNER, {id: 'duet', auth_status: 'ok', repo_authorization: {repo: REPO, level, evidence: 'owner confirmed in settings'}})
}
const dispatch = (w, id, o = {}) => w.h.assignment_update(P1, {id, status: 'dispatched', coordinator: 'coord-a', current_head: SHA, ...o})

test('migration constant is self-contained and creates the tables once', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(MIGRATION_SQL_ASSIGNMENTS)
  for (const t of ['providers', 'assignments', 'assignment_coordinator']) assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(t), t)
  assert.equal(MIGRATIONS.length, SCHEMA_VERSION + 1)
  assert.equal(MIGRATIONS[11], MIGRATION_SQL_ASSIGNMENTS)
  assert.equal(MIGRATIONS[SCHEMA_VERSION], MIGRATION_SQL_PAID_FLAGS)
})

test('provider defaults: every allowance source is unknown and nothing is hard-coded', () => {
  const w = fresh()
  w.h.provider_register(OWNER, {id: 'duet', environment: 'remote sandbox'})
  const p = w.h.provider_status(OWNER, {id: 'duet'}).providers[0]
  for (const k of ['amount', 'unit', 'reset_schedule', 'remaining']) assert.deepEqual(p.allowance[k], {value: null, source: 'unknown'})
  assert.equal(p.kind, 'remote_engineering'); assert.equal(p.paid_usage, 'unknown'); assert.equal(p.auth_status, 'unknown')
  assert.equal(p.last_communication, null); assert.equal(p.last_activity, null); assert.equal(p.concurrency_limit, null)
  assert.deepEqual(p.repo_authorization, {}); assert.equal(p.fallback, 'none')
  assert.equal(code(() => w.h.provider_register(OWNER, {id: 'claude', environment: 'x'})), 'E_CONFLICT')
  assert.equal(code(() => w.h.provider_register(OWNER, {id: 'duet', environment: 'x'})), 'E_CONFLICT')
})

test('allowance entries need a coherent source; owner-entered amounts keep their source', () => {
  const w = fresh(); ready(w)
  const u = a => w.h.provider_update(OWNER, {id: 'duet', allowance: a}).provider.allowance
  assert.deepEqual(u({amount: {value: 500, source: 'owner_entered'}, unit: {value: 'USD', source: 'owner_entered'}}).amount, {value: 500, source: 'owner_entered'})
  assert.equal(code(() => u({remaining: {source: 'provider_reported'}})), 'E_INVALID')
  assert.equal(code(() => u({remaining: {value: 3, source: 'unknown'}})), 'E_INVALID')
  assert.deepEqual(u({amount: {source: 'unknown'}}).amount, {value: null, source: 'unknown'})
  assert.equal(code(() => validate(OPS.provider_update.input, {id: 'duet', allowance: {amount: {value: 1, source: 'guess'}}})), 'E_INVALID')
  assert.equal(code(() => w.h.provider_update(OWNER, {id: 'duet', repo_authorization: {repo: REPO, level: 'write', evidence: '  '}})), 'E_INVALID')
})

test('deterministic ids and idempotent create', () => {
  const w = fresh(); ready(w)
  assert.equal(assignmentId(base()), assignmentId(base({scope: ['src/render/', 'src/render']})))
  assert.notEqual(assignmentId(base()), assignmentId(base({base_commit: SHA2})))
  assert.match(assignmentId(base()), /^asg-[0-9a-f]{16}$/)
  const a = w.h.assignment_create(P1, base({acceptance_criteria: ['tests pass']}))
  assert.equal(a.existing, false); assert.equal(a.assignment.id, assignmentId(base()))
  assert.equal(a.assignment.branch, 'duet/' + a.assignment.id); assert.equal(a.assignment.release_restrictions, 'draft_pr_only'); assert.equal(a.assignment.status, 'queued')
  const b = w.h.assignment_create(P1, base({acceptance_criteria: ['tests pass']}))
  assert.equal(b.existing, true); assert.deepEqual(b.assignment, a.assignment)
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 1)
  assert.equal(code(() => w.h.assignment_create(P2, base())), 'E_CONFLICT', 'another project cannot take or probe it')
})

test('branch ownership and scope overlap are refused; protected branches too', () => {
  const w = fresh(); ready(w)
  const a = w.h.assignment_create(P1, base()).assignment
  assert.equal(code(() => w.h.assignment_create(P1, base({base_commit: SHA2, scope: ['docs'], branch: a.branch}))), 'E_CONFLICT', 'same branch')
  assert.equal(code(() => w.h.assignment_create(P1, base({base_commit: SHA2, scope: ['src/render/shaders']}))), 'E_CONFLICT', 'nested scope')
  assert.equal(code(() => w.h.assignment_create(P2, base({base_commit: SHA2, scope: ['.']}))), 'E_CONFLICT', 'whole repo overlaps, other project')
  assert.equal(w.h.assignment_create(P1, base({scope: ['src/other']})).existing, false, 'disjoint scope is fine')
  assert.equal(w.h.assignment_create(P1, base({repo: 'example/other', scope: ['src/render']})).existing, false, 'other repo is fine')
  for (const b of ['main', 'release/v1', 'x/../y']) assert.equal(code(() => w.h.assignment_create(P1, base({scope: ['lib'], branch: b}))), 'E_INVALID', b)
  assert.equal(code(() => w.h.assignment_create(P1, base({scope: ['../etc']}))), 'E_INVALID')
  w.h.assignment_cancel(P1, {id: a.id})
  assert.equal(w.h.assignment_create(P1, base({base_commit: SHA2, branch: a.branch, scope: ['src/render']})).existing, false, 'branch is free after a terminal state')
})

test('stale base is detected at create and at dispatch', () => {
  const w = fresh(); ready(w)
  assert.equal(code(() => w.h.assignment_create(P1, base({current_head: SHA2}))), 'E_CONFLICT')
  const id = w.h.assignment_create(P1, base({current_head: SHA})).assignment.id
  assert.equal(code(() => dispatch(w, id, {current_head: SHA2})), 'E_CONFLICT')
  assert.equal(w.h.assignment_get(P1, {id}).assignment.status, 'queued')
  assert.equal(code(() => w.h.assignment_update(P1, {id, status: 'dispatched', coordinator: 'coord-a'})), 'E_INVALID', 'current_head is required')
})

test('state machine: valid path, invalid moves raise, terminals are final', () => {
  const w = fresh(); ready(w)
  const id = w.h.assignment_create(P1, base()).assignment.id
  const to = status => w.h.assignment_update(P1, {id, status}).assignment.status
  assert.equal(code(() => to('in_progress')), 'E_CONFLICT'); assert.equal(code(() => to('accepted')), 'E_CONFLICT')
  assert.equal(dispatch(w, id).assignment.status, 'dispatched')
  for (const s of ['acknowledged', 'in_progress', 'pr_open']) assert.equal(to(s), s)
  for (const [s, c] of [['verifying', 'E_FORBIDDEN'], ['accepted', 'E_CONFLICT'], ['rejected', 'E_FORBIDDEN']]) assert.equal(code(() => to(s)), c, 'projects cannot self-verify or self-accept (accepted is not even a legal move from pr_open)')
  assert.equal(w.h.assignment_get(P1, {id}).assignment.status, 'pr_open')
  assert.equal(w.db.prepare('SELECT last_activity FROM providers').get().last_activity, null, 'a refused self-accept records no verified activity')
  for (const s of ['verifying', 'accepted']) assert.equal(w.h.assignment_review(OWNER, {id, status: s}).assignment.status, s)
  assert.equal(code(() => to('in_progress')), 'E_CONFLICT'); assert.equal(code(() => w.h.assignment_cancel(P1, {id})), 'E_CONFLICT')
  assert.equal(w.db.prepare('SELECT last_activity FROM providers').get().last_activity, T0, 'acceptance by MrManager records verified activity')
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), [...STATUSES].sort())
  assert.equal(TRANSITIONS.queued.includes('accepted'), false)
})

test('dispatch gates: authorization, auth status, concurrency, one coordinator, and suspension', () => {
  const w = fresh()
  w.h.provider_register(OWNER, {id: 'duet', environment: 'remote sandbox'})
  const a = w.h.assignment_create(P1, base()).assignment.id, b = w.h.assignment_create(P1, base({scope: ['docs']})).assignment.id
  assert.equal(code(() => dispatch(w, a)), 'E_CONFLICT', 'auth status unknown')
  w.h.provider_update(OWNER, {id: 'duet', auth_status: 'ok'})
  assert.equal(code(() => dispatch(w, a)), 'E_FORBIDDEN', 'repo authorization unknown')
  w.h.provider_update(OWNER, {id: 'duet', repo_authorization: {repo: REPO, level: 'read', evidence: 'read only'}})
  assert.equal(code(() => dispatch(w, a)), 'E_FORBIDDEN', 'read is not enough')
  w.h.provider_update(OWNER, {id: 'duet', repo_authorization: {repo: REPO, level: 'pr', evidence: 'app installation shows pull requests'}})
  assert.equal(code(() => dispatch(w, a)), 'E_CONFLICT', 'unknown concurrency limit is not unlimited')
  w.h.provider_update(OWNER, {id: 'duet', concurrency_limit: 1})
  assert.equal(code(() => dispatch(w, a, {coordinator: 'coord-b'})), null, 'first coordinator takes the lease')
  assert.equal(code(() => w.h.assignment_update(P1, {id: b, status: 'dispatched', coordinator: 'coord-b', current_head: SHA})), 'E_RATE_LIMIT', 'concurrency limit')
  w.h.provider_update(OWNER, {id: 'duet', concurrency_limit: 2})
  assert.equal(code(() => w.h.assignment_update(P1, {id: b, status: 'dispatched', coordinator: 'coord-c', current_head: SHA})), 'E_CONFLICT', 'another coordinator holds dispatch')
  w.clock.t += 301
  assert.equal(code(() => w.h.assignment_update(P1, {id: b, status: 'dispatched', coordinator: 'coord-c', current_head: SHA})), null, 'lapsed lease can be taken')
})

test('paid usage suspends the provider; only the owner clears it, with evidence; no fallback', () => {
  const w = fresh(); ready(w)
  const id = w.h.assignment_create(P1, base()).assignment.id
  w.h.provider_update(OWNER, {id: 'duet', paid_usage: 'suspected', paid_usage_evidence: 'unexpected charge line'})
  const p = w.h.provider_status(P1, {id: 'duet'}).providers[0]
  assert.equal(p.suspended, true); assert.equal(p.paid_usage_evidence, undefined, 'evidence text is owner-only')
  assert.equal(code(() => w.h.assignment_create(P1, base({base_commit: SHA2}))), 'E_FORBIDDEN')
  assert.equal(code(() => dispatch(w, id)), 'E_FORBIDDEN')
  assert.equal(w.h.assignment_create(P1, base()).existing, true, 'replaying an existing create is not a new assignment')
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 1)
  assert.equal(code(() => w.h.provider_update(OWNER, {id: 'duet', paid_usage: 'none'})), 'E_INVALID', 'clearing needs evidence')
  w.h.provider_update(OWNER, {id: 'duet', paid_usage: 'none', paid_usage_evidence: 'billing page shows zero charges'})
  assert.equal(w.h.provider_status(OWNER, {id: 'duet'}).providers[0].suspended, false)
  assert.equal(dispatch(w, id).assignment.provider, 'duet', 'the assignment never changed provider')
})

test('manifest round trip, issue rendering and strict parsing', () => {
  const w = fresh(); ready(w)
  const a = w.h.assignment_create(P1, base({acceptance_criteria: ['renders a frame'], required_tests: ['npm test'], resource_restrictions: ['no network']})).assignment
  const r = w.h.assignment_manifest(P1, {id: a.id})
  assert.deepEqual(parseManifest(r.body), r.manifest)
  assert.equal(r.manifest.schema, 'mrm-assignment/1'); assert.equal(r.manifest.release_restrictions, 'draft_pr_only'); assert.equal(r.manifest.rules.merge, false)
  assert.ok(r.body.includes(MANIFEST_MARKER)); assert.ok(r.body.includes('draft'))
  assert.equal(code(() => parseManifest('no marker here')), 'E_INVALID')
  assert.equal(code(() => parseManifest(r.body + '\n' + r.body)), 'E_INVALID', 'two markers are ambiguous')
  assert.equal(code(() => parseManifest(MANIFEST_MARKER + '\n```json\n{bad\n```')), 'E_INVALID')
  assert.equal(code(() => parseManifest(r.body.replace('draft_pr_only', 'merge_ok'))), 'E_INVALID')
  assert.equal(code(() => parseManifest(r.body.replace('"scope"', '"extra": 1,\n  "scope"'))), 'E_INVALID', 'unknown key')
  assert.equal(code(() => parseManifest(MANIFEST_MARKER + '\n```json\n' + JSON.stringify(buildManifest({...a, expires: T0})) + '\n```' + ' '.repeat(40000))), 'E_TOO_LARGE')
  assert.deepEqual(parseManifest(renderBody(r.manifest)), r.manifest)
})

const report = (a, o = {}) => STATUS_MARKER + '\n```json\n' + JSON.stringify({schema: 'mrm-assignment-status/1', assignment: a.id, seq: 1, status: 'in_progress', branch: a.branch, ...o}) + '\n```'

test('status report parser rejects malformed, oversize and unauthorized input', () => {
  const a = {id: 'asg-0123456789abcdef', branch: 'duet/asg-0123456789abcdef'}
  assert.equal(parseStatusReport(report(a, {commits: ['abc1234'], pr: 'example/repo#4', message: 'ok'})).status, 'in_progress')
  const bad = [report(a, {status: 'accepted'}), report(a, {status: 'verifying'}), report(a, {seq: 0}), report(a, {seq: 1.5}), report(a, {commits: ['zz']}), report(a, {pr: 'nope'}),
    report(a, {extra: 1}), report(a, {paid_usage: 'none'}), report(a, {message: 'x'.repeat(501)}), report({...a, id: 'asg-short'}), STATUS_MARKER + '\n```json\n[1]\n```', 'plain text',
    STATUS_MARKER + ' ' + STATUS_MARKER + '\n```json\n{}\n```', report(a).replace('mrm-assignment-status/1', 'mrm-assignment-status/2').replace(STATUS_MARKER, STATUS_MARKER)]
  for (const t of bad) assert.equal(code(() => parseStatusReport(t)), 'E_INVALID', t.slice(0, 80))
  assert.equal(code(() => parseStatusReport(report(a, {message: 'x'.repeat(MAX_REPORT_BYTES)}))), 'E_TOO_LARGE')
  assert.equal(code(() => parseStatusReport(null)), 'E_INVALID')
})

test('ingesting reports: progress, replay ignored, wrong branch refused, paid-usage signal is flagged per assignment', () => {
  const w = fresh(); ready(w)
  const a = w.h.assignment_create(P1, base()).assignment
  assert.equal(code(() => w.h.assignment_ingest_status(P1, {text: report(a)})), 'E_CONFLICT', 'not dispatched yet')
  dispatch(w, a.id)
  assert.equal(code(() => w.h.assignment_ingest_status(P1, {text: report(a, {branch: 'main'})})), 'E_FORBIDDEN')
  assert.equal(code(() => w.h.assignment_ingest_status(P1, {text: report(a, {pr: 'example/other#1'})})), 'E_INVALID')
  const r1 = w.h.assignment_ingest_status(P1, {text: report(a, {seq: 1, commits: ['abcdef1']})})
  assert.equal(r1.assignment.status, 'in_progress'); assert.deepEqual(r1.assignment.result_commits, ['abcdef1'])
  assert.equal(w.h.provider_status(OWNER, {id: 'duet'}).providers[0].last_communication, T0)
  assert.equal(w.h.provider_status(OWNER, {id: 'duet'}).providers[0].last_activity, null, 'a report is not verified activity')
  assert.equal(w.h.assignment_ingest_status(P1, {text: report(a, {seq: 1, status: 'pr_open'})}).duplicate, true)
  assert.equal(w.h.assignment_get(P1, {id: a.id}).assignment.status, 'in_progress')
  const r3 = w.h.assignment_ingest_status(P1, {text: report(a, {seq: 3, status: 'pr_open', pr: 'example/repo#9', paid_usage: 'suspected'})})
  assert.deepEqual(r3.assignment.pr_refs, ['example/repo#9']); assert.equal(r3.paid_usage_flagged, true); assert.equal(r3.provider_suspended, undefined)
  const own = () => w.h.provider_status(P1, {id: 'duet'}).providers[0], ownerView = () => w.h.provider_status(OWNER, {id: 'duet'}).providers[0]
  assert.equal(ownerView().suspended, false, 'an unauthenticated report never flips the provider-wide state')
  assert.equal(w.db.prepare('SELECT paid_usage FROM providers').get().paid_usage, 'unknown')
  assert.equal(ownerView().owner_review_needed, true); assert.equal(ownerView().paid_usage_flags_open[0].project, 'alpha'); assert.equal(own().paid_usage_review_pending, true)
  assert.equal(code(() => w.h.assignment_create(P1, base({scope: ['docs']}))), 'E_FORBIDDEN', 'the reporter gets no new assignments')
  // owner mandate: suspected paid usage suspends NEW assignments for the provider (one account) for every project until owner review,
  // without naming the reporter and without setting the provider-wide paid_usage level
  const e2 = (() => { try { w.h.assignment_create(P2, base({scope: ['other']})); return null } catch (e) { return e } })()
  assert.equal(e2?.code, 'E_FORBIDDEN', 'other projects get no new assignments either while the flag is open')
  assert.ok(!/alpha|this project/.test(e2.message), 'the refusal never names the reporting project')
  assert.equal(w.h.provider_status(P2, {id: 'duet'}).providers[0].paid_usage_review_pending, true)
  w.h.assignment_ingest_status(P1, {text: report(a, {seq: 4, status: 'pr_open', paid_usage: 'detected'})})
  assert.equal(w.db.prepare("SELECT level FROM paid_usage_flags WHERE state='open'").get().level, 'detected', 'signals only escalate')
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM audit WHERE op='paid_usage_flag'").get().n, 2, 'flagging is audited')
  assert.equal(OPS.paid_usage_review.auth, 'owner')
  assert.equal(code(() => w.h.paid_usage_review(OWNER, {id: 1, outcome: 'dismiss', evidence: ' '})), 'E_INVALID')
  w.h.paid_usage_review(OWNER, {id: 1, outcome: 'dismiss', evidence: 'billing page shows nothing'})
  assert.equal(ownerView().owner_review_needed, false); assert.equal(w.h.assignment_create(P1, base({scope: ['docs']})).existing, false, 'cleared by the owner only')
  const b = w.h.assignment_create(P1, base({scope: ['lib']})).assignment, x = w.h.assignment_create(P1, base({scope: ['x']})).assignment; dispatch(w, b.id)
  w.h.assignment_ingest_status(P1, {text: report(b, {seq: 1, paid_usage: 'suspected'})})
  const flag = ownerView().paid_usage_flags_open[0]
  assert.equal(code(() => dispatch(w, x.id)), 'E_FORBIDDEN', 'a queued assignment of the reporter cannot be dispatched either')
  w.h.paid_usage_review(OWNER, {id: flag.id, outcome: 'confirm', evidence: 'invoice line seen'})
  assert.equal(ownerView().suspended, true, 'owner confirmation suspends the provider for everyone'); assert.equal(w.h.provider_status(P2, {id: 'duet'}).providers[0].suspended, true)
})

test('expiry releases the branch and blocks further movement', () => {
  const w = fresh(); ready(w)
  const a = w.h.assignment_create(P1, base({expires_in_s: 60})).assignment
  w.clock.t += 61
  assert.equal(w.h.assignment_get(P1, {id: a.id}).assignment.status, 'expired')
  assert.equal(code(() => dispatch(w, a.id)), 'E_CONFLICT')
  assert.equal(w.h.assignment_create(P1, base({base_commit: SHA2, branch: a.branch})).existing, false)
})

test('restart recovery: reopening the database duplicates nothing and keeps state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-asg-'))
  const paths = {data: dir, db: join(dir, 'manager.sqlite'), backups: join(dir, 'backups')}
  try {
    let db = open(paths); const clock = {t: T0}
    let w = {db, clock, h: createHandlers({db, now: () => clock.t})}
    ready(w)
    const id = w.h.assignment_create(P1, base()).assignment.id
    dispatch(w, id); w.h.assignment_ingest_status(P1, {text: report({id, branch: 'duet/' + id}, {seq: 2})})
    db.close()
    db = open(paths); w = {db, clock, h: createHandlers({db, now: () => clock.t})}
    const again = w.h.assignment_create(P1, base())
    assert.equal(again.existing, true); assert.equal(again.assignment.status, 'in_progress'); assert.equal(again.assignment.last_report_seq, 2)
    assert.equal(w.h.assignment_ingest_status(P1, {text: report({id, branch: 'duet/' + id}, {seq: 2})}).duplicate, true)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 1)
    assert.equal(code(() => w.h.assignment_update(P1, {id, status: 'dispatched', coordinator: 'coord-z', current_head: SHA})), 'E_CONFLICT')
    assert.equal(w.h.provider_status(OWNER, {id: 'duet'}).providers[0].repo_authorization[REPO].level, 'write')
    db.close()
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('owner ops are owner-only and never on MCP; assignment ops are registered', () => {
  const mcp = new Set(mcpTools().map(t => t.name))
  for (const n of ['provider_register', 'provider_update']) { assert.equal(OPS[n].auth, 'owner'); assert.equal(mcp.has(n), false) }
  for (const n of ['provider_status', 'assignment_create', 'assignment_get', 'assignment_list', 'assignment_update', 'assignment_cancel', 'assignment_manifest', 'assignment_ingest_status']) assert.ok(OPS[n], n)
  input('assignment_create', base())
  assert.equal(code(() => input('assignment_create', base({release_restrictions: 'merge_allowed'}))), 'E_INVALID')
  const w = fresh()
  assert.equal(code(() => w.h.assignment_list({kind: 'enroll', project: null}, {})), 'E_FORBIDDEN')
})

test('structured formats are enforced in code (schema stays generator-friendly)', () => {
  const w = fresh(); ready(w)
  for (const bad of [{repo: 'no-slash'}, {base_commit: 'xyz'}, {repo: 'a/b/c'}]) assert.equal(code(() => w.h.assignment_create(P1, base(bad))), 'E_INVALID', JSON.stringify(bad))
  const id = w.h.assignment_create(P1, base()).assignment.id
  assert.equal(code(() => w.h.assignment_get(P1, {id: 'duet'})), 'E_INVALID')
  assert.equal(code(() => w.h.assignment_update(P1, {id, pr_refs: ['bad']})), 'E_INVALID')
  assert.equal(code(() => w.h.assignment_update(P1, {id, result_commits: ['nothex!']})), 'E_INVALID')
  assert.equal(code(() => w.h.provider_update(OWNER, {id: 'duet', repo_authorization: {repo: 'bad', level: 'read', evidence: 'x'}})), 'E_INVALID')
})

test('GitHub adapter is disabled by default and runs only through the injected executor', async () => {
  const calls = []
  const exec = async (file, args) => { calls.push([file, args]); return {code: 0, stdout: JSON.stringify({comments: [{body: 'hi'}]}), stderr: ''} }
  const off = createGithubAdapter({exec})
  assert.equal(off.enabled, false)
  await assert.rejects(off.comment(REPO, 1, 'x'), {code: 'E_UNAVAILABLE'})
  assert.equal(calls.length, 0)
  const on = createGithubAdapter({enabled: true, exec})
  await on.createIssue(REPO, 'title', 'body'); await on.comment(REPO, 7, 'body')
  assert.deepEqual(await on.readComments(REPO, 7), ['hi'])
  assert.deepEqual(calls[1], ['gh', ['issue', 'comment', '7', '--repo', REPO, '--body', 'body']])
  await assert.rejects(on.comment('bad repo; rm', 1, 'x'), {code: 'E_INVALID'})
  await assert.rejects(on.comment(REPO, '1; x', 'x'), {code: 'E_INVALID'})
  const fail = createGithubAdapter({enabled: true, exec: async () => ({code: 1, stdout: '', stderr: 'secret detail'})})
  await assert.rejects(fail.comment(REPO, 1, 'x'), e => e.code === 'E_UNAVAILABLE' && !/secret/.test(e.message))
})

test('compartments: hidden projects see nothing of each other through the daemon', async () => {
  const sb = await sandbox({tag: 'mr-asg-', disclosure: 'restricted'})
  const d = await sb.startDaemon()
  try {
    const reg = async name => { const dir = sb.repo(name); const r = await d.api(sb.enroll, 'register', {root: dir, worktree: dir, provider: 'claude', session: 's-' + name}); assert.equal(r.ok, true); return {id: r.data.project, key: r.data.key} }
    const alpha = await reg('quokkasecret'), beta = await reg('plainbeta')
    const own = (await d.api(sb.owner, 'provider_register', {id: 'duet', environment: 'remote sandbox', concurrency_limit: 2}))
    assert.equal(own.ok, true, JSON.stringify(own.json))
    assert.equal((await d.api(alpha.key, 'provider_register', {id: 'x', environment: 'y'})).ok, false, 'projects cannot register providers')
    assert.equal((await d.api(alpha.key, 'provider_update', {id: 'duet', paid_usage: 'none', paid_usage_evidence: 'x'})).ok, false)
    assert.equal((await d.api(sb.owner, 'provider_update', {id: 'duet', auth_status: 'ok', repo_authorization: {repo: 'example/hidden-repo', level: 'write', evidence: 'confirmed'}})).ok, true)
    const created = await d.api(alpha.key, 'assignment_create', {repo: 'example/hidden-repo', base_commit: SHA, provider: 'duet', scope: ['src']})
    assert.equal(created.ok, true, JSON.stringify(created.json))
    const id = created.data.assignment.id
    const probe = await d.api(beta.key, 'assignment_get', {id}), none = await d.api(beta.key, 'assignment_get', {id: 'asg-0000000000000000'})
    assert.equal(probe.status, none.status); assert.equal(probe.json.error?.code, 'E_NOT_FOUND'); assert.equal(probe.json.error?.code, none.json.error?.code)
    for (const [op, a] of [['assignment_list', {}], ['provider_status', {}], ['assignment_manifest', {id}], ['assignment_cancel', {id}]]) {
      const r = await d.api(beta.key, op, a)
      assert.ok(!JSON.stringify(r.json).includes('hidden-repo') && !JSON.stringify(r.json).includes(id), op + ' leaked')
    }
    assert.equal((await d.api(beta.key, 'assignment_list', {})).data.items.length, 0)
    assert.equal((await d.api(alpha.key, 'provider_status', {})).data.providers[0].repo_authorization['example/hidden-repo'].level, 'write')
    assert.deepEqual((await d.api(beta.key, 'provider_status', {})).data.providers[0].repo_authorization, {})
    assert.equal((await d.api(sb.owner, 'assignment_list', {})).data.items.length, 1)
  } finally { await sb.cleanup() }
})


test('classification tiers: strict refuses remote providers; elevated needs an owner-trusted provider', () => {
  let tier = 'strict'
  const db = new DatabaseSync(':memory:')
  for (let i = 1; i <= SCHEMA_VERSION; i++) db.exec(MIGRATIONS[i])
  const h = createHandlers({db, now: () => T0, tierOf: () => tier})
  h.provider_register(OWNER, {id: 'duet', environment: 'remote sandbox', concurrency_limit: 2})
  h.provider_update(OWNER, {id: 'duet', auth_status: 'ok', repo_authorization: {repo: REPO, level: 'write', evidence: 'owner confirmed'}})
  assert.equal(h.provider_status(OWNER, {id: 'duet'}).providers[0].trusted_for_elevated, false, 'default is not trusted')
  assert.throws(() => h.assignment_create(P1, base()), e => e.code === 'E_FORBIDDEN' && /tier_strict/.test(e.message))
  h.provider_update(OWNER, {id: 'duet', trusted_for_elevated: true})
  assert.throws(() => h.assignment_create(P1, base()), e => e.code === 'E_FORBIDDEN' && /tier_strict/.test(e.message), 'trust never lifts strict')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0)
  tier = 'elevated'
  h.provider_update(OWNER, {id: 'duet', trusted_for_elevated: false})
  assert.throws(() => h.assignment_create(P1, base()), e => e.code === 'E_FORBIDDEN' && /tier_elevated_untrusted/.test(e.message))
  h.provider_update(OWNER, {id: 'duet', trusted_for_elevated: true})
  const id = h.assignment_create(P1, base()).assignment.id
  tier = 'standard'
  assert.equal(h.assignment_update(P1, {id, status: 'dispatched', coordinator: 'c1', current_head: SHA}).assignment.status, 'dispatched')
  const id2 = h.assignment_create(P1, base({scope: ['docs']})).assignment.id
  tier = 'strict'
  assert.throws(() => h.assignment_update(P1, {id: id2, status: 'dispatched', coordinator: 'c1', current_head: SHA}), e => e.code === 'E_FORBIDDEN', 'a tier raised after creation blocks dispatch')
  assert.equal(code(() => validate(OPS.provider_update.input, {id: 'duet', trusted_for_elevated: 'yes'})), 'E_INVALID')
  assert.equal(OPS.provider_update.auth, 'owner')
})

test('re-creating after a terminal assignment yields a new deterministic generation, never the dead row', () => {
  const w = fresh(); ready(w)
  const a = w.h.assignment_create(P1, base()).assignment
  w.h.assignment_cancel(P1, {id: a.id})
  const b = w.h.assignment_create(P1, base())
  assert.equal(b.existing, false); assert.notEqual(b.assignment.id, a.id); assert.equal(b.assignment.status, 'queued')
  assert.equal(b.assignment.id, assignmentId(base({gen: 1})), 'salted deterministically')
  assert.equal(w.h.assignment_create(P1, base()).assignment.id, b.assignment.id, 'replay of the live generation still dedupes')
  w.h.assignment_cancel(P1, {id: b.assignment.id})
  const c = w.h.assignment_create(P1, base()).assignment
  assert.equal(c.id, assignmentId(base({gen: 2}))); assert.equal(w.h.assignment_get(P1, {id: a.id}).assignment.status, 'cancelled', 'history is kept')
  // expiry is terminal too
  w.clock.t += 8 * 86400
  assert.equal(w.h.assignment_create(P1, base()).existing, false)
  assert.equal(assignmentId(base()), assignmentId(base({gen: 0})))
})

test('projects cannot self-verify, self-accept or self-reject; review is owner-only and off MCP', () => {
  const w = fresh(); ready(w)
  const id = w.h.assignment_create(P1, base()).assignment.id
  dispatch(w, id)
  w.h.assignment_update(P1, {id, status: 'in_progress'}); w.h.assignment_update(P1, {id, status: 'pr_open'})
  for (const [s, c] of [['verifying', 'E_FORBIDDEN'], ['accepted', 'E_CONFLICT'], ['rejected', 'E_FORBIDDEN'], ['expired', 'E_FORBIDDEN']]) assert.equal(code(() => w.h.assignment_update(P1, {id, status: s})), c, s)
  assert.equal(w.h.assignment_get(P1, {id}).assignment.status, 'pr_open', 'nothing moved')
  assert.equal(w.db.prepare('SELECT last_activity FROM providers').get().last_activity, null)
  const mcp = new Set(mcpTools().map(t => t.name))
  for (const n of ['assignment_review', 'paid_usage_review']) { assert.equal(OPS[n].auth, 'owner'); assert.equal(mcp.has(n), false, n) }
  assert.equal(code(() => validate(OPS.assignment_review.input, {id, status: 'cancelled'})), 'E_INVALID')
  assert.equal(w.h.assignment_review(OWNER, {id, status: 'verifying'}).assignment.status, 'verifying')
  assert.equal(code(() => w.h.assignment_review(OWNER, {id, status: 'verifying'})), 'E_CONFLICT', 'invalid transitions still raise')
  w.h.assignment_review(OWNER, {id, status: 'accepted'})
  assert.equal(w.db.prepare('SELECT last_activity FROM providers').get().last_activity, T0)
  assert.equal(code(() => w.h.assignment_review(OWNER, {id, status: 'rejected'})), 'E_CONFLICT')
})

test('the dispatch lease is keyed to the authenticated project, not a caller-chosen name', () => {
  const w = fresh(); ready(w, {limit: 5})
  const a = w.h.assignment_create(P1, base()).assignment.id, b = w.h.assignment_create(P2, base({scope: ['docs']})).assignment.id
  dispatch(w, a, {coordinator: 'shared-label'})
  assert.equal(w.h.assignment_update(P2, {id: b, status: 'dispatched', coordinator: 'other-label', current_head: SHA}).assignment.status, 'dispatched', 'another project cannot hold or starve it')
  const c = w.h.assignment_create(P1, base({scope: ['lib']})).assignment.id
  assert.equal(code(() => dispatch(w, c, {coordinator: 'intruder'})), 'E_CONFLICT', 'same project, other label waits for the lapse')
  assert.equal(code(() => dispatch(w, c, {coordinator: 'shared-label'})), null, 'the holder renews')
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM assignment_coordinator WHERE name='dispatch'").get().n, 0)
})

test('foreign conflicts answer identically and provider_status is scoped to the caller', () => {
  const w = fresh(); ready(w, {limit: 5})
  const a = w.h.assignment_create(P1, base({branch: 'duet/mine'})).assignment
  const msgs = new Set()
  for (const o of [base({branch: 'duet/mine'}), base({scope: ['src/render/x'], base_commit: SHA2}), base({branch: 'duet/mine', scope: ['zzz']})]) {
    try { w.h.assignment_create(P2, o) } catch (e) { assert.equal(e.code, 'E_CONFLICT'); msgs.add(e.message) }
  }
  try { w.h.assignment_create(P2, base({branch: 'duet/mine'})) } catch (e) { msgs.add(e.message) }
  assert.deepEqual([...msgs], ['assignment unavailable'], 'id, branch and scope clashes with another project are indistinguishable')
  dispatch(w, a.id)
  w.h.assignment_ingest_status(P1, {text: report(a, {seq: 1})})
  const seen = w.h.provider_status(P2, {id: 'duet'}).providers[0]
  assert.equal(seen.active_assignments, 0, 'only the caller\'s own count'); assert.equal(seen.last_communication, undefined); assert.equal(seen.last_activity, undefined)
  assert.equal(w.h.provider_status(P1, {id: 'duet'}).providers[0].active_assignments, 1)
  const own = w.h.provider_status(OWNER, {id: 'duet'}).providers[0]
  assert.equal(own.active_assignments, 1); assert.equal(own.last_communication, T0)
})

test('tier is re-checked on update and ingest after dispatch; cancel stays possible', () => {
  let tier = 'standard'
  const db = new DatabaseSync(':memory:')
  for (let i = 1; i <= SCHEMA_VERSION; i++) db.exec(MIGRATIONS[i])
  const h = createHandlers({db, now: () => T0, tierOf: () => tier})
  h.provider_register(OWNER, {id: 'duet', environment: 'remote sandbox', concurrency_limit: 3})
  h.provider_update(OWNER, {id: 'duet', auth_status: 'ok', repo_authorization: {repo: REPO, level: 'write', evidence: 'owner confirmed'}})
  const a = h.assignment_create(P1, base()).assignment, b = h.assignment_create(P1, base({scope: ['docs']})).assignment
  for (const x of [a, b]) h.assignment_update(P1, {id: x.id, status: 'dispatched', coordinator: 'c1', current_head: SHA})
  tier = 'strict'
  assert.throws(() => h.assignment_ingest_status(P1, {text: report(a)}), e => e.code === 'E_FORBIDDEN' && /tier_strict/.test(e.message))
  assert.throws(() => h.assignment_update(P1, {id: a.id, status: 'in_progress'}), e => e.code === 'E_FORBIDDEN' && /tier_strict/.test(e.message))
  assert.throws(() => h.assignment_update(P1, {id: a.id, result_commits: ['abcdef1']}), e => e.code === 'E_FORBIDDEN')
  assert.equal(h.assignment_get(P1, {id: a.id}).assignment.status, 'dispatched')
  assert.equal(h.assignment_cancel(P1, {id: a.id}).assignment.status, 'cancelled')
  assert.equal(h.assignment_update(P1, {id: b.id, status: 'cancelled'}).assignment.status, 'cancelled')
  tier = 'elevated'
  const c = (tier = 'standard', h.assignment_create(P1, base({scope: ['lib']})).assignment)
  tier = 'elevated'
  assert.throws(() => h.assignment_update(P1, {id: c.id, status: 'dispatched', coordinator: 'c1', current_head: SHA}), e => e.code === 'E_FORBIDDEN' && /tier_elevated_untrusted/.test(e.message))
})
