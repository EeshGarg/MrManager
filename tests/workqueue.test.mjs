import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as W from '../lib/workqueue.mjs'

function setup(db = new DatabaseSync(':memory:')) {
  db.exec(W.MIGRATION_SQL)
  const clock = {t: 1000}
  const h = W.createHandlers({db, now: () => clock.t})
  return {db, clock, h}
}
const A = {project: 'alpha'}, B = {project: 'beta'}
const item = (o = {}) => ({repo_ref: 'repo-a', objective: 'do the thing', required_capability: 'model:any', priority: 3, classification: 'L1', ...o})
const claimArgs = (o = {}) => ({session: 's1', capabilities: ['model:any', 'deterministic'], max_classification: 'L2', ...o})
const code = fn => { try { fn() } catch (e) { return e.code } return null }

test('enqueue stores a resumable item and enforces size limits', () => {
  const c = setup()
  const r = c.h.work_enqueue(A, item({branch: 'feat/x', completed_steps: ['a'], remaining_steps: ['b', 'c'], evidence: ['ok']}))
  assert.equal(r.item.state, 'queued'); assert.deepEqual(r.item.remaining_steps, ['b', 'c']); assert.equal(r.item.attempts, 0)
  assert.equal(code(() => c.h.work_enqueue(A, item({objective: 'x'.repeat(1001)}))), 'E_INVALID')
  assert.equal(code(() => c.h.work_enqueue(A, item({remaining_steps: Array(51).fill('s')}))), 'E_INVALID')
  assert.equal(code(() => c.h.work_enqueue(A, item({evidence: Array(21).fill('e')}))), 'E_INVALID')
  assert.equal(code(() => c.h.work_enqueue(A, item({evidence: ['e'.repeat(201)]}))), 'E_INVALID')
  assert.equal(code(() => c.h.work_enqueue(A, item({priority: 6}))), 'E_INVALID')
  assert.equal(code(() => c.h.work_enqueue(A, item({classification: 'L5'}))), 'E_INVALID')
  assert.equal(code(() => c.h.work_enqueue(A, item({depends_on: [999]}))), 'E_INVALID')
})

test('repo_ref must be an opaque label, never a filesystem path', () => {
  const c = setup()
  for (const bad of ['C:\\Users\\x', 'C:/x', '/home/x', '../x', 'a/b', 'a\\b', 'C:repo'])
    assert.equal(code(() => c.h.work_enqueue(A, item({repo_ref: bad}))), 'E_INVALID', bad)
  assert.equal(code(() => c.h.work_enqueue(A, item({branch: '../escape'}))), 'E_INVALID')
})

test('claim is atomic: two claimers (two connections) never get the same item', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wq-'))
  const file = join(dir, 'q.db')
  const c1 = setup(new DatabaseSync(file)); c1.db.exec('PRAGMA busy_timeout=5000')
  const db2 = new DatabaseSync(file); db2.exec('PRAGMA busy_timeout=5000')
  const h2 = W.createHandlers({db: db2, now: () => c1.clock.t})
  try {
    c1.h.work_enqueue(A, item())
    const r1 = c1.h.work_claim(A, claimArgs({session: 's1'}))
    const r2 = h2.work_claim(A, claimArgs({session: 's2'}))
    assert.equal(r1.item.claimed_by, 's1'); assert.equal(r1.item.attempts, 1)
    assert.equal(r2.item, null)
    // the guarding UPDATE itself: a stale claimer that already read the row as queued changes 0 rows
    const stale = c1.db.prepare("UPDATE work_items SET state='claimed', claimed_by='s3' WHERE id=? AND state='queued'").run(r1.item.id)
    assert.equal(Number(stale.changes), 0)
    assert.equal(c1.h.work_list(A, {}).items[0].claimed_by, 's1')
  } finally { db2.close(); c1.db.close(); rmSync(dir, {recursive: true, force: true}) }
})

test('claim order: highest priority (0) first, then FIFO', () => {
  const c = setup()
  c.h.work_enqueue(A, item({priority: 3, objective: 'p3-first'}))
  c.h.work_enqueue(A, item({priority: 1, objective: 'p1'}))
  c.h.work_enqueue(A, item({priority: 3, objective: 'p3-second'}))
  const got = []
  for (let i = 0; i < 3; i++) got.push(c.h.work_claim(A, claimArgs({session: 's' + i})).item.objective)
  assert.deepEqual(got, ['p1', 'p3-first', 'p3-second'])
  assert.equal(c.h.work_claim(A, claimArgs({session: 's9'})).item, null)
})

test('dependencies: item is claimable only after all deps are done', () => {
  const c = setup()
  const d1 = c.h.work_enqueue(A, item({priority: 5, objective: 'dep'})).item
  const child = c.h.work_enqueue(A, item({priority: 0, objective: 'child', depends_on: [d1.id]})).item
  const first = c.h.work_claim(A, claimArgs()).item
  assert.equal(first.id, d1.id)                                        // child has priority 0 but is not ready
  assert.equal(c.h.work_claim(A, claimArgs({session: 's2'})).item, null)
  c.h.work_complete(A, {id: d1.id, session: 's1'})
  assert.equal(c.h.work_claim(A, claimArgs({session: 's2'})).item.id, child.id)
  assert.equal(code(() => c.h.work_update(A, {id: child.id, depends_on: [child.id]})), 'E_INVALID')
})

test('capability and classification gating use declared values only', () => {
  const c = setup()
  c.h.work_enqueue(A, item({required_capability: 'model:strong', objective: 'strong', priority: 0}))
  c.h.work_enqueue(A, item({required_capability: 'deterministic', objective: 'det', priority: 1}))
  c.h.work_enqueue(A, item({classification: 'L3', objective: 'secret', priority: 2}))
  c.h.work_enqueue(A, item({objective: 'any', priority: 4}))
  assert.equal(c.h.work_claim(A, claimArgs({capabilities: ['model:any'], max_classification: 'L2'})).item.objective, 'any')      // not strong/det/L3
  assert.equal(c.h.work_claim(A, claimArgs({session: 's2', capabilities: ['deterministic'], max_classification: 'L2'})).item.objective, 'det')
  assert.equal(c.h.work_claim(A, claimArgs({session: 's3', capabilities: ['model:any'], max_classification: 'L2'})).item, null)
  assert.equal(c.h.work_claim(A, claimArgs({session: 's4', capabilities: ['model:strong'], max_classification: 'L2'})).item.objective, 'strong')
  assert.equal(c.h.work_claim(A, claimArgs({session: 's5', capabilities: ['model:strong'], max_classification: 'L3'})).item.objective, 'secret')
  // clearance and capabilities are mandatory, never defaulted
  assert.equal(code(() => c.h.work_claim(A, {session: 's6', capabilities: ['model:any']})), 'E_INVALID')
  assert.equal(code(() => c.h.work_claim(A, {session: 's6', max_classification: 'L4'})), 'E_INVALID')
  assert.equal(code(() => c.h.work_claim(A, claimArgs({capabilities: ['root']}))), 'E_INVALID')
})

test('claims expire and the item returns to the queue', () => {
  const c = setup()
  const it = c.h.work_enqueue(A, item()).item
  c.h.work_claim(A, claimArgs({ttl_s: 60}))
  c.clock.t += 59
  assert.equal(c.h.work_claim(A, claimArgs({session: 's2'})).item, null)
  c.clock.t += 1
  const r = c.h.work_claim(A, claimArgs({session: 's2'}))
  assert.deepEqual(r.expired, [it.id]); assert.equal(r.item.claimed_by, 's2'); assert.equal(r.item.attempts, 2)
  // the old claimant can no longer complete it
  assert.equal(code(() => c.h.work_complete(A, {id: it.id, session: 's1'})), 'E_FORBIDDEN')
})

test('release returns item with progress; only the claimant may release/complete/block', () => {
  const c = setup()
  const it = c.h.work_enqueue(A, item({remaining_steps: ['a', 'b']})).item
  c.h.work_claim(A, claimArgs())
  assert.equal(code(() => c.h.work_release(A, {id: it.id, session: 'other'})), 'E_FORBIDDEN')
  assert.equal(code(() => c.h.work_complete(A, {id: it.id, session: 'other'})), 'E_FORBIDDEN')
  assert.equal(code(() => c.h.work_block(A, {id: it.id, session: 'other', question: 'q?'})), 'E_FORBIDDEN')
  // update of a claimed item also requires the claimant: omitting session must not bypass the check
  assert.equal(code(() => c.h.work_update(A, {id: it.id, objective: 'hijacked'})), 'E_INVALID')
  assert.equal(code(() => c.h.work_update(A, {id: it.id, session: 'other', objective: 'hijacked'})), 'E_FORBIDDEN')
  const r = c.h.work_release(A, {id: it.id, session: 's1', completed_steps: ['a'], remaining_steps: ['b'], evidence: ['a done']})
  assert.equal(r.item.state, 'queued'); assert.deepEqual(r.item.completed_steps, ['a']); assert.equal(r.item.claimed_by, null)
  assert.equal(c.h.work_release(A, {id: it.id, session: 's1'}).state, 'queued')   // idempotent
  c.h.work_claim(A, claimArgs({session: 's2'}))
  assert.equal(c.h.work_complete(A, {id: it.id, session: 's2', evidence: ['verified']}).item.state, 'done')
  assert.equal(code(() => c.h.work_update(A, {id: it.id, priority: 0})), 'E_CONFLICT')
})

test('cross-project isolation', () => {
  const c = setup()
  const a = c.h.work_enqueue(A, item()).item
  assert.equal(c.h.work_claim(B, claimArgs()).item, null)                     // beta cannot claim alpha's work
  assert.equal(c.h.work_list(B, {}).items.length, 0)
  for (const fn of [() => c.h.work_update(B, {id: a.id, priority: 0}), () => c.h.work_release(B, {id: a.id, session: 's1'}),
    () => c.h.work_complete(B, {id: a.id, session: 's1'}), () => c.h.work_block(B, {id: a.id, question: 'q'})])
    assert.equal(code(fn), 'E_NOT_FOUND')
  const b = c.h.work_enqueue(B, item({objective: 'beta work'})).item
  assert.equal(code(() => c.h.work_enqueue(B, item({depends_on: [a.id]}))), 'E_INVALID')   // cannot depend on another project's item
  assert.equal(c.h.work_claim(A, claimArgs()).item.id, a.id)
  assert.equal(c.h.work_claim(B, claimArgs({session: 'b1'})).item.id, b.id)
  assert.deepEqual(c.h.work_blockers(B).blockers, [])
  // project comes from the authenticated context, not arguments
  assert.equal(c.h.work_enqueue(A, item({objective: 'mine'})).item.project, 'alpha')
})

test('blockers list holds questions for morning review and unblock requeues', () => {
  const c = setup()
  const i1 = c.h.work_enqueue(A, item({priority: 2})).item
  const i2 = c.h.work_enqueue(A, item({priority: 1, objective: 'second'})).item
  c.h.work_claim(A, claimArgs())                                                       // claims i2 (priority 1)
  c.h.work_block(A, {id: i2.id, session: 's1', question: 'Which API version should this target?'})
  c.h.work_block(A, {id: i1.id, question: 'Need approval to touch config'})            // unclaimed items can be blocked too
  const b = c.h.work_blockers(A).blockers
  assert.deepEqual(b.map(x => x.id), [i2.id, i1.id])
  assert.equal(b[0].question, 'Which API version should this target?'); assert.equal(c.h.work_list(A, {state: 'blocked'}).items.length, 2)
  assert.equal(c.h.work_claim(A, claimArgs({session: 's2'})).item, null)               // blocked items are not claimable
  assert.equal(code(() => c.h.work_block(A, {id: i1.id, question: 'q'.repeat(501)})), 'E_INVALID')
  const u = c.h.work_update(A, {id: i2.id, unblock: true, objective: 'second (answered)'})
  assert.equal(u.item.state, 'queued'); assert.equal(u.item.question, null)
  assert.equal(c.h.work_blockers(A).blockers.length, 1)
})

test('resumable: lists ready items; deterministic stays claimable when the model pool is exhausted', () => {
  const c = setup()
  const m = c.h.work_enqueue(A, item({objective: 'model', priority: 1})).item
  const d = c.h.work_enqueue(A, item({objective: 'det', required_capability: 'deterministic', priority: 4})).item
  const dep = c.h.work_enqueue(A, item({objective: 'waits', required_capability: 'deterministic', depends_on: [m.id], priority: 0})).item
  const bm = c.h.work_enqueue(B, item({objective: 'beta model'})).item
  assert.deepEqual(W.resumable(c.db, {pool_available: true}).map(x => x.id), [m.id, bm.id, d.id])   // dep not ready; all projects
  assert.deepEqual(W.resumable(c.db, {pool_available: false}).map(x => x.id), [d.id])
  assert.deepEqual(W.resumable(c.db, {pool_available: true, project: 'beta'}).map(x => x.id), [bm.id])
  // exhausted pool: claim skips model work even if the caller declares model capability, but still hands out deterministic work
  const r = c.h.work_claim(A, claimArgs({capabilities: ['model:strong', 'deterministic'], pool_available: false}))
  assert.equal(r.item.id, d.id)
  assert.equal(c.h.work_claim(A, claimArgs({session: 's2', pool_available: false})).item, null)
  // an in-flight claim that expired during exhaustion becomes resumable again
  c.h.work_claim(A, claimArgs({session: 's3', ttl_s: 30}))                            // takes `m`
  c.clock.t += 31
  assert.deepEqual(W.resumable(c.db, {pool_available: true, project: 'alpha', now: c.clock.t}).map(x => x.id), [m.id])
  assert.equal(code(() => W.resumable(c.db, {})), 'E_INVALID')                         // recovery must be stated, never assumed
  c.h.work_claim(A, claimArgs({session: 's4'})); c.h.work_complete(A, {id: m.id, session: 's4'})
  assert.deepEqual(W.resumable(c.db, {pool_available: false, project: 'alpha'}).map(x => x.id), [dep.id])   // dep now done -> ready
})

test('OPS_FRAGMENT is project-auth and matches handlers', () => {
  const h = W.createHandlers({db: setup().db, now: () => 1})
  assert.deepEqual(Object.keys(W.OPS_FRAGMENT).sort(), Object.keys(h).sort())
  for (const op of Object.values(W.OPS_FRAGMENT)) assert.equal(op.auth, 'project')
})
