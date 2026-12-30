// Consensus and ledger under a simulated network: real Raft + SQLite stores, messages that can be cut, delayed, lost or duplicated.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Worker} from 'node:worker_threads'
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
      await net.hold?.(id, to, wire)
      if (!link(id, to) || !nodes[to] || rnd() < net.loss) throw Error('down')
      const r = JSON.parse(JSON.stringify(nodes[to].receive(id, wire)))
      if (rnd() < net.loss) { if (rnd() < 0.5) try { nodes[to]?.receive(id, wire) } catch {} throw Error('reply lost') }   // delivered (maybe twice) but unanswered
      await net.late?.(id, to, wire)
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

test('a commit that takes over 500 ms is logged with its operation, at most one line per interval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedslowc-')), file = join(dir, 's.sqlite'), lines = []
  const store = new RaftStore(file, {log: (event, d) => lines.push({event, ...d})})
  // another connection holds the write lock for 800 ms, so the commit here waits for it as it would for a slow disk
  const held = async () => {
    const w = new Worker(`const {workerData, parentPort} = require('node:worker_threads'), {DatabaseSync} = require('node:sqlite')
      const db = new DatabaseSync(workerData); db.exec('BEGIN IMMEDIATE'); parentPort.postMessage('locked'); setTimeout(() => { db.exec('COMMIT'); db.close() }, 800)`, {eval: true, workerData: file})
    const gone = new Promise(r => w.once('exit', r))
    await new Promise(r => w.once('message', r))
    return {gone}
  }
  try {
    store.append([{idx: 1, term: 1, cmd: {}}]); assert.deepEqual(lines, [], 'a quick commit is not logged'); assert.equal(store.last.step, 'append')
    let {gone} = await held(); store.append([{idx: 2, term: 1, cmd: {}}]); await gone
    assert.equal(lines.length, 1); assert.equal(lines[0].event, 'slow_commit'); assert.equal(lines[0].op, 'append'); assert.ok(lines[0].ms > 500, lines[0].ms + ' ms')
    ;({gone} = await held()); store.append([{idx: 3, term: 1, cmd: {}}]); await gone
    assert.equal(lines.length, 1, 'the second one within the interval is only counted')
    store.slowEveryMs = 0
    ;({gone} = await held()); store.append([{idx: 4, term: 1, cmd: {}}]); await gone
    assert.equal(lines.length, 2); assert.equal(lines[1].suppressed, 1)
    store.slowMs = -1
    store.set('hard', {term: 1}); store.snapshot({idx: 1, term: 1, state: {}}); store.outboxAdd('i', null, {}); store.outboxDrop(1)
    assert.deepEqual(lines.slice(2).map(l => l.op), ['persist', 'snapshot', 'outbox_add', 'outbox_drop'], 'every write is timed, a nested one once')
  } finally { store.close(); rmSync(dir, {recursive: true, force: true, maxRetries: 5}) }
})

test('a scheduler that gets no answers at all steps down within the election time of its cut, not later', async () => {
  const electionMin = 1500, c = cluster(['a', 'b', 'c'], {timing: {heartbeat: 200, electionMin, electionSpread: 400}})
  try {
    await until(() => c.leader(), 'first leader'); await c.propose(task('t0'))
    const old = c.leader(); await sleep(1000)
    c.net.hold = (from, to) => from === old.id || to === old.id ? new Promise(() => {}) : undefined   // nothing arrives and nothing fails
    const t0 = performance.now()
    await until(() => old.role !== 'leader', 'stepped down')
    const took = performance.now() - t0
    assert.ok(took <= electionMin + 250, 'stepped down after ' + Math.round(took) + ' ms')
    await assert.rejects(old.propose(task('late')), {code: 'E_NOT_LEADER'})
  } finally { c.end() }
})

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

test('a voter never grants two votes in one term, including to the node it believes is leader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedonce-')), store = new RaftStore(join(dir, 'a.sqlite'))
  const n = new Raft({id: 'a', voters: ['a', 'b', 'c'], store, timing: T, send: async () => { throw Error('down') }})
  try {
    n.start()
    const ask = (from, term, type = 'vote') => n.receive(from, {type, term, lastIdx: 0, lastTerm: 0}).granted
    const lead = (from, term) => assert.equal(n.receive(from, {type: 'append', term, prevIdx: 0, prevTerm: 0, commit: 0, entries: []}).ok, true)
    assert.equal(ask('c', 5), true)
    assert.equal(ask('b', 5), false, 'the vote of term 5 is taken')
    lead('b', 5)
    assert.equal(ask('b', 5), false, 'not to the leader either')
    assert.equal(ask('c', 6), false, 'another node while the leader is heard')
    assert.equal(ask('b', 6, 'prevote'), true, 'the leader itself has given up its role')
    assert.equal(ask('b', 6), true)
    assert.equal(ask('c', 6), false)
    lead('c', 7)   // a term in which this voter has not voted yet
    assert.equal(ask('c', 7), true)
    n.heard = -Infinity
    assert.equal(ask('b', 7), false, 'still one vote after the leader fell silent')
    assert.deepEqual(store.get('hard'), {term: 7, votedFor: 'c'})
  } finally { n.stop(); store.close(); rmSync(dir, {recursive: true, force: true}) }
})

// The exception that lets a voter answer the node it believes is scheduler must not touch the two rules elections rest on.
function voter(run) {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedvoter-')), open = []
  const make = () => {
    const store = new RaftStore(join(dir, 'a.sqlite')), n = new Raft({id: 'a', voters: ['a', 'b', 'c'], store, timing: {heartbeat: 60000, electionMin: 60000}, send: async () => { throw Error('down') }})
    n.stopped = false; open.push(() => { n.stop(); store.close() }); return n
  }
  try { run(make, () => open.pop()()) } finally { for (const f of open) f(); rmSync(dir, {recursive: true, force: true}) }
}
const ballot = (n, from, term, type = 'vote') => n.receive(from, {type, term, lastIdx: 0, lastTerm: 0}).granted
const heardFrom = (n, from, term) => assert.equal(n.receive(from, {type: 'append', term, prevIdx: 0, prevTerm: 0, commit: 0, entries: []}).ok, true)

test('a member that already voted for someone else in a term still refuses the scheduler it believes in, also after a restart', () => voter((make, close) => {
  let n = make()
  assert.equal(ballot(n, 'c', 5), true)
  heardFrom(n, 'b', 5)
  assert.equal(n.leader, 'b'); assert.equal(ballot(n, 'b', 5), false)
  assert.equal(ballot(n, 'c', 5), false, 'nor c again while b is heard')
  close(); n = make()
  heardFrom(n, 'b', 5)
  assert.equal(ballot(n, 'b', 5), false, 'the vote survives a restart')
  assert.equal(ballot(n, 'b', 6), true, 'a new term is a new vote')
}))

test('a different candidate is refused while the old scheduler is believed alive, in any term, and its request changes nothing', () => voter(make => {
  const n = make()
  heardFrom(n, 'b', 5)
  for (const term of [5, 6, 50]) for (const type of ['prevote', 'vote']) assert.equal(ballot(n, 'c', term, type), false, type + ' ' + term)
  assert.deepEqual([n.term, n.leader], [5, 'b'], 'the term is not raised')
  n.heard = -Infinity
  assert.equal(ballot(n, 'c', 6), true, 'once the scheduler is silent')
}))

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

// The third voter is gone, so the leader has no spare vote.
async function pair(timing) {
  const c = cluster(['a', 'b', 'c'], {timing})
  await until(() => c.leader(), 'first leader')
  c.kill(['a', 'b', 'c'].find(x => x !== c.leader().id))
  const l = await until(() => c.leader(), 'leader'), f = Object.values(c.nodes).find(n => n !== l)
  await c.propose(task('p0')); await until(() => f.applied === l.applied, 'in step')
  return {c, l, f}
}

test('one unanswered request holds up neither heartbeats nor writes: the next appends go beside it, as ordinary appends', async () => {
  const {c, l, f} = await pair()
  try {
    const term = l.term, beside = []
    let lost = null
    c.net.hold = (from, to, m) => {
      if (from !== l.id || to !== f.id) return
      if (!lost) { lost = m; return sleep(T.electionMin * 8).then(() => { throw Error('timed out') }) }
      beside.push(m)
    }
    await until(() => lost, 'a request is lost')
    const t0 = Date.now()
    await l.propose(task('p1'))
    assert.ok(Date.now() - t0 < T.electionMin, 'the write did not wait for the lost request: ' + (Date.now() - t0) + ' ms')
    for (let i = 0; i < 60; i++) { assert.deepEqual([l.role, l.term, f.leader], ['leader', term, l.id], 'after ' + i * 20 + ' ms'); await sleep(20) }
    assert.deepEqual(Object.keys(beside[0]), ['type', 'term', 'prevIdx', 'prevTerm', 'entries', 'commit'], 'nothing an older member does not know')
    assert.ok(beside.every(m => m.type === 'append'))
  } finally { c.end() }
})

test('a snapshot that is still on the way is not sent a second time beside itself', async () => {
  const c = cluster(['a', 'b', 'c'], {timing: {compactAt: 5}})
  try {
    const l = await until(() => c.leader(), 'leader'), away = ['a', 'b', 'c'].find(x => x !== l.id)
    c.kill(away)
    for (let i = 0; i < 12; i++) await c.propose(task('t' + i))
    let release; const held = new Promise(r => { release = r }), sent = []
    c.net.hold = (from, to, m) => { if (to !== away) return; sent.push(m.type); if (m.type === 'snapshot') return held }
    const back = c.boot(away)
    await until(() => sent.includes('snapshot'), 'snapshot sent')
    await sleep(T.heartbeat * 6)
    assert.equal(sent.filter(x => x === 'snapshot').length, 1); assert.ok(sent.filter(x => x === 'append').length > 2)
    release()
    await until(() => back.applied === c.leader().applied, 'caught up')
    assert.deepEqual(back.state, c.leader().state)
  } finally { c.end() }
})

test('a peer that answers later than the quorum window does not keep a leader in office, however many answers are still on the way', async () => {
  const {c, l} = await pair()
  try {
    c.net.late = from => from === l.id ? sleep(T.electionMin * 3) : null
    const t0 = Date.now()
    await until(() => l.role !== 'leader', 'steps down', 5000)
    assert.ok(Date.now() - t0 < T.electionMin * 2.5, 'stepped down after ' + (Date.now() - t0) + ' ms')
    await sleep(T.electionMin * 3)   // the late answers arrive now
    assert.notEqual(l.role, 'leader')
  } finally { c.end() }
})

test('a leader whose own process stood still past the quorum window steps down at once', async () => {
  const {c, l} = await pair()
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, T.electionMin * 2)
    await sleep(T.heartbeat)
    assert.notEqual(l.role, 'leader')
  } finally { c.end() }
})

test('a failed election is retried soon, without raising the term', async () => {
  const c = cluster(['a', 'b', 'c'], {timing: {electionMin: 1500, electionSpread: 100}})
  try {
    await until(() => c.leader(), 'leader')
    const term = c.leader().term
    let asked = 0
    c.net.hold = (from, to, m) => { if (m.type === 'prevote') asked++; throw Error('stalled') }
    await sleep(5000)
    assert.ok(asked > 40, 'pre-votes asked: ' + asked)   // one round in each election time would be about 18
    assert.ok(Object.values(c.nodes).every(n => n.term === term && n.role === 'follower'))
    c.net.hold = null
    await until(() => c.leader(), 'leader again', 1000)
  } finally { c.end() }
})

test('requests and answers delayed at random, some past the quorum window: never two leaders in one term, and replicas converge', async () => {
  const c = cluster(['a', 'b', 'c'])
  try {
    let s = 7; const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648
    const wait = () => rnd() < 0.15 ? sleep(rnd() * T.electionMin * 2) : null
    c.net.hold = wait; c.net.late = wait
    const leaders = new Map()
    const look = setInterval(() => { for (const n of Object.values(c.nodes)) if (n.role === 'leader') { const x = leaders.get(n.term) ?? new Set(); x.add(n.id); leaders.set(n.term, x) } }, 5)
    try { for (let i = 0; i < 20; i++) { await c.propose(task('d' + i), undefined, 60000); await sleep(100) } } finally { clearInterval(look) }
    for (const [term, x] of leaders) assert.equal(x.size, 1, 'term ' + term + ': ' + [...x])
    c.net.hold = c.net.late = null
    await until(() => { const l = c.leader(); return l && Object.values(c.nodes).every(n => n.applied === l.applied) }, 'converged')
    for (const n of Object.values(c.nodes)) assert.deepEqual(n.state, c.leader().state)
  } finally { c.end() }
})

test('over a link slower than the heartbeat a follower behind the compaction point still gets its snapshot', async () => {
  const c = cluster(['a', 'b', 'c'], {timing: {heartbeat: 100, electionMin: 1500, electionSpread: 100, compactAt: 20, batch: 8}})
  try {
    await until(() => c.leader(), 'first leader')
    const l = c.leader(), away = Object.keys(c.nodes).find(i => i !== l.id), sent = []
    c.isolate(away)
    for (let i = 0; i < 30; i++) await c.propose(task('t' + i), [l.id])
    assert.ok(l.base > c.nodes[away].last, 'compacted past what the follower has')
    // heal between two heartbeats, so nothing sent while it was cut off still gets through
    const old = l.peer(away); await until(() => { const q = performance.now() - old.sent; return q > 30 && q < 70 }, 'a quiet moment')
    c.net.hold = async (from, to, m) => { if (to === away) { sent.push(m.type); await sleep(125) } }
    c.net.late = async (from, to) => { if (to === away) await sleep(125) }
    c.heal(); l.peers.clear(); l.others().forEach(p => l.peer(p))   // as newly elected: it assumes the follower is up to date and learns otherwise
    await until(() => Object.keys(c.nodes[away].state.tasks).length === 30, 'snapshot installed', 8000)
    assert.equal(sent[0], 'append'); assert.equal(l.role, 'leader')
  } finally { c.end() }
})

// Consensus driven by hand, no timers: a scheduler 'a' with an append to 'b' for entries 2..12 unanswered, while 'c' confirms 2..6,
// so 'a' compacts at 6 and 'b' comes to need a snapshot that ends below what that append carries.
async function hungAppend(run, timing = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedsnap-')), nodes = {}, wire = []
  const flush = () => new Promise(r => setImmediate(r)), clone = x => JSON.parse(JSON.stringify(x))
  for (const id of ['a', 'b', 'c']) {
    nodes[id] = new Raft({id, voters: ['a', 'b', 'c'], store: new RaftStore(join(dir, id + '.sqlite')), timing: {heartbeat: 60000, compactAt: 6, ...timing},
      send: (to, m) => new Promise((ok, fail) => wire.push({to, m: clone(m), ok, fail}))})
    nodes[id].stopped = false
  }
  const {a, b} = nodes
  const h = {a, b,
    kept: () => assert.ok(b.last >= a.peer('b').match, `b holds up to ${b.last}, the scheduler counts ${a.peer('b').match}`),
    receive: x => { const r = clone(nodes[x.to].receive('a', x.m)); h.kept(); return r },
    async answer(x, r = h.receive(x)) { x.ok(r); await flush(); h.kept() },
    async drop(...xs) { for (const x of xs) x.fail(Error('timed out')); await flush() },
    take: to => wire.splice(0).filter(x => x.to === to || (wire.push(x), false)),
    async tick(p) { a.peer(p).sent = -Infinity; a.replicate(p); await flush() },   // a heartbeat later
    async propose(n) { for (let i = 0; i < n; i++) a.propose({op: 'expire'}).catch(() => {}); await flush() },
  }
  try {
    a.term = 1; a.lead(); await flush()
    while (wire.length) await h.answer(wire.shift())
    await h.propose(5); await h.drop(...h.take('b'), ...h.take('c'))
    await h.tick('c'); const [toC] = h.take('c')
    await h.propose(6); await h.drop(...h.take('b'), ...h.take('c'))
    await h.tick('b'); const [hung] = h.take('b')
    assert.deepEqual([hung.m.entries[0].idx, hung.m.entries.at(-1).idx], [2, 12])
    await h.answer(toC)
    assert.deepEqual([a.base, a.last, a.peer('b').next], [6, 12, 2])
    await run(h, hung)
  } finally { for (const n of Object.values(nodes)) { n.stop(); n.store.close() } rmSync(dir, {recursive: true, force: true, maxRetries: 5}) }
}

test('a snapshot never costs a voter entries the scheduler counts as stored there, whether the open append arrives before it or after', async () => {
  for (const order of ['append first', 'append first, its answer lost', 'snapshot first']) await hungAppend(async (h, hung) => {
    await h.tick('b')
    const beside = h.take('b'), snap = beside.find(x => x.m.type === 'snapshot')
    if (order === 'snapshot first') {
      if (snap) await h.answer(snap)   // sent beside the open append
      else {                           // the append times out, the snapshot goes, and the old append is delivered late
        await h.drop(hung, ...beside); await h.tick('b')
        for (const x of h.take('b')) await h.answer(x)
      }
      h.receive(hung)
      if (snap) await h.answer(hung)
    } else {
      const r = h.receive(hung), after = snap ? h.receive(snap) : null
      if (order === 'append first') await h.answer(hung, r); else await h.drop(hung)
      for (const x of beside) await h.answer(x, x === snap ? after : undefined)
    }
    for (let i = 0; i < 20; i++) { await h.tick('b'); for (const x of h.take('b')) await h.answer(x) }
    assert.equal(h.b.last, h.a.last, order + ': caught up')
  })
})

test('while an append beyond the snapshot point hangs, the scheduler keeps its role on empty appends, and the snapshot follows', () => hungAppend(async (h, hung) => {
  const electionMin = 200, t0 = performance.now()
  while (performance.now() - t0 < electionMin * 3) {   // c is silent: only b's answers can keep the role
    await h.propose(1); h.a.peer('b').sent = -Infinity; h.a.tick(); await sleep(20)
    for (const x of h.take('b')) { assert.deepEqual([x.m.type, x.m.entries], ['append', []], 'nothing beyond the snapshot point starts'); await h.answer(x) }
    h.take('c')
    assert.equal(h.a.role, 'leader')
  }
  await h.drop(hung); await h.tick('b')
  const [snap] = h.take('b'); assert.equal(snap.m.type, 'snapshot'); assert.equal(snap.m.idx, 6)
  await h.tick('b')
  for (const x of h.take('b')) { assert.deepEqual(x.m.entries, [], 'nothing beyond an open snapshot starts'); await h.answer(x) }
  await h.answer(snap)
  for (let i = 0; i < 20; i++) { await h.tick('b'); for (const x of h.take('b')) await h.answer(x) }
  assert.equal(h.b.last, h.a.last)
}, {electionMin: 200}))

// Five voters, so what 'b' confirms is not yet committed: 'b' holds 1..12, the scheduler has committed and compacted 6.
test('a stale rejection brings no snapshot to a voter that confirmed entries beyond it, and the exchange settles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedstale-')), ids = ['a', 'b', 'c', 'd', 'e'], nodes = {}, wire = []
  const flush = () => new Promise(r => setImmediate(r)), clone = x => JSON.parse(JSON.stringify(x))
  for (const id of ids) {
    nodes[id] = new Raft({id, voters: ids, store: new RaftStore(join(dir, id + '.sqlite')), timing: {heartbeat: 60000, compactAt: 6},
      send: (to, m) => new Promise((ok, fail) => wire.push({to, m: clone(m), ok, fail}))})
    nodes[id].stopped = false
  }
  const {a, b} = nodes, take = to => wire.splice(0).filter(x => x.to === to || (wire.push(x), false))
  const answer = async (x, r = clone(nodes[x.to].receive('a', x.m))) => { x.ok(r); await flush(); await flush() }   // twice: a follow-up is sent one turn later
  const tick = async p => { a.peer(p).sent = -Infinity; a.replicate(p); await flush() }
  const propose = async n => { for (let i = 0; i < n; i++) a.propose({op: 'expire'}).catch(() => {}); await flush() }
  const drop = async () => { for (const x of wire.splice(0)) x.fail(Error('down')); await flush() }
  try {
    a.term = 1; a.lead(); await flush()
    while (wire.length) await answer(wire.shift())
    await propose(5); await drop()
    await tick('c'); await tick('d'); const early = [...take('c'), ...take('d')]
    await propose(6); await drop()
    await tick('b'); await tick('b'); const [full, late] = take('b')
    await answer(full)
    for (const x of early) await answer(x)
    assert.deepEqual([a.base, a.applied, a.peer('b').match, b.last], [6, 6, 12, 12])
    wire.splice(0)
    await answer(late, {term: 1, ok: false, last: 1})   // answered before the entries got there, heard only now
    let rounds = 0
    for (let q = take('b'); q.length; q = take('b')) {
      assert.ok(++rounds < 10, 'the exchange does not end')
      for (const x of q) { assert.equal(x.m.type, 'append', 'no snapshot'); await answer(x) }
      assert.ok(b.last >= a.peer('b').match, `b holds up to ${b.last}, the scheduler counts ${a.peer('b').match}`)
    }
    assert.deepEqual([b.last, a.peer('b').next], [12, 13])
  } finally { for (const n of Object.values(nodes)) { n.stop(); n.store.close() } rmSync(dir, {recursive: true, force: true, maxRetries: 5}) }
})

// Three voters, 'c' off. 'b' confirms entries of an earlier term, which are not committed by counting, and then loses its ledger.
async function lostLedger({older = false} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedlost-')), ids = ['a', 'b', 'c'], nodes = {}, wire = [], lines = []
  const flush = () => new Promise(r => setImmediate(r)), clone = x => JSON.parse(JSON.stringify(x))
  const make = (id, file = id) => nodes[id] = Object.assign(new Raft({id, voters: ids, store: new RaftStore(join(dir, file + '.sqlite'), {log: (event, d) => lines.push({event, ...d})}),
    timing: {heartbeat: 60000, compactAt: 6, batch: 5}, send: (to, m) => new Promise((ok, fail) => wire.push({from: id, to, m: clone(m), ok, fail}))}), {stopped: false})
  const answer = async x => { const r = clone(nodes[x.to].receive(x.from, x.m)); if (older) delete r.have; x.ok(r); await flush(); await flush() }
  const pump = async (only, done = () => false) => {
    for (let i = 0; i < 40 && wire.length && !done(); i++) for (const x of wire.splice(0)) if (only.includes(x.to)) await answer(x); else { x.fail(Error('off')); await flush() }
  }
  const propose = async (a, n) => { for (let i = 0; i < n; i++) a.propose({op: 'expire'}).catch(() => {}); await flush() }
  const lead = async a => { a.follow(a.term); a.term++; a.persist(); a.lead(); await flush() }
  try {
    ids.forEach(id => make(id))
    const a = nodes.a
    await lead(a); await pump(['b', 'c'])
    await propose(a, 5); await pump(['b', 'c'])
    await propose(a, 5); await pump([])                     // five entries reach nobody
    await lead(a); await pump(['b'], () => a.peer('b').match === 11)
    assert.deepEqual([a.base, a.commit, a.last, a.peer('b').match], [6, 6, 12, 11])
    await pump([])
    nodes.b.store.close(); make('b', 'b-empty')
    await propose(a, 1)
    for (let round = 0; round < 30 && a.commit < a.last; round++) {
      a.peer('b').sent = -Infinity; a.replicate('b'); await flush()
      for (const x of wire.splice(0)) if (x.to === 'b') await answer(x); else { x.fail(Error('off')); await flush() }
    }
    return {committed: a.commit === a.last, held: nodes.b.last, last: a.last, alerts: [...a.alerts?.values() ?? []], lines: lines.filter(l => l.event === 'follower_lost_entries')}
  } finally { for (const n of Object.values(nodes)) { n.stop(); n.store.close() } rmSync(dir, {recursive: true, force: true, maxRetries: 5}) }
}

test('a follower that lost confirmed entries is seen to have, gets a snapshot, and the scheduler commits again; it stays reported', async () => {
  const r = await lostLedger()
  assert.ok(r.committed, 'still stuck'); assert.equal(r.held, r.last)
  assert.deepEqual(r.lines, [{event: 'follower_lost_entries', level: 'error', peer: 'b', match: 11, last: 0}], 'one line, nothing from the entries')
  assert.deepEqual(r.alerts.map(x => [x.alert, x.peer, x.match, x.last]), [['follower_lost_entries', 'b', 11, 0]])
})

test('an older follower, which sends no have, that lost its ledger while catching up gets a snapshot, and the scheduler commits again', async () => {
  const r = await lostLedger({older: true})   // at most 30 heartbeats
  assert.ok(r.committed, 'still stuck'); assert.equal(r.held, r.last)
  assert.deepEqual(r.lines.map(x => [x.peer, x.match, x.last]), [['b', 11, 0]])
})

// The rejection names a log far shorter than the request asked about, so only the order of the requests shows that it is out of date.
test('a late rejection from an older follower, sent before the last confirmation arrived, lowers nothing, in either order of arrival', async () => {
  for (const first of ['confirmation', 'rejection']) {
    const dir = mkdtempSync(join(tmpdir(), 'mr-fedlateold-')), ids = ['a', 'b', 'c'], nodes = {}, wire = [], lines = []
    const flush = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)) }, clone = x => JSON.parse(JSON.stringify(x))
    for (const id of ids) {
      nodes[id] = new Raft({id, voters: ids, store: new RaftStore(join(dir, id + '.sqlite'), {log: event => lines.push(event)}), timing: {heartbeat: 60000},
        send: (to, m) => new Promise((ok, fail) => wire.push({to, m: clone(m), ok, fail}))})
      nodes[id].stopped = false
    }
    const {a, b} = nodes, take = to => wire.splice(0).filter(x => x.to === to || (wire.push(x), false))
    const old = x => { const r = clone(nodes[x.to].receive('a', x.m)); delete r.have; return r }
    const answer = async (x, r = old(x)) => { x.ok(r); await flush() }
    const drop = async () => { for (const x of wire.splice(0)) x.fail(Error('down')); await flush() }
    try {
      a.term = 1; a.lead(); await flush()
      while (wire.length) await answer(wire.shift())
      for (let i = 0; i < 5; i++) a.propose({op: 'expire'}).catch(() => {})
      await flush()
      for (const x of take('c')) await answer(x)
      await drop()   // b holds only the first entry
      a.follow(a.term); a.term++; a.persist(); a.lead(); await flush()
      const [late] = take('b'), rejection = old(late)
      assert.deepEqual([rejection.ok, rejection.last, late.m.prevIdx > 2], [false, 1, true])
      if (first === 'rejection') await answer(late, rejection)
      for (let i = 0; i < 10; i++) {   // a heartbeat each, as the late request is still open
        a.peer('b').sent = -Infinity; a.replicate('b'); await flush()
        for (const x of take('b')) await answer(x)
      }
      assert.equal(a.peer('b').match, a.last, first + ' first')
      if (first === 'confirmation') await answer(late, rejection)
      assert.deepEqual([a.peer('b').match, b.last, lines.includes('follower_lost_entries'), a.alerts.size], [a.last, a.last, false, 0], first + ' first')
    } finally { for (const n of Object.values(nodes)) { n.stop(); n.store.close() } rmSync(dir, {recursive: true, force: true, maxRetries: 5}) }
  }
})

test('a late rejection that reports a shorter log, sent before the last confirmation arrived, lowers nothing, in either order of arrival', async () => {
  for (const first of ['confirmation', 'rejection']) {
    const dir = mkdtempSync(join(tmpdir(), 'mr-fedlate-')), ids = ['a', 'b', 'c', 'd', 'e'], nodes = {}, wire = [], lines = []
    const flush = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)) }, clone = x => JSON.parse(JSON.stringify(x))
    for (const id of ids) {
      nodes[id] = new Raft({id, voters: ids, store: new RaftStore(join(dir, id + '.sqlite'), {log: event => lines.push(event)}), timing: {heartbeat: 60000, compactAt: 6},
        send: (to, m) => new Promise((ok, fail) => wire.push({to, m: clone(m), ok, fail}))})
      nodes[id].stopped = false
    }
    const {a, b} = nodes, take = to => wire.splice(0).filter(x => x.to === to || (wire.push(x), false))
    const answer = async (x, r = clone(nodes[x.to].receive('a', x.m))) => { x.ok(r); await flush() }
    const tick = async p => { a.peer(p).sent = -Infinity; a.replicate(p); await flush() }
    const propose = async n => { for (let i = 0; i < n; i++) a.propose({op: 'expire'}).catch(() => {}); await flush() }
    const drop = async () => { for (const x of wire.splice(0)) x.fail(Error('down')); await flush() }
    try {
      a.term = 1; a.lead(); await flush()
      while (wire.length) await answer(wire.shift())
      await propose(4); await drop(); await tick('b'); await answer(take('b')[0]); await drop()   // b holds 1..5
      await propose(1); await drop()
      await tick('c'); await tick('d'); const early = [...take('c'), ...take('d')]
      await propose(6); await drop()
      await tick('b'); await tick('b'); const [full, late] = take('b')
      const rejection = {term: 1, ok: false, last: 5, have: 5}   // made before the entries got there
      if (first === 'confirmation') { await answer(full); for (const x of early) await answer(x); await answer(late, rejection) }
      else { await answer(late, rejection); await answer(full); for (const x of early) await answer(x) }
      for (let i = 0; i < 10; i++) for (const x of take('b')) { assert.equal(x.m.type, 'append', first + ' first: no snapshot'); await answer(x) }
      assert.deepEqual([a.base >= 6, a.peer('b').match, b.last, lines.includes('follower_lost_entries'), a.alerts.size], [true, 12, 12, false, 0], first + ' first')
    } finally { for (const n of Object.values(nodes)) { n.stop(); n.store.close() } rmSync(dir, {recursive: true, force: true, maxRetries: 5}) }
  }
})

// Deliveries in random order, lost, repeated and very late, with no ledger ever damaged: nothing the scheduler counts may go missing.
test('random schedules of drops, delays and repeats: no voter ever lacks an entry the scheduler counts there, and none is reported as having lost any', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedrand-')), ids = ['a', 'b', 'c'], seen = {snapshot: 0, rejected: 0}
  const flush = () => new Promise(r => setImmediate(r)), clone = x => JSON.parse(JSON.stringify(x))
  try {
    for (let seed = 1; seed <= 40; seed++) {
      let s = seed; const rnd = n => (s = (s * 1103515245 + 12345) % 2147483648) % 65536 * n >> 16, pick = list => list.splice(rnd(list.length), 1)[0]
      const nodes = {}, requests = [], replies = [], lines = []
      for (const id of ids) {
        nodes[id] = new Raft({id, voters: ids, store: new RaftStore(join(dir, seed + id + '.sqlite'), {log: event => lines.push(event)}), timing: {heartbeat: 60000, compactAt: 4, batch: 3},
          send: (to, m) => new Promise((ok, fail) => requests.push({to, m: clone(m), ok, fail}))})
        nodes[id].stopped = false
      }
      const {a} = nodes, deliver = x => { const r = clone(nodes[x.to].receive('a', x.m)); if (x.m.type === 'snapshot') seen.snapshot++; if (!r.ok) seen.rejected++; return r }
      const trace = [], check = step => { for (const p of ['b', 'c']) assert.ok(nodes[p].last >= a.peer(p).match, `seed ${seed} step ${step}: ${p} holds ${nodes[p].last}, counted ${a.peer(p).match}; ${trace.slice(-12).join(' ')}`) }
      try {
        a.term = 1; a.lead(); await flush()
        for (let step = 0; step < 200; step++) {
          const act = rnd(10), p = ids[1 + rnd(2)]
          // now and then a new term, so the scheduler again assumes too much of its followers and is rejected, as after every election
          if (rnd(40) === 0) { a.follow(a.term); a.term++; a.persist(); a.lead() }
          else if (act === 0) a.propose({op: 'expire'}).catch(() => {})
          else if (act === 1) { a.peer(p).sent = -Infinity; a.replicate(p) }
          else if (act < 6 && requests.length) {
            const x = pick(requests), fate = rnd(10)
            trace.push(x.to + ':' + x.m.type + ':' + (x.m.prevIdx ?? x.m.idx) + '+' + (x.m.entries?.length ?? '') + ':' + fate)
            if (fate === 0) x.fail(Error('lost'))
            else if (fate === 1) { x.fail(Error('timed out')); requests.push({...x, ok: () => {}, fail: () => {}}) }   // given up on, delivered later
            else { if (fate === 2) requests.push({...x, ok: () => {}, fail: () => {}}); replies.push({x, r: deliver(x)}) }
          } else if (replies.length) { const {x, r} = pick(replies); if (rnd(10) === 0) x.fail(Error('reply lost')); else x.ok(r) }
          await flush(); check(step)
        }
        assert.ok(!lines.includes('follower_lost_entries'), 'seed ' + seed)
      } finally { for (const n of Object.values(nodes)) { n.stop(); n.store.close() } }
    }
    assert.ok(seen.snapshot > 20 && seen.rejected > 20, 'the schedules reach snapshots and rejections: ' + JSON.stringify(seen))
  } finally { rmSync(dir, {recursive: true, force: true, maxRetries: 5}) }
})
