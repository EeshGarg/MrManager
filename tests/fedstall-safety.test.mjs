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

// Three voters; every delivery and answer to b is given by hand. An append with twelve entries is open to b, c confirms six, the leader compacts at six.
// A snapshot sent beside that append may arrive after it: b, which had confirmed twelve, would be left with six. If nothing is sent, that is right too.
for (const first of ['append', 'snapshot']) for (const old of [[], ['b']]) test(`a voter keeps what it confirmed when a snapshot and an open append cross, ${first} first (${old.length ? 'voter on the live version' : 'this version'})`, async t => {
  const c = await cluster(['a', 'b', 'c'], {old, rpc: Infinity, timing: {heartbeat: 100, electionMin: 60000, electionSpread: 100, proposeTimeout: 90000, compactAt: 5}})
  try {
    const {a, b, c: third} = c.nodes, quiet = () => {}, direct = async (to, m) => JSON.parse(JSON.stringify(await c.nodes[to].receive('a', JSON.parse(JSON.stringify(m)))))
    a.deadline = 0; await until(() => a.role === 'leader', 'a leads'); let k = 0
    do await c.propose(task('w' + k++)); while (a.last !== a.base)
    await until(() => b.applied === a.last && third.applied === a.last, 'in step'); await sleep(250)
    const top = a.last, open = []; let release; const held = new Promise(r => { release = r })
    a.send = (to, m) => {
      const copy = JSON.parse(JSON.stringify(m)), last = m.entries?.at(-1)?.idx ?? 0
      if (to === 'b') return new Promise(ok => open.push({m: copy, ok}))
      if (last > top + 6) return new Promise(quiet)
      const r = direct(to, copy); return last === top + 6 ? held.then(() => r) : r
    }
    for (let i = 1; i <= 6; i++) a.propose(task('e' + i)).catch(quiet)
    await until(() => third.last === top + 6, 'c stores six'); for (let i = 7; i <= 12; i++) a.propose(task('e' + i)).catch(quiet)
    await sleep(600); const append = open.find(o => o.m.entries?.at(-1)?.idx === top + 12); release()
    if (!append) { assert.equal(open.length, 1); return t.skip('this version has only one request open at a time, so nothing can cross') }
    await until(() => a.base === top + 6, 'compacted'); await sleep(1000)
    const snapshot = open.find(o => o.m.type === 'snapshot')
    for (const o of first === 'append' ? [append, snapshot] : [snapshot, append]) if (o) { o.ok(await direct('b', o.m)); await sleep(20) }
    const disk = b.store.log().at(-1)?.idx ?? b.store.get('snap').idx
    assert.equal(a.commit, top + 12); assert.ok(disk >= a.peer('b').match, `b holds ${disk - top}, the leader counts ${a.peer('b').match - top}`)
  } finally { c.end() }
})

test('a voter behind the compaction point gets its snapshot although every answer takes longer than a heartbeat', async () => {
  let off = true
  const c = await cluster(['a', 'b', 'c'], {rpc: 5000, timing: {heartbeat: 100, electionMin: 3000, standbyDelay: 60000, compactAt: 5}, fate: (from, to) => from === 'a' && to === 'b' ? off ? {there: null} : {there: 125, back: 125} : {}})
  try {
    c.rpc = 250; const {a, b} = c.nodes; a.deadline = 0; await until(() => a.role === 'leader', 'a leads'); for (let i = 0; i < 12; i++) await c.propose(task('t' + i))
    off = false; c.rpc = 5000; await until(() => b.applied >= a.applied, 'caught up', 8000); assert.deepEqual([...new Set(c.bad)], [])
  } finally { c.end() }
})

for (const old of [[], ['b']]) test(`leases under stalls: no task is given away before its lease has run out, fences grow, an old fence is refused (${old.length ? 'one voter on the live version' : 'this version'})`, async () => {
  let stall = false; const ttl = 1000
  const c = await cluster(['a', 'b'], {voters: ['a', 'b', 'c'], old, fate: (from, to) => to === 'c' || stall ? {there: null} : {}})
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

// A voter may answer the node it still takes for its scheduler: by asking, that node says that it no longer is one. Nobody else gains anything by that.
test('asked by its own former scheduler: late, repeated and restarted requests give at most one vote per term and unseat nobody', async () => {
  const c = await cluster(['b'], {voters: ['a', 'b', 'c'], timing: {electionMin: 60000}, fate: () => ({there: null})})
  try {
    const n = c.nodes.b, hard = () => n.store.get('hard'), ask = (from, type, term, lastIdx = 1, lastTerm = 5) => n.receive(from, {type, term, lastIdx, lastTerm})
    const beat = (from, term) => n.receive(from, {type: 'append', term, prevIdx: 1, prevTerm: 5, entries: [], commit: 1})
    n.receive('a', {type: 'append', term: 5, prevIdx: 0, prevTerm: 0, entries: [{idx: 1, term: 5, cmd: {op: 'lead', node: 'a', t: 1}}], commit: 1})
    ask('a', 'prevote', 6); assert.deepEqual([n.term, n.leader], [5, 'a'], 'a pre-vote changes nothing, whatever is answered')
    for (const type of ['prevote', 'vote']) assert.equal(ask('c', type, 6).granted, false, 'a third machine is still refused: ' + type)
    assert.equal(ask('a', 'vote', 6, 0, 0).granted, false, 'its log is checked all the same')
    beat('a', 7); const before = hard()   // a leads term 7; its old requests arrive now, twice
    for (let i = 0; i < 2; i++) { for (const t of [5, 6]) assert.equal(ask('a', 'vote', t).granted, false); for (const t of [6, 7]) assert.equal(ask('a', 'prevote', t).granted, false) }
    assert.deepEqual(hard(), before); assert.equal(n.leader, 'a')
    ask('a', 'vote', 7); assert.equal(n.term, 7); assert.equal(ask('c', 'vote', 7).granted, false); assert.ok([null, 'a'].includes(hard().votedFor))
    beat('a', 7); assert.equal(n.leader, 'a')
    n.leader = null; n.heard = -Infinity; assert.equal(ask('c', 'vote', 8).granted, true); n.leader = 'a'; n.heard = performance.now()   // it voted for c in term 8
    assert.equal(ask('a', 'vote', 8).granted, false, 'never a second vote in a term'); assert.deepEqual(hard(), {term: 8, votedFor: 'c'})
  } finally { c.end() }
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
