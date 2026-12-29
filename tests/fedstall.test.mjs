// A scheduler with exactly one other voter in reach must survive short stalls. Real members with production timing, each on its own thread, joined by
// a proxy that can swallow or delay single requests the way a stalled tunnel does. The third voter is off for the whole test.
// MR_FED_LIB=<file URL of a lib folder ending in /> runs the same tests against another checkout.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {connect, createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Worker} from 'node:worker_threads'

const LIB = process.env.MR_FED_LIB ?? new URL('../lib/', import.meta.url).href
const {makeIdentity} = await import(LIB + 'fednode.mjs')
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms) { const t = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t > ms) assert.fail('timed out after ' + ms + ' ms: ' + what); await sleep(20) } }
const freePort = () => new Promise(ok => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)) }) })

// fate(): called once per request. null passes it on, a number delays it by that many ms, 'swallow' never delivers it and never answers.
async function proxy(target) {
  const p = {fate: () => null, stalled: 0, socks: new Set(), gate: Promise.resolve()}
  p.freeze = () => { let go; p.gate = new Promise(r => { go = r }); return go }   // new connections are still accepted, but nothing passes until go()
  const server = createServer(c => {
    const up = connect(target, '127.0.0.1'); let dead = false, chain = Promise.resolve(), answers = Promise.resolve()
    for (const s of [c, up]) { p.socks.add(s); s.on('error', () => {}); s.on('close', () => p.socks.delete(s)) }
    up.on('close', () => answers.then(() => c.end())); c.on('close', () => { if (dead) up.destroy(); else chain.then(() => up.end()) })   // what was already sent still arrives after the sender gave up, as through a tunnel
    up.on('data', d => { answers = answers.then(() => p.gate).then(() => { if (!dead && !c.destroyed) c.write(d) }) })
    c.on('data', d => {
      const f = d.subarray(0, 5).toString() === 'POST ' ? p.fate() : null
      if (f === 'swallow') { dead = true; p.stalled++ }   // this connection hangs from here on; others are not affected
      if (dead) return
      if (f) chain = chain.then(() => sleep(f))
      chain = chain.then(() => p.gate)
      chain = chain.then(() => { if (!up.destroyed) up.write(d) })
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  p.port = server.address().port; p.close = () => { server.close(); for (const s of p.socks) s.destroy() }
  return p
}

// a is the scheduler, b the only other voter that is up, c is off.
async function pair(preferred = 'a') {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedstall-')), ids = ['a', 'b', 'c'], keys = {}, port = {}, members = {}, events = []
  for (const i of ids) { keys[i] = makeIdentity(); port[i] = await freePort() }
  const ab = await proxy(port.b), ba = await proxy(port.a), via = {ab: ab.port, ba: ba.port, ac: port.c, bc: port.c}
  for (const i of ['a', 'b']) {
    const m = members[i] = {now: {}}
    const cfg = {id: i, cluster: 'test', voters: ids, congress: 'a', port: port[i], preferred: i === preferred, schedule: {always: true}, limits: {kinds: ['k']},
      peers: Object.fromEntries(ids.filter(x => x !== i).map(x => [x, {key: keys[x].pub, url: 'http://127.0.0.1:' + via[i + x]}]))}
    m.w = new Worker(new URL('./helpers/fedstall-member.mjs', import.meta.url), {workerData: {lib: LIB, cfg, priv: keys[i].priv, dir: join(dir, i)}})
    m.w.on('message', e => { if (e.up) m.up = true; else { m.now = e; events.push({id: i, ...e}) } }); m.w.on('error', e => { m.error = e })
  }
  const {a, b} = members
  const t = {a, b, ab, ba, events, leaders: () => Object.values(members).filter(m => m.now.role === 'leader'),
    lost: since => events.filter(e => e.id === 'a' && e.at >= since && e.role !== 'leader').map(e => `${e.role} after ${e.at - since} ms`),
    oneLeaderPerTerm() { const by = {}; for (const e of events) if (e.role === 'leader') { assert.equal(by[e.term] ?? e.id, e.id, 'two leaders in term ' + e.term); by[e.term] = e.id } },
    async end() { ab.close(); ba.close(); await Promise.all(Object.values(members).map(m => { const gone = new Promise(r => m.w.once('exit', r)); m.w.postMessage({stop: true}); return Promise.race([gone, sleep(5000).then(() => m.w.terminate())]) })); rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}) }}
  try {
    await until(() => a.up && b.up, 'members start', 20000); a.w.postMessage({stand: true})
    await until(() => a.now.role === 'leader' && b.now.leader === 'a', 'a is the scheduler', 40000); await sleep(1500)
    assert.equal(a.now.role, 'leader')
  } catch (e) { await t.end(); throw a.error ?? b.error ?? e }
  return t
}

for (const n of [1, 2]) test(`${n} stalled request${n > 1 ? 's' : ''} to the only other voter do${n > 1 ? '' : 'es'} not cost the scheduler its role`, async () => {
  const t = await pair()
  try {
    const at = Date.now(), term = t.a.now.term
    let left = n; t.ab.fate = () => left > 0 ? (left--, 'swallow') : null
    await sleep(13000)
    assert.deepEqual(t.lost(at), []); assert.equal(t.ab.stalled, n, 'the stall was injected'); assert.equal(t.a.now.term, term); assert.equal(t.b.now.leader, 'a')
  } finally { await t.end() }
})

test('a slow but steady voter (every answer takes 2.2 s) keeps the scheduler in its role, as it does without any fix', async () => {
  const t = await pair()
  try {
    const at = Date.now(); t.ab.fate = () => 2200
    await sleep(16000); assert.deepEqual(t.lost(at), []); assert.equal(t.b.now.leader, 'a')
  } finally { await t.end() }
})

test('blocked event loop of the scheduler: 3.5 s keep the role; after 8 s there is one scheduler again within 20 s, never two in a term', async () => {
  const t = await pair()
  try {
    const at = Date.now(); t.a.w.postMessage({block: 3500})
    await sleep(6000); assert.deepEqual(t.lost(at), [])
    t.a.w.postMessage({block: 8000}); await sleep(8200)
    await until(() => t.leaders().length === 1 && t.a.now.leader && t.a.now.leader === t.b.now.leader, 'one scheduler, known to both', 20000)
    await sleep(3000); t.oneLeaderPerTerm(); assert.equal(t.leaders().length, 1)
  } finally { await t.end() }
})

// The former scheduler holds an entry that the other voter lacks, so only it can win, and it is not the preferred one: the slowest case.
test('two live voters elect again within 8 s once requests get through', async () => {
  const t = await pair('b')
  try {
    t.ab.fate = t.ba.fate = () => 'swallow'; await sleep(100); t.a.w.postMessage({submit: 'late'})
    await until(() => t.a.now.role !== 'leader', 'the scheduler without a majority steps down', 9000); await sleep(200)
    t.ab.fate = t.ba.fate = () => null; const at = Date.now()
    await until(() => t.leaders().length === 1 && t.b.now.leader === t.leaders()[0].now.leader, 'a new scheduler', 40000)
    const took = Date.now() - at; t.oneLeaderPerTerm(); assert.ok(took < 8000, `took ${took} ms`)
  } finally { await t.end() }
})

// Both directions share one ssh connection. When that stands still, bytes are not lost: they arrive together afterwards. No change to the consensus may
// keep the role through this (the other voter cannot be told from a lost one); it must end on time and come back quickly.
test('the shared connection stands still for 18 s: the role ends within 7.5 s, late requests elect nobody twice, a scheduler is back within 8 s', async () => {
  const t = await pair()
  try {
    const at = Date.now(), thaw = [t.ab.freeze(), t.ba.freeze()]
    await until(() => t.a.now.role !== 'leader', 'the role ends', 7500); await sleep(at + 18000 - Date.now())
    assert.equal(t.leaders().length, 0, 'nobody leads without the other voter')
    const back = Date.now(); for (const go of thaw) go()
    await until(() => t.leaders().length === 1 && t.a.now.leader && t.a.now.leader === t.b.now.leader, 'a new scheduler', 40000)
    const took = Date.now() - back; await sleep(3000); t.oneLeaderPerTerm(); assert.equal(t.leaders().length, 1, 'late messages do not unseat it'); assert.ok(took < 8000, `took ${took} ms`)
  } finally { await t.end() }
})
