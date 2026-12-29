// What a fix for stalled requests must not break. Real Raft and SQLite stores; requests and answers arrive late, twice, out of order, or after the
// sender gave up. Every vote, every leader and every committed entry is checked against what the voters really stored.
// MR_FED_LIB=<file URL of a lib folder ending in /> runs the same tests against another checkout.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {performance} from 'node:perf_hooks'
import {pathToFileURL} from 'node:url'

const now = await import((process.env.MR_FED_LIB ?? new URL('../lib/', import.meta.url).href) + 'fedraft.mjs')
const LIVE = 'bfb8fb0'   // the version that members already run
const T = {heartbeat: 40, electionMin: 250, electionSpread: 200, standbyDelay: 0, proposeTimeout: 1500, compactAt: 1000}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms = 20000) { const t = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t > ms) assert.fail('timed out: ' + what); await sleep(5) } }
const random = seed => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const task = (id, o = {}) => ({op: 'submit', id: 's-' + id, node: 'a', task: {id, kind: 'k', cls: 'L1', params: {}, ...o}})
const offer = {kinds: ['k'], max_class: 'L1', mem_mib: 4096, cpus: 4}

let live = null
async function liveVersion(dir) {
  if (live) return live
  const d = join(dir, 'live'); mkdirSync(d)
  for (const f of ['fedraft.mjs', 'fedledger.mjs']) writeFileSync(join(d, f), execFileSync('git', ['-C', resolve(import.meta.dirname, '..'), 'show', `${LIVE}:lib/${f}`], {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']}))
  return live = await import(pathToFileURL(join(d, 'fedraft.mjs')).href)
}

// fate(from, to, message) -> {there, back, dup}: delays in ms; there: null means never delivered; dup: delivered a second time after that delay.
// A request that timed out for its sender is still delivered, as a tunnel does.
async function cluster(ids, {voters = ids, timing = {}, old = [], rpc = 200, fate = () => ({})} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedsafe-')), nodes = {}, bad = [], votes = {}, leaders = {}, entries = new Map(), seen = {}
  const c = {nodes, bad, leaders, fate, rpc, changes: [], done: false, commits: () => entries.size, leader: () => Object.values(nodes).find(n => n.role === 'leader')}
  const holds = (n, idx, term) => n.base >= idx || n.store.db.prepare('SELECT term FROM fed_log WHERE idx=?').get(idx)?.term === term   // on disk, not in memory
  let top = {idx: 0, term: 0}
  c.check = () => {
    for (const n of Object.values(nodes)) {
      for (let i = Math.max(n.base, seen[n.id] ?? 0) + 1; i <= n.commit; i++) {
        const e = n.log[i - n.base - 1], text = e.term + JSON.stringify(e.cmd)
        if (entries.has(i) && entries.get(i) !== text) bad.push(`two different entries committed at ${i}`)
        entries.set(i, text); if (i > top.idx) top = {idx: i, term: e.term}
      }
      seen[n.id] = Math.max(seen[n.id] ?? 0, n.commit)
    }
    if (top.idx && voters.filter(v => nodes[v] && holds(nodes[v], top.idx, top.term)).length <= Math.floor(voters.length / 2)) bad.push(`committed entry ${top.idx} is not stored by a majority`)
  }
  for (const id of ids) {
    const {Raft, RaftStore} = old.includes(id) ? await liveVersion(dir) : now, store = new RaftStore(join(dir, id + '.sqlite')), set = store.set.bind(store), snapshot = store.snapshot.bind(store)
    store.snapshot = (...a) => { if (nodes[id]) c.check(); return snapshot(...a) }   // look at the entries before they are compacted away
    store.set = (k, v) => {
      set(k, v); if (k !== 'hard' || !v.votedFor) return
      const was = (votes[v.term] ??= {})[id]; if (was && was !== v.votedFor) bad.push(`${id} voted twice in term ${v.term}`); votes[v.term][id] = v.votedFor
    }
    const n = nodes[id] = new Raft({id, voters, store, timing: {...T, ...timing}, onChange: () => {
      if (c.done) return
      c.changes.push({at: performance.now(), id, role: n.role, term: n.term})
      if (n.role === 'leader') {
        if ((leaders[n.term] ??= id) !== id) bad.push('two leaders in term ' + n.term)
        const got = Object.values(votes[n.term] ?? {}).filter(v => v === id).length; if (got <= Math.floor(voters.length / 2)) bad.push(`${id} leads term ${n.term} with ${got} of ${voters.length} votes`)
      }
      c.check()
    }, send: (to, m) => new Promise((ok, fail) => {
      const wire = JSON.stringify(m), {there = 1, back = 1, dup = null} = c.fate(id, to, m), timer = Number.isFinite(c.rpc) ? setTimeout(() => fail(Object.assign(Error('E_TIMEOUT'), {code: 'E_TIMEOUT'})), c.rpc) : null
      const deliver = async () => {
        if (c.done || !nodes[to]) return
        let r; try { r = JSON.stringify(await nodes[to].receive(id, JSON.parse(wire))) } catch (e) { if (e.code === 'E_INTERNAL') bad.push(e.message); return fail(e) }
        c.check(); setTimeout(() => { clearTimeout(timer); ok(JSON.parse(r)) }, back)
      }
      if (there !== null) setTimeout(deliver, there); if (dup !== null) setTimeout(deliver, dup)
    })})
  }
  c.propose = async (cmd, ms = 20000) => { for (const t = Date.now(); ;) { const l = c.leader(); if (l) try { return await l.propose(cmd) } catch {} if (Date.now() - t > ms) assert.fail('proposal not accepted'); await sleep(10) } }
  c.end = () => { c.done = true; for (const n of Object.values(nodes)) { n.stop(); n.store.close() } rmSync(dir, {recursive: true, force: true, maxRetries: 5}); live = null }
  for (const n of Object.values(nodes)) n.start()
  return c
}

// Two voters up, one off; then all three. Most requests are quick, some take up to three election times, some never arrive.
for (const [name, old] of [['all members on this version', []], ['one member still on the live version', ['b']], ['two members still on the live version', ['b', 'c']]])
  test('stalls, late and doubled messages: one leader per term, elected and committing with a stored majority: ' + name, async () => {
    const r = random(Number(process.env.MR_PROP_SEED ?? 11)); let off = 'c'
    const c = await cluster(['a', 'b', 'c'], {old, timing: {compactAt: 20}, fate: (from, to) => {
      if (from === off || to === off) return {there: null}
      const slow = () => r() < 0.12 ? r() * 750 : r() * 4
      return {there: r() < 0.05 ? null : slow(), back: slow(), dup: r() < 0.1 ? r() * 750 : null}
    }})
    try {
      for (let i = 0; i < 90; i++) { if (i === 45) off = null; await c.propose(task('t' + i)); if (i % 15 === 14) await sleep(300) }
      off = null; c.fate = () => ({})
      await c.propose(task('last')); await until(() => Object.values(c.nodes).every(n => n.applied === c.leader()?.last), 'all converge')
      const [x, ...rest] = Object.values(c.nodes).map(n => n.state); for (const y of rest) assert.deepEqual(y, x)
      assert.equal(Object.keys(x.tasks).length, 91, 'no accepted task is lost'); assert.deepEqual([...new Set(c.bad)], []); assert.ok(c.commits() >= 91)
    } finally { c.end() }
  })

// A voter of the live version drops everything after a snapshot it installs. So nothing may be sent past a snapshot that is still under way.
for (const old of [[], ['b', 'c']]) test(`a snapshot that arrives late never removes entries the voter already confirmed (${old.length ? 'voters on the live version' : 'this version'})`, async () => {
  const r = random(5); let away = null, needed = false, snaps = 0
  const c = await cluster(['a', 'b', 'c'], {old, timing: {compactAt: 6}, fate: (from, to, m) => {
    if ([from, to].includes(away)) return {there: null}
    if (m.type === 'snapshot') { snaps++; return {there: r() * 600, back: 1, dup: r() * 900} }
    return {there: r() < 0.15 ? r() * 300 : 1, back: r() < 0.15 ? r() * 300 : 1}
  }})
  try {
    let k = 0; const some = async n => { for (let i = 0; i < n; i++) await c.propose(task('t' + k++)) }
    for (let round = 0; round < 4; round++) {
      const l = await until(() => c.leader(), 'leader'), others = ['a', 'b', 'c'].filter(x => x !== l.id)
      away = others[round % 2]; await some(16)                     // it falls behind past compaction
      away = others[(round + 1) % 2]; await some(24); needed = true   // now it is the only other voter
    }
    away = null; assert.ok(needed && snaps > 0, 'snapshots were sent'); assert.deepEqual([...new Set(c.bad)], [])
  } finally { c.end() }
})

test('repeated answers of one voter are one vote: two of five voters never lead', async () => {
  const c = await cluster(['a', 'b'], {voters: ['a', 'b', 'c', 'd', 'e'], fate: (from, to) => ['a', 'b'].includes(to) ? {there: 60, back: 60, dup: 90} : {there: null}})
  try { await sleep(4000); assert.deepEqual(c.leaders, {}); assert.deepEqual([...new Set(c.bad)], []) } finally { c.end() }
})

// For as long as a member leads, the newest request that was answered must have been SENT less than one election time ago. 0.8 of it per answer separates
// counting from sending (right) from counting from arrival (wrong); at 1.5 of it no answer is ever fresh enough.
test('a leader is confirmed from the time a request was SENT, not from the time its answer arrived', async () => {
  const E = 1000, quick = (from, to) => to === 'c' ? {there: null} : {}, bad = [], sent = {}
  const c = await cluster(['a', 'b'], {voters: ['a', 'b', 'c'], rpc: Infinity, timing: {heartbeat: 160, electionMin: E, electionSpread: 400}, fate: quick})
  for (const n of Object.values(c.nodes)) { const send = n.send; n.send = async (to, m) => { const at = performance.now(), r = await send(to, m); sent[n.id] = Math.max(sent[n.id] ?? 0, at); return r } }
  let last = performance.now()
  const watch = setInterval(() => {
    const t = performance.now(), late = t - last > 60; last = t; if (late) return   // this machine was busy: the member had no chance to act either
    for (const n of Object.values(c.nodes)) if (n.role === 'leader') {
      const since = c.changes.findLast(x => x.id === n.id && x.role !== 'leader')?.at ?? 0, began = c.changes.find(x => x.id === n.id && x.role === 'leader' && x.at >= since)?.at ?? 0
      const age = t - Math.max(sent[n.id] ?? 0, began); if (age > E + 250) bad.push(Math.round(age))
    }
  }, 10)
  try {
    await until(() => c.leader(), 'leader'); await sleep(600)
    for (const part of [0.8, 1.5]) { c.fate = (from, to) => to === 'c' ? {there: null} : {there: 1, back: E * part}; await sleep(5000) }
    assert.deepEqual(bad, [], 'ms in the role without a fresh answer'); assert.deepEqual([...new Set(c.bad)], [])
  } finally { clearInterval(watch); c.end() }
})

// An append with unconfirmed entries is under way when the leader compacts its log and sends a snapshot that ends before them. If both are open at once,
// the snapshot arrives second and wipes entries that already counted towards the majority.
for (const live of [false, true]) test(`no snapshot is sent beside an append that is still under way (${live ? 'voters on the live version' : 'this version'})`, async () => {
  const ids = ['a', 'b', 'c']
  const c = await cluster(ids, {old: live ? ['b', 'c'] : [], rpc: 3000, timing: {electionMin: 3000, electionSpread: 300, standbyDelay: 60000, compactAt: 5}})
  try {
    const a = c.nodes.a; a.deadline = 0
    await until(() => a.role === 'leader', 'a leads'); await c.propose(task('first')); await sleep(300)
    const top = a.last; let burst = true
    c.fate = (from, to, m) => {
      if (from !== 'a') return {}
      if (to === 'c') return m.entries?.length && m.entries.at(-1).idx > top + 6 ? {there: null} : {}   // c confirms only the first six
      return {there: m.type === 'snapshot' ? 350 : burst ? 150 : 700}
    }
    const all = Array.from({length: 12}, (_, i) => a.propose(task('n' + i)).then(() => {}, () => {})); await sleep(20); burst = false
    await sleep(2500); c.fate = () => ({}); await Promise.all(all)
    await until(() => ids.every(i => c.nodes[i].applied >= top + 12), 'all converge'); assert.deepEqual([...new Set(c.bad)], [])
  } finally { c.end() }
})

test('leases under stalls: no task is given away before its lease has run out, fences grow, an old fence is refused', async () => {
  let stall = false; const ttl = 1000
  const c = await cluster(['a', 'b'], {voters: ['a', 'b', 'c'], old: ['b'], fate: (from, to) => to === 'c' || stall ? {there: null} : {}})
  const flip = setInterval(() => { stall = true; setTimeout(() => { stall = false }, 330) }, 1700)
  try {
    await c.propose(task('x', {max_attempts: 20})); const got = []
    for (let i = 0; got.length < 5; i++) {
      const from = performance.now(), r = await c.propose({op: 'claim', id: 'c' + i, node: i % 2 ? 'b' : 'a', offer, ttl}), to = performance.now()
      if (r.task) { const p = got.at(-1); got.push({from, fence: r.task.fence, node: i % 2 ? 'b' : 'a'}); if (p) { assert.ok(to - p.from >= ttl, `given away after ${Math.round(to - p.from)} ms`); assert.ok(r.task.fence > p.fence) } }
      await sleep(20)
    }
    const old = got[0]; assert.equal((await c.propose({op: 'finish', id: 'f', node: old.node, task: 'x', fence: old.fence, success: true})).code, 'E_FENCED')
    assert.ok(Object.keys(c.leaders).length > 1, 'the scheduler changed meanwhile'); assert.deepEqual([...new Set(c.bad)], [])
  } finally { clearInterval(flip); c.end() }
})

test('nothing is answered before it is on disk, a vote that cannot be stored is not given, and a third machine cannot unseat a scheduler that was just heard', async () => {
  assert.ok(now.TIMING.electionMin <= 6000 && now.TIMING.heartbeat * 3 <= now.TIMING.electionMin, 'the time a cut-off scheduler keeps its role must not grow')
  const c = await cluster(['b'], {voters: ['a', 'b', 'c'], timing: {electionMin: 60000}, fate: () => ({there: null})})
  try {
    const n = c.nodes.b, hard = () => n.store.get('hard')
    assert.equal(n.store.db.prepare('PRAGMA synchronous').get().synchronous, 2, 'FULL')
    const vote = (from, term) => ({type: 'vote', term, lastIdx: 0, lastTerm: 0})
    assert.equal((await n.receive('a', vote('a', 5))).granted, true); assert.deepEqual(hard(), {term: 5, votedFor: 'a'})
    assert.equal((await n.receive('c', vote('c', 5))).granted, false, 'one vote per term'); assert.equal((await n.receive('a', vote('a', 5))).granted, true, 'a repeated request gets the same answer')
    const e = {idx: 1, term: 5, cmd: {op: 'lead', node: 'a', t: 1}}
    assert.equal((await n.receive('a', {type: 'append', term: 5, prevIdx: 0, prevTerm: 0, entries: [e], commit: 0})).ok, true); assert.deepEqual(n.store.log(), [e])
    for (const type of ['prevote', 'vote']) assert.equal((await n.receive('c', {type, term: 9, lastIdx: 9, lastTerm: 9})).granted, false, type)
    assert.equal(n.term, 5)
    n.leader = null; n.store.set = () => { throw Error('disk full') }
    let r = null; try { r = await n.receive('c', {type: 'vote', term: 9, lastIdx: 9, lastTerm: 9}) } catch {}
    assert.ok(!r?.granted)
  } finally { c.end() }
})
