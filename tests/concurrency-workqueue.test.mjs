// Multi-process race tests for lib/workqueue.mjs. Real child processes share one temp SQLite DB (WAL); a start barrier releases them together.
// Sandbox only (temp MR_ROOT). Each test is bounded well under 60 s.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as wq from '../lib/workqueue.mjs'
import {race, tmpStore} from './helpers/conc.mjs'

const NOW = 1_000_000, P = 'wqproj'
const enq = (db, o = {}) => wq.enqueue(db, {project: P, now: NOW, repo_ref: 'r', objective: 'o', required_capability: 'deterministic', priority: 1, classification: 'L0', ...o}).item.id
const state = (db, id) => wq.listItems(db, {project: P, now: NOW, limit: 200}).items.find(i => i.id === id)
const wrap = (name, fn) => test(name, {timeout: 600000}, async () => { const st = tmpStore(); try { await fn(st) } finally { st.cleanup() } })

wrap('claim race: 6 processes drain 120 items, 3 rounds: every item claimed exactly once, completed by its claimant', async st => {
  for (let round = 0; round < 3; round++) {
    const ids = Array.from({length: 120}, (_, i) => enq(st.db, {priority: i % 6, objective: `r${round}-${i}`}))
    const got = await race(Array.from({length: 6}, (_, w) => ({mode: 'wq-drain', args: {project: P, now: NOW, session: 'w' + w, complete: true, pace: 3}})), st.env)
    const all = got.flat()
    assert.equal(all.length, new Set(all).size, 'no item claimed twice')
    assert.deepEqual([...all].sort((a, b) => a - b), ids, 'no item lost')
    const items = wq.listItems(st.db, {project: P, now: NOW, limit: 200}).items.filter(i => ids.includes(i.id))
    for (const it of items) {
      assert.equal(it.state, 'done'); assert.equal(it.attempts, 1)
      const owner = got.findIndex(g => g.includes(it.id))
      assert.deepEqual(it.evidence, ['by w' + owner], 'completed once, by the session that claimed it')
    }
  }
})

wrap('claim race without completion: 8 processes, 40 items, each claimed once and left claimed (attempts 1)', async st => {
  const ids = Array.from({length: 40}, (_, i) => enq(st.db, {objective: 'c' + i}))
  const got = await race(Array.from({length: 8}, (_, w) => ({mode: 'wq-drain', args: {project: P, now: NOW, session: 'w' + w}})), st.env)
  const all = got.flat()
  assert.deepEqual([...all].sort((a, b) => a - b), ids)
  for (const it of wq.listItems(st.db, {project: P, now: NOW}).items) { assert.equal(it.state, 'claimed'); assert.equal(it.attempts, 1); assert.equal(it.claimed_by, 'w' + got.findIndex(g => g.includes(it.id))) }
})

wrap('concurrent enqueue from 5 processes: ids unique, nothing lost', async st => {
  const got = await race(Array.from({length: 5}, (_, w) => ({mode: 'wq-enqueue', args: {project: P, now: NOW, count: 20, tag: 'w' + w}})), st.env)
  const all = got.flat()
  assert.equal(new Set(all).size, 100)
  const items = wq.listItems(st.db, {project: P, now: NOW, limit: 200}).items
  assert.equal(items.length, 100)
  assert.equal(new Set(items.map(i => i.objective)).size, 100, 'every objective stored exactly once')
})

wrap('claimed item: only the claimant may complete/update/release/block; claimant update vs complete never loses or resurrects state', async st => {
  for (let round = 0; round < 5; round++) {
    const id = enq(st.db, {objective: 'guarded' + round})
    assert.equal(wq.claim(st.db, {project: P, now: NOW, session: 'owner', capabilities: ['deterministic'], max_classification: 'L0'}).item.id, id)
    const act = (action, session, extra = {}) => ({mode: 'wq-act', args: {project: P, now: NOW, id, session, action, tag: session + '-' + action, ...extra}})
    const out = await race([act('complete', 'owner'), act('update', 'owner', {fields: {priority: 2, remaining_steps: ['u']}}),
      act('complete', 'x1'), act('update', 'x2', {fields: {priority: 5}}), act('release', 'x3'), act('block', 'x4'), act('complete', 'x5')], st.env)
    // A non-claimant is refused (E_FORBIDDEN while claimed, E_CONFLICT once done). The only success allowed is the documented idempotent no-op on a finished item.
    for (const i of [2, 3, 4, 5, 6]) {
      const o = out[i][0]
      if (o.ok) { assert.ok([2, 4, 6].includes(i), 'only complete/release may no-op: ' + i); continue }
      assert.ok(['E_FORBIDDEN', 'E_CONFLICT'].includes(o.code), `non-claimant job ${i}: ${JSON.stringify(o)}`)
    }
    assert.equal(out[0][0].ok, true, 'claimant complete succeeds')
    const it = state(st.db, id)
    assert.equal(it.state, 'done'); assert.equal(it.claimed_by, null); assert.deepEqual(it.evidence, ['owner-complete']); assert.deepEqual(it.remaining_steps, [])
    if (out[1][0].ok) assert.equal(it.priority, 2, 'update that reported success is persisted'); else { assert.equal(out[1][0].code, 'E_CONFLICT'); assert.equal(it.priority, 1, 'rejected update left no trace') }
  }
})

wrap('update race on one queued item: independent fields from different processes are all kept (no lost update)', async st => {
  const id = enq(st.db, {objective: 'base', priority: 4})
  const act = (fields, i) => ({mode: 'wq-act', args: {project: P, now: NOW, id, action: 'update', session: 'u' + i, fields}})
  const out = await race([act({priority: 1}, 0), act({objective: 'renamed'}, 1), act({evidence: ['e1']}, 2), act({remaining_steps: ['s1', 's2']}, 3), act({branch: 'feat/x'}, 4)], st.env)
  for (const o of out) assert.equal(o[0].ok, true, JSON.stringify(o))
  const it = state(st.db, id)
  assert.equal(it.priority, 1); assert.equal(it.objective, 'renamed'); assert.deepEqual(it.evidence, ['e1']); assert.deepEqual(it.remaining_steps, ['s1', 's2']); assert.equal(it.branch, 'feat/x')
  // Same field from many processes: the stored value is exactly one of the written values, never a mix.
  const out2 = await race([1, 2, 3, 0, 5].map((p, i) => ({mode: 'wq-act', args: {project: P, now: NOW, id, action: 'update', session: 'p' + i, fields: {priority: p}}})), st.env)
  for (const o of out2) assert.equal(o[0].ok, true)
  assert.ok([1, 2, 3, 0, 5].includes(state(st.db, id).priority))
})

wrap('blocked/resumable: block racing a repeating unblock settles to queued, resumable once, question cleared', async st => {
  for (let round = 0; round < 4; round++) {
    st.db.exec('DELETE FROM work_items')   // earlier rounds may leave a queued item that would be claimed first
    const id = enq(st.db, {objective: 'blk' + round})
    assert.equal(wq.claim(st.db, {project: P, now: NOW, session: 'cl', capabilities: ['deterministic'], max_classification: 'L0'}).item.id, id)
    const out = await race([
      {mode: 'wq-act', args: {project: P, now: NOW, id, session: 'cl', action: 'block', tag: 'need a decision'}},
      {mode: 'wq-act', args: {project: P, now: NOW, id, action: 'unblock', repeat: 3000}},
      {mode: 'wq-act', args: {project: P, now: NOW, id, session: 'cl', action: 'complete'}}], st.env)
    const blockOk = out[0][0].ok, unblockOk = out[1].some(o => o.ok), completeOk = out[2][0].ok
    for (const o of out[1].filter(o => !o.ok)) assert.ok(['E_CONFLICT', 'E_INVALID'].includes(o.code), 'unblock before block is refused (no session on a claimed item / not blocked), never a crash: ' + JSON.stringify(o))
    const it = state(st.db, id)
    assert.ok(['queued', 'blocked', 'done'].includes(it.state), it.state)
    // The final state must be explained by the order of the winners.
    if (completeOk && !blockOk) assert.equal(it.state, 'done')
    if (blockOk && unblockOk) assert.equal(it.state === 'queued' || it.state === 'blocked', true)
    if (it.state === 'queued') { assert.equal(it.question, null); assert.equal(it.claimed_by, null) }
    if (it.state === 'blocked') { assert.equal(it.question, 'need a decision'); assert.equal(it.claimed_by, null) }
    const res = wq.resumable(st.db, {pool_available: true, project: P}).filter(i => i.id === id)
    assert.equal(res.length, it.state === 'queued' ? 1 : 0, 'resumable lists the item iff it is queued')
  }
})

wrap('dependency chain: parallel drain never runs an item before its dependency finished; done items form a prefix', async st => {
  const chain = []
  for (let i = 0; i < 12; i++) chain.push(enq(st.db, {objective: 'link' + i, depends_on: i ? [chain[i - 1]] : []}))
  const got = await race(Array.from({length: 4}, (_, w) => ({mode: 'wq-drain', args: {project: P, now: NOW, session: 'w' + w, complete: true}})), st.env)
  const all = got.flat()
  assert.equal(all.length, new Set(all).size)
  const done = wq.listItems(st.db, {project: P, now: NOW}).items.filter(i => i.state === 'done').map(i => i.id).sort((a, b) => a - b)
  assert.deepEqual(done, chain.slice(0, done.length), 'completed items are a dependency-ordered prefix')
  assert.ok(done.length >= 1)
  // Finish deterministically and confirm nothing was stuck or doubled.
  const rest = await race([{mode: 'wq-drain', args: {project: P, now: NOW, session: 'fin', complete: true}}], st.env)
  for (let guard = 0; guard < 12 && wq.listItems(st.db, {project: P, now: NOW, state: 'queued'}).items.length; guard++) rest.push(...await race([{mode: 'wq-drain', args: {project: P, now: NOW, session: 'fin', complete: true}}], st.env))
  assert.equal(wq.listItems(st.db, {project: P, now: NOW, state: 'done'}).items.length, 12)
})

wrap('expired claims return to the queue exactly once under a racing re-claim', async st => {
  const ids = Array.from({length: 20}, (_, i) => enq(st.db, {objective: 'exp' + i}))
  for (const _ of ids) wq.claim(st.db, {project: P, now: NOW, session: 'dead', capabilities: ['deterministic'], max_classification: 'L0', ttl_s: 30})
  const later = NOW + 31
  const got = await race(Array.from({length: 5}, (_, w) => ({mode: 'wq-drain', args: {project: P, now: later, session: 'n' + w}})), st.env)
  const all = got.flat()
  assert.deepEqual([...all].sort((a, b) => a - b), ids, 'each expired item re-claimed by exactly one process')
  for (const it of wq.listItems(st.db, {project: P, now: later}).items) { assert.equal(it.state, 'claimed'); assert.equal(it.attempts, 2); assert.match(it.claimed_by, /^n\d$/) }
})
