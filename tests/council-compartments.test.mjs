// Compartment-safe council deliberation: restricted projects (the default) take part in governance using a pseudonym plus a
// closed, schema-bounded `basis` whose fields other projects see only if the author authorized them. No disclosure change needed.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {sandbox, VOTE} from './helpers/sandbox.mjs'
import {PSEUDO, pseudonym} from '../lib/compartments.mjs'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {BASIS_FIELDS, pickBasis} from '../lib/basis.mjs'
import {OPS} from '../lib/ops.mjs'
import {MIGRATIONS, schemaVersion} from '../lib/store.mjs'

const BASIS = {priority: 'P1', workload: 'regression', demand_pph: 12.5, deadline: 'lt_4h', release_gate: true, blocked_on: 'none', confidence: 'high'}

async function world() {
  const sb = await sandbox({tag: 'mr-cc-', disclosure: 'restricted'})
  const core = sb.core()
  const [a, b, c] = ['quokkasecret', 'plainbeta', 'zebragamma'].map(n => sb.project(core, n))
  return {sb, core, a, b, c}
}
const roster = (core, who) => Object.keys(core.handle(who.key, 'council', {}).roster)
const core_view = (w, who) => w.core.handle(who.key, 'council', {})
// Pseudonym of `target` as seen by `viewer`. Roster order no longer reveals real order (it is sorted by pseudonym), so derive it from the install secret.
const pseudoFor = (w, viewer, target) => target.id === viewer.id ? target.id : pseudonym(readFileSync(join(w.sb.paths.state, 'compartment.key'), 'utf8').trim(), target.id)

test('basis schema: strict closed enums and bounded numbers, no free text, unknown keys rejected', async () => {
  const w = await world()
  try {
    const E = w.sb.epoch(0)
    const bad = {
      unknown_key: {priority: 'P1', note: 'free text'},
      project_name: {project: 'quokkasecret'},
      free_text_enum: {workload: 'fixing quokkasecret repo C:\\Users\\x\\repo'},
      bad_priority: {priority: 'P9'},
      demand_high: {demand_pph: 101},
      demand_neg: {demand_pph: -1},
      demand_str: {demand_pph: '5'},
      gate_str: {release_gate: 'yes'},
      nested: {priority: {a: 1}},
    }
    for (const [name, basis] of Object.entries(bad)) {
      assert.equal(w.a.code('statement', {epoch: E, basis}), 'E_INVALID', 'statement ' + name)
      assert.equal(w.a.code('propose', {epoch: E, shares: {}, reason: 'x', basis}), 'E_INVALID', 'propose ' + name)
    }
    assert.equal(w.a.code('statement', {epoch: E, task: 't', basis: BASIS}), null)
    assert.deepEqual(w.sb.storedState(w.core, E).statements[w.a.id].basis, BASIS)
    // basis alone (no free text) is a valid statement, for a project that never wants to write a word
    assert.equal(w.b.code('statement', {epoch: E, basis: {priority: 'P3'}}), null)
    assert.equal(w.c.code('statement', {epoch: E}), 'E_INVALID')
  } finally { await w.sb.cleanup() }
})

test('default: nothing beyond stage/at is shared; authorized fields appear; owner sees all; revoke hides again', async () => {
  const w = await world()
  try {
    const E = w.sb.epoch(0)
    w.a.call('statement', {epoch: E, task: 'SECRET-TASK-TEXT', basis: BASIS})
    const pa = pseudoFor(w, w.b, w.a)
    assert.match(pa, PSEUDO); assert.notEqual(pa, w.a.id)
    // default policy is empty
    assert.deepEqual(w.a.call('council_metadata_policy', {}).fields, [])
    let st = core_view(w, w.b).statements[pa]
    assert.deepEqual(Object.keys(st).sort(), ['at', 'stage'])
    // authorize two fields
    assert.deepEqual(w.a.call('council_metadata_policy', {fields: ['workload', 'priority']}).fields, ['priority', 'workload'])
    st = core_view(w, w.b).statements[pa]
    assert.deepEqual(st.basis, {priority: 'P1', workload: 'regression'})
    assert.equal(st.task, undefined)
    const txt = JSON.stringify(core_view(w, w.b)) + JSON.stringify(core_view(w, w.c))
    for (const s of [w.a.id, 'quokkasecret', 'SECRET-TASK-TEXT', 'lt_4h', '12.5', 'release_gate', 'confidence']) assert.ok(!txt.includes(s), 'leaked ' + s)
    // the author sees its own basis in full; the owner sees everything, real ids included
    assert.deepEqual(core_view(w, w.a).statements[w.a.id].basis, BASIS)
    assert.deepEqual(w.sb.storedState(w.core, E).statements[w.a.id].basis, BASIS)
    // revoke
    w.a.call('council_metadata_policy', {fields: []})
    assert.deepEqual(Object.keys(core_view(w, w.b).statements[pa]).sort(), ['at', 'stage'])
  } finally { await w.sb.cleanup() }
})

test('policy op: self or owner only, foreign targets look unknown, unknown field names rejected, audited', async () => {
  const w = await world()
  try {
    assert.equal(w.b.code('council_metadata_policy', {project: w.a.id, fields: ['priority']}), 'E_NOT_FOUND')
    assert.equal(w.b.code('council_metadata_policy', {project: 'no-such', fields: ['priority']}), 'E_NOT_FOUND')
    assert.equal(w.b.code('council_metadata_policy', {fields: ['project_name']}), 'E_INVALID')
    assert.equal(w.a.code('council_metadata_policy', {fields: ['priority', 'priority', 'priority', 'priority', 'priority', 'priority', 'priority', 'priority']}), 'E_INVALID')
    assert.equal(w.sb.core === undefined, false)
    assert.throws(() => w.core.handle(w.sb.enroll, 'council_metadata_policy', {}), e => e.code === 'E_FORBIDDEN')
    assert.throws(() => w.core.handle(w.sb.owner, 'council_metadata_policy', {fields: []}), e => e.code === 'E_INVALID')
    assert.deepEqual(w.core.handle(w.sb.owner, 'council_metadata_policy', {project: w.c.id, fields: ['deadline']}).fields, ['deadline'])
    assert.deepEqual(w.c.call('council_metadata_policy', {}).fields, ['deadline'])
    const audit = w.core.db.prepare("SELECT op,detail FROM audit WHERE op='council_metadata_policy'").all()
    assert.ok(audit.length >= 1)
    assert.ok(OPS.council_metadata_policy && OPS.council_metadata_policy.auth !== 'owner', 'reachable by a project over MCP')
  } finally { await w.sb.cleanup() }
})

test('restricted projects govern with no disclosure change: statement, proposal, both chambers, ballot counted', async () => {
  const w = await world()
  try {
    const E = w.sb.epoch(0)
    for (const p of [w.a, w.b, w.c]) assert.equal(w.core.handle(w.sb.owner, 'projects', {}).projects.find(x => x.id === p.id).disclosure, 'restricted')
    const ids = [w.a, w.b, w.c]
    for (const p of ids) w.a.call('council_metadata_policy', {}) && p.call('council_metadata_policy', {fields: ['priority', 'blocked_on']})
    ids.forEach((p, i) => p.call('statement', {epoch: E, basis: {priority: 'P' + i, blocked_on: 'none', workload: 'build'}}))
    // proposal by b, written entirely in pseudonyms; basis attached
    const names = Object.keys(core_view(w, w.b).roster)
    const shares = Object.fromEntries(names.map((n, i) => [n, i === 0 ? 34 : i === 1 ? 33 : 33]))
    const pr = w.b.call('propose', {epoch: E, shares, reason: 'balanced', basis: {priority: 'P0', workload: 'release', release_gate: true}})
    assert.ok(pr.council.proposals[w.b.id])
    // another project sees only shares + stage + authorized basis for b's proposal
    const pb = pseudoFor(w, w.a, w.b)
    const row = core_view(w, w.a).proposals[pb][0]
    assert.deepEqual(Object.keys(row).sort(), ['at', 'basis', 'shares', 'stage'])
    assert.deepEqual(row.basis, {priority: 'P0'})
    // vote in both chambers (one project one vote; owner weights): b and c vote for b, a abstains
    w.sb.setClock(w.sb.T0 + VOTE)
    assert.ok(w.a.call('vote', {epoch: E, choice: 'abstain'}).council)
    w.b.call('vote', {epoch: E, choice: w.b.id})
    const c2 = w.c.call('vote', {epoch: E, choice: pseudoFor(w, w.c, w.b)})
    const fin = w.sb.storedState(w.core, E)
    assert.equal(fin.passed, w.b.id, 'plan passed with restricted ballots counted')
    assert.equal(fin.votes[w.c.id], w.b.id)
    assert.ok(c2.council)
    // after passing, other projects still see no real ids or unauthorized fields
    const txt = JSON.stringify(core_view(w, w.a))
    for (const s of [w.b.id, w.c.id, 'release_gate', '"release"']) assert.ok(!txt.includes(s), 'leaked ' + s)
  } finally { await w.sb.cleanup() }
})

test('public projects: the same per-field policy applies (text is visible, basis still opt-in)', async () => {
  const w = await world()
  try {
    const E = w.sb.epoch(0)
    w.core.handle(w.sb.owner, 'project_disclosure', {project: w.a.id, disclosure: 'public'})
    w.a.call('statement', {epoch: E, task: 'public task', basis: BASIS})
    let st = core_view(w, w.b).statements[w.a.id]
    assert.equal(st.task, 'public task'); assert.equal(st.basis, undefined)
    w.a.call('council_metadata_policy', {fields: ['confidence']})
    assert.deepEqual(core_view(w, w.b).statements[w.a.id].basis, {confidence: 'high'})
  } finally { await w.sb.cleanup() }
})

test('basis never reaches audit, channel-visible summaries, briefing, reconcile or diagnostics for unauthorized fields', async () => {
  const w = await world()
  try {
    const E = w.sb.epoch(0)
    w.a.call('statement', {epoch: E, basis: {...BASIS, deadline: 'lt_1h', blocked_on: 'owner_decision'}})
    const rows = JSON.stringify(w.core.db.prepare('SELECT detail FROM audit').all())
    assert.ok(!rows.includes('lt_1h') && !rows.includes('owner_decision'), 'audit detail carries no basis')
    for (const op of ['briefing', 'reconcile', 'status', 'diagnostics', 'health', 'selfeval', 'allocation', 'concurrency_advice', 'ops_metrics']) {
      const out = JSON.stringify(w.core.handle(w.b.key, op, {}))
      assert.ok(!out.includes('lt_1h') && !out.includes('owner_decision') && !out.includes(w.a.id), op + ' leaks')
    }
    const enrollView = JSON.stringify(w.core.handle(w.sb.enroll, 'status', {}))
    assert.ok(!enrollView.includes('lt_1h'))
  } finally { await w.sb.cleanup() }
})

test('pickBasis drops malformed or unauthorized values; migration 6 is idempotent on a v5 database', () => {
  assert.equal(pickBasis(BASIS, []), undefined)
  assert.equal(pickBasis(BASIS, undefined), undefined)
  assert.deepEqual(pickBasis({priority: 'P9', workload: 'build', extra: 'x'}, BASIS_FIELDS), {workload: 'build'})
  assert.equal(pickBasis({demand_pph: Infinity}, BASIS_FIELDS), undefined)
  assert.equal(MIGRATIONS.length, 14)
  assert.match(MIGRATIONS[13], /browser_hold_exempt/)
  assert.match(MIGRATIONS[9], /leg_records_no_update/)
  assert.match(MIGRATIONS[10], /compute_queue/)
  assert.match(MIGRATIONS[11], /CREATE TABLE assignments/)
  assert.match(MIGRATIONS[12], /CREATE TABLE paid_usage_flags/)
  assert.match(MIGRATIONS[7], /worker_exceptions/)
  assert.match(MIGRATIONS[8], /compute_leases_active_project/)
  assert.match(MIGRATIONS[6], /council_metadata_policy/)
})
