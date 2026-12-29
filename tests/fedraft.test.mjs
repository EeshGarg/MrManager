// Consensus and ledger under a simulated network: real Raft + SQLite stores, messages that can be cut, delayed, lost or duplicated.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Raft, RaftStore} from '../lib/fedraft.mjs'
import {apply, newState} from '../lib/fedledger.mjs'

const T = {heartbeat: 40, electionMin: 250, electionSpread: 200, standbyDelay: 0, proposeTimeout: 1500, compactAt: 1000}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms = 20000) { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) assert.fail('timed out: ' + what); await sleep(10) } }

function cluster(ids, {timing = {}, voters = ids, lossy = 0, seed = 1} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fed-')), nodes = {}, cut = new Set()
  let s = seed; const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648
  const net = {loss: lossy}
  const link = (a, b) => !cut.has(a + b) && !cut.has(b + a)
  const boot = id => {
    const store = new RaftStore(join(dir, id + '.sqlite'))
    nodes[id] = new Raft({id, voters, store, timing: {...T, ...timing}, send: async (to, m) => {
      const wire = JSON.parse(JSON.stringify(m))
      await sleep(rnd() * 5)
      if (!link(id, to) || !nodes[to] || rnd() < net.loss) throw Error('down')
      const r = JSON.parse(JSON.stringify(nodes[to].receive(id, wire)))
      if (rnd() < net.loss) { if (rnd() < 0.5) try { nodes[to]?.receive(id, wire) } catch {} throw Error('reply lost') }   // delivered (maybe twice) but unanswered
      return r
    }})
    nodes[id].start(); return nodes[id]
  }
  const kill = id => { const n = nodes[id]; delete nodes[id]; n.stop(); n.store.close() }
  ids.forEach(boot)
  return {nodes, boot, kill, net, dir, isolate: id => ids.forEach(o => o !== id && cut.add(id + o)), heal: () => cut.clear(),
    leader: (among = Object.keys(nodes)) => among.map(i => nodes[i]).find(n => n?.role === 'leader'),
    async propose(cmd, among, ms = 20000) { const t = Date.now(); for (;;) { const l = this.leader(among); if (l) try { return await l.propose(cmd) } catch {} if (Date.now() - t > ms) assert.fail('proposal not accepted'); await sleep(20) } },
    end() { for (const id of Object.keys(nodes)) kill(id); rmSync(dir, {recursive: true, force: true}) }}
}
const task = (id, o = {}) => ({op: 'submit', id: 's-' + id, node: 'a', task: {id, kind: 'k', cls: 'L1', params: {}, ...o}})
const offer = {kinds: ['k'], max_class: 'L1', mem_mib: 4096, cpus: 4}
const claim = (node, id, ttl = 60000) => ({op: 'claim', id, node, offer, ttl})

test('three voters elect one scheduler; killing it fails over and nothing is lost or run twice', async () => {
  const c = cluster(['a', 'b', 'c'])
  try {
    await until(() => c.leader(), 'first leader')
    for (let i = 0; i < 6; i++) await c.propose(task('t' + i))
    const first = await c.propose(claim('a', 'c1')), old = c.leader().id
    assert.equal(first.task.id, 't0')
    c.kill(old)
    await until(() => c.leader(), 'failover')
    assert.notEqual(c.leader().id, old)
    const again = await c.propose(claim('a', 'c1'))
    assert.deepEqual(again, first, 'a retried claim after failover returns the same task, not a second one')
    const got = [first.task.id]
    for (let i = 0; i < 5; i++) got.push((await c.propose(claim(i % 2 ? 'b' : 'c', 'd' + i))).task.id)
    assert.equal(new Set(got).size, 6); assert.equal((await c.propose(claim('b', 'none'))).task, null)
    const back = c.boot(old)
    await until(() => back.applied === c.leader().applied && back.role === 'follower', 'restarted node catches up')
    assert.deepEqual(back.state, c.leader().state)
  } finally { c.end() }
})

test('split brain: an isolated scheduler steps down, commits nothing, and its unfinished entries are discarded on rejoin', async () => {
  const c = cluster(['a', 'b', 'c'])
  try {
    const old = await until(() => c.leader(), 'leader'), rest = ['a', 'b', 'c'].filter(x => x !== old.id)
    await c.propose(task('t0'))
    c.isolate(old.id)
    const ghost = old.propose(claim(old.id, 'ghost')).then(() => 'committed', e => e.code)
    const now = await until(() => c.leader(rest), 'majority side elects')
    const r = await c.propose(claim(now.id, 'real'), rest)
    assert.equal(r.task.id, 't0')
    assert.match(await ghost, /^E_(LEADER_LOST|TIMEOUT)$/)
    await until(() => old.role !== 'leader', 'isolated leader steps down')
    const before = now.term
    await sleep(900)
    assert.equal(old.term <= before, true, 'pre-vote: isolation does not inflate the term')
    c.heal()
    await until(() => old.applied >= now.applied && old.leader === now.id, 'rejoin')
    assert.equal(old.state.tasks.t0.node, now.id); assert.deepEqual(old.state.tasks, now.state.tasks)
  } finally { c.end() }
})

test('two voters: losing either one stops scheduling (never two schedulers); it resumes on reconnection', async () => {
  const c = cluster(['a', 'b'])
  try {
    await until(() => c.leader(), 'leader'); await c.propose(task('t0'))
    c.isolate('a')
    await until(() => !c.leader(), 'no scheduler without a majority')
    for (let i = 0; i < 40; i++) { assert.equal(c.leader(), undefined); await sleep(25) }
    c.heal()
    assert.equal((await c.propose(claim('b', 'x'))).task.id, 't0')
  } finally { c.end() }
})

test('lossy network with restarts: at most one leader per term, no task has two live claims, all replicas converge', async () => {
  const c = cluster(['a', 'b', 'c'], {lossy: 0.15, seed: Number(process.env.MR_PROP_SEED ?? 7), timing: {compactAt: 25}})
  const terms = new Map(), claims = new Map()
  const watch = setInterval(() => { for (const n of Object.values(c.nodes)) if (n.role === 'leader') { const p = terms.get(n.term); if (p && p !== n.id) terms.set('conflict', [n.term, p, n.id]); terms.set(n.term, n.id) } }, 2)
  try {
    const N = 40
    await Promise.all(['a', 'b', 'c'].map(async who => {
      for (let i = 0; i < N; i++) if (i % 3 === 'abc'.indexOf(who)) await c.propose({...task('t' + i), node: who}, undefined, 40000)
      for (let i = 0; i < N / 2; i++) { const r = await c.propose(claim(who, `${who}-${i}`), undefined, 40000); if (r.task) { assert.equal(claims.has(r.task.id), false, 'claimed twice: ' + r.task.id); claims.set(r.task.id, who) } }
      if (who === 'b') { c.kill('b'); await sleep(200); c.boot('b') }
    }))
    c.net.loss = 0
    assert.equal(terms.get('conflict'), undefined); assert.equal(claims.size, N)
    await c.propose({op: 'expire'})
    await until(() => new Set(Object.values(c.nodes).map(n => JSON.stringify(n.state))).size === 1 && Object.values(c.nodes).every(n => n.applied === n.last), 'converged')
    assert.ok(Object.values(c.nodes).some(n => n.base > 0), 'compaction ran')
  } finally { clearInterval(watch); c.end() }
})

test('a node that was away past log compaction is restored from a snapshot', async () => {
  const c = cluster(['a', 'b', 'c'], {timing: {compactAt: 10}})
  try {
    const away = (await until(() => c.leader(), 'leader')).id === 'c' ? 'b' : 'c'
    c.kill(away)
    for (let i = 0; i < 35; i++) await c.propose(task('t' + i))
    const n = c.boot(away)
    await until(() => Object.keys(n.state.tasks).length === 35, 'snapshot installed')
    assert.ok(n.base >= 10)
  } finally { c.end() }
})

test('membership grows one voter at a time: a third machine joins as learner, is promoted, and then failover works', async () => {
  const c = cluster(['a', 'b', 'z'], {voters: ['a', 'b']})
  try {
    await until(() => c.leader(), 'leader'); await c.propose(task('t0'))
    assert.notEqual(c.leader().id, 'z')
    assert.equal(Object.keys(c.nodes.z.state.tasks).length, 0)
    await assert.rejects(c.leader().propose({op: 'members', members: {voters: ['b', 'y', 'z'], learners: []}}), {code: 'E_INVALID'})
    await c.propose({op: 'members', members: {voters: ['a', 'b'], learners: ['z']}})
    await until(() => c.nodes.z.state.tasks.t0, 'learner receives the ledger')
    await c.propose({op: 'members', members: {voters: ['a', 'b', 'z'], learners: []}})
    await until(() => c.nodes.z.isVoter(), 'promoted')
    c.kill(c.leader().id)
    await until(() => c.leader(), 'failover with three voters')
    assert.equal((await c.propose(claim('b', 'q'))).task.id, 't0')
  } finally { c.end() }
})

test('a learner that no longer hears a scheduler names none, and follows the next one', async () => {
  const c = cluster(['a', 'b', 'z'], {voters: ['a', 'b']})
  try {
    await until(() => c.leader(), 'scheduler'); const z = c.nodes.z
    await c.propose({op: 'members', members: {voters: ['a', 'b'], learners: ['z']}}); await until(() => z.leader && z.leader === c.leader()?.id, 'learner follows')
    c.isolate('z'); await until(() => z.leader === null, 'names no scheduler any more', 5000); assert.equal(z.role, 'follower')
    c.heal(); await until(() => c.leader() && z.leader === c.leader().id, 'found again'); assert.equal(z.isVoter(), false)
  } finally { c.end() }
})

test('only voters may elect or replicate; an approved peer still reaches a node whose member list is old', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedvote-')), store = new RaftStore(join(dir, 'a.sqlite'))
  const n = new Raft({id: 'a', voters: ['a', 'b'], store, timing: T, send: async () => { throw Error('down') }, mayVote: p => p === 'new'})
  try {
    n.start(); const bad = {term: 99, idx: 9, snapTerm: 9, state: newState(['evil']), prevIdx: 0, prevTerm: 0, entries: [], commit: 0, lastIdx: 9, lastTerm: 9}
    for (const type of ['prevote', 'vote', 'append', 'snapshot']) assert.throws(() => n.receive('evil', {...bad, type}), {code: 'E_FORBIDDEN'})
    assert.ok(n.term < 99); assert.deepEqual(n.state.members.voters, ['a', 'b'])
    const m = {type: 'append', term: n.term + 5, prevIdx: 0, prevTerm: 0, commit: 0, entries: []}
    assert.equal(n.receive('b', m).ok, true); assert.equal(n.receive('new', {...m, term: m.term + 1}).ok, true)
    n.receive('new', {...m, term: m.term + 1, entries: [{idx: 1, term: m.term + 1, cmd: {op: 'members', members: {voters: ['a', 'b', 'z'], learners: []}, t: 1}}]})
    assert.equal(n.receive('z', {...m, term: m.term + 2, prevIdx: 1, prevTerm: m.term + 1}).ok, true, 'a voter from the log is accepted at once')
  } finally { n.stop(); store.close(); rmSync(dir, {recursive: true, force: true}) }
})

test('ledger rules: classification, fencing, expiry, retries, dedupe key, late results, new leader', () => {
  const st = newState(['a', 'b']); let i = 0, t = 1000
  const go = (c, dt = 0) => apply(st, {node: 'a', ...c, t: t += dt}, ++i)
  for (const cls of ['L3', 'L4', undefined]) assert.equal(go({op: 'submit', task: {id: 'x', kind: 'k', cls}}).code, 'E_CLASSIFIED')
  assert.equal(go({op: 'record', record: {type: 'knowledge_ref', key: 'n', cls: 'L4', body: {}}}).code, 'E_CLASSIFIED')
  go({op: 'submit', task: {id: 'x', kind: 'k', cls: 'L1', key: 'same', max_attempts: 2}})
  assert.equal(go({op: 'submit', task: {id: 'y', kind: 'k', cls: 'L1', key: 'same'}}).id, 'x', 'the same work is not queued twice')
  assert.equal(go({op: 'claim', offer: {...offer, max_class: 'L0'}, ttl: 5000}).task, null)
  assert.equal(go({op: 'claim', offer: {...offer, mem_mib: 100}, ttl: 5000}).task, null)
  const a = go({op: 'claim', offer, ttl: 5000}).task
  assert.equal(go({op: 'claim', node: 'b', offer, ttl: 5000}).task, null)
  assert.equal(go({op: 'finish', node: 'b', task: 'x', fence: a.fence, success: true}).code, 'E_FENCED')
  go({op: 'expire'}, 4000); assert.equal(st.tasks.x.state, 'claimed')
  go({op: 'lead', node: 'b'}); go({op: 'expire'}, 4000); assert.equal(st.tasks.x.state, 'claimed', 'a new leader gives live leases a full term')
  go({op: 'expire'}, 1000); assert.equal(st.tasks.x.state, 'queued')
  const b = go({op: 'claim', node: 'b', offer, ttl: 5000}).task
  assert.equal(go({op: 'finish', task: 'x', fence: a.fence, success: true}).code, 'E_FENCED', 'the old holder cannot finish it any more')
  assert.equal(go({op: 'renew', task: 'x', fence: a.fence}).code, 'E_FENCED')
  assert.equal(go({op: 'finish', node: 'b', task: 'x', fence: b.fence, success: false}).state, 'failed', 'attempts are bounded')
  go({op: 'submit', task: {id: 'z', kind: 'k', cls: 'L1'}})
  const z = go({op: 'claim', offer, ttl: 5000}).task; go({op: 'expire'}, 6000)
  assert.equal(go({op: 'finish', task: 'z', fence: z.fence, success: true}).state, 'done', 'a late result counts while nobody else took the task')
  assert.equal(go({op: 'record', record: {type: 'directive', key: 'd', cls: 'L1', body: 1, rev: 0}}).rev, 1)
  assert.equal(go({op: 'record', record: {type: 'directive', key: 'd', cls: 'L1', body: 2, rev: 0}}).code, 'E_CONFLICT')
  assert.equal(go({op: 'constructor'}).code, 'E_UNSUPPORTED')
})
