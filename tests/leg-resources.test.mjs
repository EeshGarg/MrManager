// Resource requests in the legislature: pure classification table, docket redaction (strict/elevated identities, no tier field for
// non-owners), no proposal or record created from telemetry alone, routine requests recorded without a ballot, legislative requests
// filed only through the existing proposal path, and the append-only hash chain staying valid. Placeholder names only.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {sandbox, codeOf} from './helpers/sandbox.mjs'
import {sessionId} from '../lib/legislature.mjs'
import {classifyRequest, buildDocket, REQUEST_KINDS, MAX_ROUTINE_PER_PROJECT_HOUR} from '../lib/legresources.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'

const TIERS = {strict: ['vaultco*'], elevated: ['*-glass']}
const accel = {state: 'estimated', class: 'dragging', action: 'accelerate', concurrency_delta: 2, binding: 'five_hour'}
const hold = {...accel, class: 'sweet_spot', action: 'hold', concurrency_delta: 0}
const unknown = {state: 'unknown', class: null, action: 'hold', concurrency_delta: 0, binding: null}

test('classification table: routine vs legislative (pure)', () => {
  const c = (req, ctx = {}) => classifyRequest(req, ctx).class
  const table = [
    [{kind: 'concurrency_lower', amount: 1}, {}, 'routine'],
    [{kind: 'concurrency_raise', amount: 1}, {pacing: accel}, 'routine'],
    [{kind: 'concurrency_raise', amount: 2}, {pacing: accel}, 'routine'],
    [{kind: 'concurrency_raise', amount: 3}, {pacing: accel}, 'legislative'],      // exceeds the pacing delta
    [{kind: 'concurrency_raise', amount: 1}, {pacing: hold}, 'legislative'],       // pacing does not allow acceleration
    [{kind: 'concurrency_raise', amount: 1}, {pacing: unknown}, 'legislative'],    // unknown is not headroom
    [{kind: 'concurrency_raise', amount: 1}, {pacing: null}, 'legislative'],
    [{kind: 'priority_bump'}, {}, 'legislative'],                                  // current priority unknown: never headroom (was routine, skipping the P0 ceiling)
    [{kind: 'priority_bump', from_priority: 4}, {}, 'routine'],
    [{kind: 'priority_bump', levels: 2}, {}, 'legislative'],
    [{kind: 'priority_bump', levels: 1, from_priority: 1}, {}, 'legislative'],     // would reach the reserved P0
    [{kind: 'priority_bump', levels: 1, from_priority: 3}, {}, 'routine'],
    [{kind: 'worker_allocation', amount: 1}, {tier: 'standard'}, 'routine'],
    [{kind: 'worker_allocation', amount: 2}, {tier: 'standard'}, 'legislative'],
    [{kind: 'worker_allocation', amount: 1}, {tier: 'standard', bounds: {max_workers: 3}}, 'routine'],
    [{kind: 'worker_allocation', amount: 1}, {tier: 'strict'}, 'legislative'],    // same non-routine shape as an over-bound request; the handler refuses it
    [{kind: 'policy_change'}, {pacing: accel}, 'legislative'],
    [{kind: 'threshold_change'}, {pacing: accel}, 'legislative'],
    [{kind: 'tier_change'}, {pacing: accel}, 'legislative'],
    [{kind: 'reserve_change'}, {pacing: accel}, 'legislative'],
  ]
  for (const [req, ctx, want] of table) assert.equal(c(req, ctx), want, JSON.stringify([req, want]))
  for (const k of ['policy_change', 'threshold_change', 'tier_change', 'reserve_change']) assert.ok(classifyRequest({kind: k}).proposal, k)
  assert.equal(classifyRequest({kind: 'concurrency_lower'}).proposal, null)
  assert.throws(() => classifyRequest({kind: 'nope'}), {code: 'E_INVALID'})
  assert.equal(REQUEST_KINDS.length, 8)
})

test('docket (pure): strict and elevated appear only as counts; non-owner views carry no tier breakdown', () => {
  const rows = [{project: 'plain-1', state: 'queued'}, {project: 'plain-1', state: 'running'}, {project: 'vaultco-x', state: 'queued'}, {project: 'a-glass', state: 'dispatching'}, {project: 'a-glass', state: 'done'}]
  const tierOf = p => p.startsWith('vaultco') ? 'strict' : p.endsWith('-glass') ? 'elevated' : 'standard'
  const owner = buildDocket({pacing: accel, rows, tierOf, mode: 'owner'})
  assert.deepEqual(owner.queue.organization, {queued: 2, running: 2})
  assert.deepEqual(owner.queue.by_tier.strict, {queued: 1, running: 0})
  assert.deepEqual(owner.queue.by_tier.elevated, {queued: 0, running: 1})
  assert.deepEqual(owner.queue.by_tier.standard.projects, [{project: 'plain-1', queued: 1, running: 1}])
  assert.ok(!JSON.stringify(owner).includes('vaultco') && !JSON.stringify(owner).includes('a-glass'))
  const mine = JSON.stringify(buildDocket({pacing: accel, rows, tierOf, mode: {project: 'plain-1'}}))
  const rec = JSON.stringify(buildDocket({pacing: accel, rows, tierOf}))
  for (const s of [mine, rec]) assert.ok(!/vaultco|a-glass|"tier|by_tier|strict|elevated/.test(s), s)
  assert.deepEqual(buildDocket({pacing: accel, rows, tierOf, mode: {project: 'plain-1'}}).queue.own, {queued: 1, running: 1})
  assert.deepEqual(buildDocket({pacing: null}).pacing, {state: 'unknown', class: null, action: null, binding: null, advisory: true})   // unknown, never zero-filled
  assert.deepEqual(buildDocket({pacing: null}).queue.organization, {queued: 0, running: 0})
})

async function world() {
  const sb = await sandbox({tag: 'mr-legres-', disclosure: 'public', config: {classification_tiers: TIERS}})
  const core = sb.core()
  const std = sb.project(core, 'plainfolk'), std2 = sb.project(core, 'openpub'), strict = sb.project(core, 'vaultco-core'), elev = sb.project(core, 'glasshouse-glass')
  const q = (p, state, n = 1) => { for (let i = 0; i < n; i++) core.db.prepare("INSERT INTO compute_queue(project,repo_ref,job_kind,state,created,updated) VALUES(?,?,?,?,?,?)").run(p.id, 'r' + i, 'test', state, sb.T0, sb.T0) }
  return {sb, core, std, std2, strict, elev, q, S: sb.T0 + 900}
}
const rows = (core, kind) => core.db.prepare('SELECT * FROM leg_records WHERE kind=? ORDER BY seq').all(kind).map(r => ({...r, body: JSON.parse(r.body)}))

test('session briefing carries the docket without identities or tiers; telemetry alone creates no proposal, ballot or record', async () => {
  const w = await world()
  try {
    w.q(w.std, 'queued', 2); w.q(w.strict, 'running'); w.q(w.elev, 'queued'); w.q(w.std2, 'running')
    for (let i = 1; i <= 8; i++) { w.sb.setClock(w.S + i * 900 + 1); w.std.call('legislature_agenda') }
    const opens = rows(w.core, 'session_open')
    assert.ok(opens.length >= 6)
    for (const o of opens) {
      const d = o.body.resource_docket
      assert.ok(d && d.advisory === true, 'docket attached at every session open')
      assert.deepEqual(d.queue.organization, {queued: 3, running: 2})
      assert.equal(d.pacing.state, 'unknown')                       // no provider telemetry in the sandbox: unknown, never zero
      assert.ok(!/plainfolk|openpub|vaultco|glasshouse|"tier|strict|elevated/.test(JSON.stringify(o.body.resource_docket)))
    }
    const sid = sessionId(w.S + 900)
    assert.deepEqual(w.std.call('legislature_session', {session: sid}).resource_docket.queue.organization, {queued: 3, running: 2})
    for (const k of ['proposal', 'motion', 'ballot', 'resource_routine']) assert.equal(rows(w.core, k).length, 0, k + ' must not be generated from telemetry')
    // reading the docket creates nothing either
    w.std.call('resource_docket'); w.sb.ownerCall(w.core, 'resource_docket')
    assert.equal(rows(w.core, 'proposal').length + rows(w.core, 'resource_routine').length, 0)
    assert.equal(w.sb.ownerCall(w.core, 'legislature_verify').ok, true)
  } finally { await w.sb.cleanup() }
})

test('resource_docket: owner sees tier counts (names only for standard); projects see own counts and totals; no tier field for non-owners', async () => {
  const w = await world()
  try {
    w.q(w.std, 'queued', 2); w.q(w.strict, 'running', 3); w.q(w.elev, 'queued', 4)
    const o = w.sb.ownerCall(w.core, 'resource_docket')
    assert.deepEqual(o.queue.by_tier.strict, {queued: 0, running: 3})
    assert.deepEqual(o.queue.by_tier.elevated, {queued: 4, running: 0})
    assert.equal(o.queue.by_tier.standard.projects.length, 1)
    assert.ok(!JSON.stringify(o).includes(w.strict.id) && !JSON.stringify(o).includes(w.elev.id))
    for (const who of [w.std, w.std2, w.strict, w.elev]) {
      const out = JSON.stringify(who.call('resource_docket'))
      assert.ok(!/"tier"|by_tier/.test(out), out)
      for (const hidden of [w.strict, w.elev]) if (hidden !== who) assert.ok(!out.includes(hidden.id), 'leaked a tiered project id')
    }
    assert.deepEqual(w.std2.call('resource_docket').queue.own, {queued: 0, running: 0})
    assert.deepEqual(w.strict.call('resource_docket').queue.own, {queued: 0, running: 3})
    assert.equal(codeOf(() => w.core.handle(null, 'resource_docket', {})), 'E_AUTH')
  } finally { await w.sb.cleanup() }
})

test('routine requests are recorded without a ballot; legislative ones only via the proposal path; chain stays valid', async () => {
  const w = await world()
  try {
    w.sb.setClock(w.S + 1)
    const r = w.std.call('resource_request', {kind: 'concurrency_lower', amount: 1})
    assert.deepEqual([r.class, r.recorded, r.vote, r.effect], ['routine', true, false, 'recorded_only'])
    const p = w.std.call('resource_request', {kind: 'priority_bump', levels: 1, from_priority: 3, pool: 'claude'})
    assert.equal(p.class, 'routine')
    const rec = rows(w.core, 'resource_routine')
    assert.equal(rec.length, 2)
    assert.ok(rec.every(x => x.actor === w.std.id && x.body.ballot === false && x.body.effect === 'recorded_only' && x.session === null))
    assert.equal(rows(w.core, 'proposal').length + rows(w.core, 'ballot').length, 0)
    // raising concurrency with unknown pacing is not routine (unknown is not headroom): needs the proposal path
    assert.equal(w.std.code('resource_request', {kind: 'concurrency_raise', amount: 1}), 'E_INVALID')       // no rep_session / rationale
    assert.equal(rows(w.core, 'proposal').length, 0, 'a rejected submission files nothing')
    const prop = w.std.call('resource_request', {kind: 'reserve_change', rep_session: w.std.reg.session, rationale: 'raise the shared reserve for the weekly window', duration_s: 86400})
    assert.equal(prop.class, 'legislative'); assert.match(prop.proposal.item, /#1$/)
    const props = rows(w.core, 'proposal')
    assert.equal(props.length, 1); assert.equal(props[0].body.type, 'allocation_policy'); assert.equal(props[0].body.threshold, 'ordinary'); assert.equal(props[0].actor, w.std.id)
    const th = w.std2.call('resource_request', {kind: 'threshold_change', rep_session: w.std2.reg.session, rationale: 'change a threshold'})
    assert.equal(rows(w.core, 'proposal').find(x => x.item === th.proposal.item).body.threshold, 'amendment_proposal')   // still only a proposal stage; constitution untouched
    // keeper and unknown sessions cannot file; a strict project's remote worker allocation is refused outright
    assert.equal(w.std.code('resource_request', {kind: 'policy_change', rep_session: 'never-registered', rationale: 'x'}), 'E_FORBIDDEN')
    assert.equal(w.strict.code('resource_request', {kind: 'worker_allocation', amount: 1}), 'E_INVALID')   // same refusal as an incomplete legislative request: the tier is not revealed
    // enforcement is internal, not just a missing-field artifact: a complete request from a strict project is still refused and files nothing
    const before = rows(w.core, 'proposal').length + rows(w.core, 'resource_routine').length
    assert.equal(w.strict.code('resource_request', {kind: 'worker_allocation', amount: 1, rep_session: w.strict.reg.session, rationale: 'need one remote worker'}), 'E_INVALID')
    assert.equal(rows(w.core, 'proposal').length + rows(w.core, 'resource_routine').length, before, 'a strict worker allocation files no proposal or routine record')
    assert.equal(w.elev.call('resource_request', {kind: 'worker_allocation', amount: 1}).class, 'routine')
    // owner and enrollment tokens are not representatives
    assert.equal(codeOf(() => w.core.handle(w.sb.owner, 'resource_request', {kind: 'concurrency_lower'})), 'E_NOT_REGISTERED')
    assert.equal(codeOf(() => w.core.handle(w.sb.enroll, 'resource_request', {kind: 'concurrency_lower'})), 'E_NOT_REGISTERED')
    // chain valid across the new record kind; append-only triggers still refuse edits
    assert.equal(w.sb.ownerCall(w.core, 'legislature_verify').ok, true)
    assert.throws(() => w.core.db.prepare("UPDATE leg_records SET body='{}' WHERE kind='resource_routine'").run(), /immutable/)
    assert.throws(() => w.core.db.prepare("DELETE FROM leg_records WHERE kind='resource_routine'").run(), /immutable/)
    // the routine record carries no tier, and routine requests are rate limited
    assert.ok(!/"tier"|strict|elevated/.test(JSON.stringify(rec)))
    for (let i = 0; i < MAX_ROUTINE_PER_PROJECT_HOUR - 2; i++) w.std.call('resource_request', {kind: 'concurrency_lower'})
    assert.equal(w.std.code('resource_request', {kind: 'concurrency_lower'}), 'E_RATE_LIMIT')
    assert.equal(w.sb.ownerCall(w.core, 'legislature_verify').ok, true)
  } finally { await w.sb.cleanup() }
})

test('ops: both are available to representatives and MCP; neither is owner-only', () => {
  for (const n of ['resource_docket', 'resource_request']) { assert.notEqual(OPS[n].auth, 'owner'); assert.ok(mcpTools().some(t => t.name === n), n) }
  assert.equal(OPS.resource_request.auth, 'project')
})
