// Federation members over real signed HTTP, including separate OS processes that are killed.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, existsSync, openSync, closeSync, utimesSync, readdirSync} from 'node:fs'
import {connect, createServer} from 'node:net'
import childProcess, {execFileSync, spawn} from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {createServer as createHttpServer, request} from 'node:http'
import {pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {join, resolve} from 'node:path'
import {FedNode, genesis, identity, makeIdentity, signedCall, validateConfig} from '../lib/fednode.mjs'
import {congressGuard, daemonBridge, fed, supervise, swapDir, tunnel, tunnelArgs, updating} from '../lib/fedcli.mjs'
import {readSecret, writeSecret, _setSecretTool} from '../lib/secrets.mjs'
import {discoverProject} from '../lib/identity.mjs'
import {buildOf} from '../lib/fedsync.mjs'
import {resolvePaths} from '../lib/paths.mjs'
import * as jobs from '../lib/fedjobs.mjs'
import * as rep from '../lib/fedreport.mjs'
import {apply, newState} from '../lib/fedledger.mjs'

const REPO = resolve(import.meta.dirname, '..')
const timing = {heartbeat: 50, electionMin: 400, electionSpread: 300, standbyDelay: 200, proposeTimeout: 4000}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms = 30000) { const t = Date.now(); for (;;) { let v = null; try { v = await fn() } catch {} if (v) return v; if (Date.now() - t > ms) assert.fail('timed out: ' + what); await sleep(20) } }
const port = () => new Promise(ok => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)) }) })
const roomy = {free: () => 64000, memTotal: 64000, logical: 8, load: 0, net: async () => null}

async function team(ids, {voters = ids, opts = {}, cfg = {}} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fednode-')), keys = {}, ports = {}, nodes = {}
  for (const i of ids) { keys[i] = makeIdentity(); ports[i] = await port() }
  const conf = i => ({id: i, cluster: 'test', voters, congress: voters[0], port: ports[i], schedule: {always: true}, limits: {max_jobs: 2, max_threads: 2, max_class: 'L1', kinds: ['k', ...jobs.KINDS]},
    peers: Object.fromEntries(ids.filter(x => x !== i).map(x => [x, {key: keys[x].pub, url: 'http://127.0.0.1:' + ports[x]}])), ...cfg})
  const logs = []
  const boot = async i => (nodes[i] = await new FedNode({cfg: conf(i), priv: keys[i].priv, dir: join(dir, i), opts: {timing, pollMs: 60, minuteMs: 200, lostMs: 1500, ttl: 1500, rpcTimeout: 1500, ...roomy, log: o => logs.push(o), ...opts}}).start())
  for (const i of ids) await boot(i)
  return {dir, keys, ports, nodes, logs, conf, boot, leader: () => Object.values(nodes).find(n => n.raft.role === 'leader'),
    async halt(i) { const n = nodes[i]; delete nodes[i]; await n.stop() },
    async end() { for (const n of Object.values(nodes)) await n.stop(); await sleep(50); rmSync(dir, {recursive: true, force: true, maxRetries: 5}) }}
}
const submit = (n, id, o = {}) => n.propose({op: 'submit', task: {id, kind: 'k', cls: 'L1', params: {}, ...o}})

test('two members share work: every task runs exactly once, both directions are connected, reports replicate', async () => {
  const ran = []
  const t = await team(['a', 'b'], {opts: {runJob: async (x, o) => { ran.push(x.id); for (let i = 1; i <= 4; i++) { await sleep(70); o.onProgress({done: i, total: 4}) } return {success: true, result: {n: 1}} }}})
  try {
    await until(() => Object.values(t.nodes).every(n => n.raft.leader), 'every member knows the scheduler')
    for (let i = 0; i < 8; i++) await submit(t.nodes[i % 2 ? 'a' : 'b'], 't' + i, {operation: 'op-x'})
    await until(() => Object.values(t.nodes.b.raft.state.tasks).filter(x => x.state === 'done').length === 8, 'all done')
    assert.deepEqual([...ran].sort(), ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'])
    assert.deepEqual([...new Set(Object.values(t.nodes.a.raft.state.tasks).map(x => x.node))].sort(), ['a', 'b'], 'both machines contributed')
    assert.equal(t.nodes.a.status().peers.b.connected, true); assert.equal(t.nodes.b.status().peers.a.connected, true)
    await until(() => new Set((t.nodes.a.raft.state.reports['operation/op-x'] ?? []).map(r => r.node)).size === 2, 'operation reports from both')
    assert.equal(t.nodes.a.status().quorum.automatic_failover, false)
    await until(() => t.nodes.a.raft.state.nodes.b?.mem_total_mib === 64000, 'capabilities registered')
  } finally { await t.end() }
})

test('a member cut off mid-task aborts before its lease can be reassigned; the task then runs once elsewhere', async () => {
  const spans = [], open = {}
  const t = await team(['a', 'b', 'c'], {opts: {ttl: 4000, runJob: (x, o) => new Promise((ok, fail) => {   // ten times the election time, as in production: a short stall of the machine must not use up the lease
    const s = {task: x.id, fence: x.fence, from: performance.now(), to: null}; spans.push(s)
    const timer = setTimeout(() => { s.to = performance.now(); ok({success: true, result: {}}) }, open.quick ? 50 : 60000)
    o.signal.addEventListener('abort', () => { clearTimeout(timer); s.to = performance.now(); fail(Object.assign(Error('aborted'), {code: 'E_ABORTED'})) })
  })}})
  try {
    await until(() => t.leader(), 'scheduler'); await submit(t.leader(), 'job')
    const owner = await until(() => t.leader()?.raft.state.tasks.job.node, 'claimed'), n = t.nodes[owner]
    await until(() => spans.length === 1, 'running'); await sleep(5000)
    assert.equal(spans.length, 1, 'a renewed lease is kept past its first ttl'); assert.equal(spans[0].to, null, 'stopped early: ' + JSON.stringify(t.logs.filter(l => ['task_ended', 'scheduler'].includes(l.event)).map(l => [l.at.slice(17), l.node, l.why ?? l.role, l.scheduler])))
    open.quick = true
    const real = n.call.bind(n); n.call = async () => { throw Object.assign(Error('cut'), {code: 'E_UNREACHABLE'}) }
    const keep = n.authenticate.bind(n); n.authenticate = () => { throw Error('cut') }
    await until(() => Object.values(t.nodes).some(x => x !== n && x.raft.state.tasks.job.state === 'done'), 'finished elsewhere')
    assert.equal(spans.length, 2); assert.ok(spans[0].to !== null && spans[0].to <= spans[1].from, 'no overlap between the two runs')
    n.call = real; n.authenticate = keep
    await until(() => n.raft.state.tasks.job.state === 'done', 'reconciled after reconnection'); assert.equal(spans.length, 2)
  } finally { await t.end() }
})

test('a member that cannot renew stops its work before the lease ends, not after', async () => {
  let started = null, stopped = null
  const t = await team(['a'], {opts: {runJob: (x, o) => new Promise((ok, fail) => { started = performance.now(); o.signal.addEventListener('abort', () => { stopped = performance.now(); fail(Object.assign(Error('aborted'), {code: 'E_ABORTED'})) }) })}})
  try {
    const a = t.nodes.a; await until(() => a.raft.role === 'leader', 'scheduler')
    a.propose = async () => { throw Object.assign(Error('cut'), {code: 'E_NO_QUORUM'}) }
    const deadline = performance.now() + 8000   // the production lease length, close to its end
    const out = await a.execute({id: 'x', kind: 'k', cls: 'L1', params: {}, fence: 1}, {ttl: 60000, deadline})
    assert.equal(out.result.why, 'lease_lost'); assert.ok(stopped - started > 1000, 'not stopped at once'); assert.ok(stopped < deadline, 'stopped ' + Math.round(stopped - deadline) + ' ms after the lease ended')
  } finally { await t.end() }
})

test('without a majority: no shared scheduling, local work continues, results reconcile on reconnection', async () => {
  let ran = 0
  const t = await team(['a', 'b'], {opts: {runJob: async () => { ran++; return {success: true, result: {files: 3}} }}})
  try {
    await until(() => t.leader(), 'scheduler')
    await t.halt('b'); await until(() => !t.nodes.a.raft.leader, 'scheduler lost')
    await assert.rejects(submit(t.nodes.a, 'global'), {code: 'E_NO_QUORUM'})
    t.nodes.a.submitLocal({id: 'loc', kind: 'k', cls: 'L1'})
    await until(() => ran === 1 && t.nodes.a.store.outboxCount() > 0, 'local work ran while alone')
    await t.halt('a'); await t.boot('a')   // the outbox survives a restart
    await t.boot('b')
    await until(() => t.nodes.b.raft.state.records['local_run/loc']?.body.success === true, 'reconciled'); assert.equal(ran, 1)
  } finally { await t.end() }
})

test('authentication: unknown key, forged sender, replay, tampering, wrong cluster and acting for another node are refused', async () => {
  const t = await team(['a', 'b'], {opts: {runJob: async () => ({success: true, result: {}})}})
  try {
    await until(() => t.leader(), 'scheduler')
    const a = t.nodes.a, url = 'http://127.0.0.1:' + t.ports.a, evil = makeIdentity()
    const as = (from, priv, message, gen = a.gen) => signedCall({priv, from, to: 'a', peerKey: t.keys.a.pub, url, gen, message})
    await assert.rejects(as('mallory', evil.priv, {type: 'status'})); await assert.rejects(as('b', evil.priv, {type: 'ping'}))
    await assert.rejects(as('b', t.keys.b.priv, {type: 'ping'}, genesis({cluster: 'other', voters: ['a'], congress: 'a'})))
    assert.equal((await as('b', t.keys.b.priv, {type: 'ping'})).id, 'a')
    for (const type of ['status', 'local', 'tasks']) await assert.rejects(as('b', t.keys.b.priv, {type}), {code: 'E_FORBIDDEN'})
    const refusal = make => until(async () => {   // asks whoever is scheduler now; a change of scheduler in between is not an answer
      const l = t.leader(); if (!l) return null
      const o = l.cfg.id === 'a' ? 'b' : 'a'
      const code = await signedCall({priv: t.keys[o].priv, from: o, to: l.cfg.id, peerKey: t.keys[l.cfg.id].pub, url: 'http://127.0.0.1:' + l.port, gen: l.gen, message: {type: 'propose', cmd: make(l.cfg.id, o)}}).then(() => 'accepted', e => e.code ?? 'no code')
      return ['E_NOT_LEADER', 'E_NO_QUORUM', 'E_LEADER_LOST'].includes(code) ? null : code
    }, 'an answer from the scheduler')
    assert.equal(await refusal(l => ({op: 'record', node: l, record: {}})), 'E_FORBIDDEN')
    assert.equal(await refusal((l, o) => ({op: 'members', node: o, members: {voters: [o], learners: []}})), 'E_FORBIDDEN')
    await assert.rejects(signedCall({priv: t.keys.b.priv, from: 'b', to: 'a', peerKey: evil.pub, url, gen: a.gen, message: {type: 'ping'}}), {code: 'E_UNAUTHENTICATED'})
    // replay and tampering: capture one valid request at a relay
    let got = null
    const relay = createServer(s => { let d = ''; s.on('data', x => { d += x; if (d.includes('\r\n\r\n{')) { got = d; s.destroy() } }) }); await new Promise(r => relay.listen(0, '127.0.0.1', r))
    await assert.rejects(signedCall({priv: t.keys.b.priv, from: 'b', to: 'a', peerKey: t.keys.a.pub, url: 'http://127.0.0.1:' + relay.address().port, gen: a.gen, message: {type: 'ping'}})); relay.close()
    const [head, body] = got.split('\r\n\r\n'), headers = Object.fromEntries(head.split('\r\n').slice(1).map(l => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]))
    const send = b => new Promise((ok, fail) => request(url + '/fed/v1', {method: 'POST', agent: false, headers: {...headers, 'content-length': Buffer.byteLength(b)}}, r => { r.resume(); ok(r.statusCode) }).on('error', fail).end(b))
    assert.equal(await send(body.replace('ping', 'pong')), 401); assert.equal(await send(body), 200); assert.equal(await send(body), 401, 'replay')
    assert.throws(() => validateConfig({...t.conf('a'), peers: {b: {key: t.keys.b.pub, url: 'http://peer.invalid:1'}}}), {code: 'E_INVALID'})
  } finally { await t.end() }
})

test('closed window, low memory and unknown capacity stop claims', async () => {
  let free = 64000
  const t = await team(['a'], {opts: {free: () => free, runJob: async () => ({success: true, result: {}})}})
  try {
    const a = t.nodes.a; await until(() => a.raft.role === 'leader', 'scheduler')
    free = 6000; await submit(a, 'm'); await sleep(300); assert.equal(a.raft.state.tasks.m.state, 'queued', 'the 90% ceiling and the reserve hold'); assert.equal(a.offer(), null)
    free = 64000; await until(() => a.raft.state.tasks.m.state === 'done', 'runs once memory is back')
    a.cfg.schedule = {windows: [{start: '08:00', end: '22:00'}], tz: 'America/Detroit'}
    a.now = () => Date.parse('2026-12-29T01:00:00-05:00'); assert.equal(a.offer(), null)
    a.now = () => Date.parse('2026-12-29T21:57:00-05:00'); assert.equal(a.offer(), null, 'stop margin')
    a.now = () => Date.parse('2026-12-29T12:00:00-05:00'); assert.ok(a.offer())
  } finally { await t.end() }
})

test('separate processes: killing the scheduler process fails over; the survivor set finishes the queue; the killed one recovers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedproc-')), ids = ['g', 'p', 'w'], keys = {}, ports = {}, procs = {}, envs = {}
  for (const i of ids) { keys[i] = makeIdentity(); ports[i] = await port() }
  mkdirSync(join(root, 'src')); for (let i = 0; i < 30; i++) writeFileSync(join(root, 'src', `f${i}.txt`), 'data '.repeat(i + 1))
  const conf = i => ({id: i, cluster: 'proc', voters: ids, congress: 'g', port: ports[i], schedule: {always: true}, limits: {max_jobs: 1, max_threads: 2, max_class: 'L1', kinds: jobs.KINDS, mem_preferred_pct: 100, mem_max_pct: 100}, roots: {src: {path: join(root, 'src'), cls: 'L1'}},   // the memory other programs use must not decide this test
    peers: Object.fromEntries(ids.filter(x => x !== i).map(x => [x, {key: keys[x].pub, url: 'http://127.0.0.1:' + ports[x]}]))})
  const run = i => { procs[i] = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'fed', 'run'], {env: envs[i], stdio: 'ignore', windowsHide: true}) }
  const own = (i, message) => signedCall({priv: keys[i].priv, from: i, to: i, peerKey: keys[i].pub, url: 'http://127.0.0.1:' + ports[i], gen: genesis(conf(i)), message, timeout: 25000})
  try {
    for (const i of ids) { envs[i] = {...process.env, MR_ROOT: join(root, i), MR_SECRET_BACKEND: 'file'}; const p = resolvePaths(envs[i]); mkdirSync(p.config, {recursive: true}); writeFileSync(join(p.config, 'federation.json'), JSON.stringify(conf(i))); writeSecret(p, 'federation-key', keys[i].priv, {env: envs[i]}); run(i) }
    const s = await until(async () => (await own('p', {type: 'status'})).scheduler, 'elected', 60000)
    const live = ids.filter(x => x !== s)
    for (let i = 0; i < 4; i++) assert.equal((await own(live[0], {type: 'propose', cmd: {op: 'submit', task: {id: 'h' + i, kind: 'hash_tree', cls: 'L1', params: {root: 'src', shard: i, shards: 4}, need: {mem_mib: 64, cpus: 1}}}})).ok, true)
    const dead = new Promise(r => procs[s].once('exit', r)); procs[s].kill('SIGKILL'); await dead
    const next = await until(async () => { const x = (await own(live[0], {type: 'status'})).scheduler; return x && x !== s && x }, 'failover', 60000)
    assert.ok(live.includes(next))
    const tasks = await until(async () => { const l = await own(live[1], {type: 'tasks'}); return l.length === 4 && l.every(x => x.state === 'done') && l }, 'queue finished by the survivors', 120000)
    assert.equal(tasks.reduce((n, x) => n + x.result.files, 0), 30, 'shards cover every file once')
    run(s)
    await until(async () => { const l = await own(s, {type: 'tasks'}); return l.length === 4 && l.every(x => x.state === 'done') }, 'restarted member catches up', 60000)
  } finally { await Promise.all(Object.values(procs).map(p => p.exitCode !== null || p.signalCode !== null ? null : new Promise(r => { p.once('exit', r); p.kill('SIGKILL') }))); await sleep(100); rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}) }
})

// Production timing, real processes. The third member is gone, so the leader has no spare vote, and every request between the two survivors goes
// through a relay that can lose one, make all of them slow, or stall the whole path as a stuck SSH connection does (nothing moves, nothing closes).
async function survivors(run) {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedslow-')), ids = ['g', 'p', 'w'], keys = {}, ports = {}, via = {}, procs = {}, relays = [], sockets = new Set()
  const link = {delay: 0, hang: null, hung: 0, stalled: false}
  for (const i of ids) { keys[i] = makeIdentity(); ports[i] = await port() }
  for (const from of ids) for (const to of ids.filter(x => x !== from)) {
    const relay = createServer(s => {
      sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s))
      if (link.hang === from + to) { link.hang = null; link.hung++; return }   // accepted, never forwarded, never answered
      const go = () => {
        if (s.destroyed) return
        if (link.stalled) return setTimeout(go, 100)
        const u = connect(ports[to], '127.0.0.1'); u.on('error', () => s.destroy()); s.on('close', () => u.destroy()); s.pipe(u).pipe(s)
      }
      setTimeout(go, link.delay)
    })
    await new Promise(r => relay.listen(0, '127.0.0.1', r)); relays.push(relay); via[from + to] = relay.address().port
  }
  const conf = i => ({id: i, cluster: 'slow', voters: ids, congress: 'g', port: ports[i], schedule: {always: true}, limits: {max_jobs: 1, max_threads: 1, max_class: 'L1', kinds: []},
    peers: Object.fromEntries(ids.filter(x => x !== i).map(x => [x, {key: keys[x].pub, url: 'http://127.0.0.1:' + via[i + x]}]))})
  const own = (i, message) => signedCall({priv: keys[i].priv, from: i, to: i, peerKey: keys[i].pub, url: 'http://127.0.0.1:' + ports[i], gen: genesis(conf(i)), message, timeout: 25000})
  try {
    for (const i of ids) {
      const env = {...process.env, MR_ROOT: join(root, i), MR_SECRET_BACKEND: 'file'}, p = resolvePaths(env)
      mkdirSync(p.config, {recursive: true}); writeFileSync(join(p.config, 'federation.json'), JSON.stringify(conf(i))); writeSecret(p, 'federation-key', keys[i].priv, {env})
      procs[i] = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'fed', 'run'], {env, stdio: 'ignore', windowsHide: true})
    }
    const first = await until(async () => (await own('g', {type: 'status'})).scheduler, 'elected', 60000)
    const dead = new Promise(r => procs[first].once('exit', r)); procs[first].kill('SIGKILL'); await dead
    const live = ids.filter(x => x !== first), seen = () => Promise.all(live.map(i => own(i, {type: 'status'})))
    const leader = await until(async () => { const [a, b] = await seen(); return a.scheduler === b.scheduler && live.includes(a.scheduler) && a.scheduler }, 'failover', 90000)
    await sleep(2000)
    await run({link, own, live, seen, leader, follower: live.find(x => x !== leader), term: (await own(leader, {type: 'status'})).term})
  } finally {
    await Promise.all(Object.values(procs).map(p => p.exitCode !== null || p.signalCode !== null ? null : new Promise(r => { p.once('exit', r); p.kill('SIGKILL') })))
    for (const s of sockets) s.destroy(); for (const r of relays) r.close()
    await sleep(100); rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100})
  }
}

test('separate processes: two voters of three keep their scheduler through one hung request and through slow requests', () => survivors(async ({link, own, live, leader, follower, term}) => {
  const holds = async (ms, what) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) for (const i of live) {
      const s = await own(i, {type: 'status'})
      assert.deepEqual([s.scheduler, s.term], [leader, term], what + ': seen by ' + (i === leader ? 'the leader' : 'the follower') + ' after ' + Math.round(ms - (end - Date.now())) + ' ms')
    }
  }
  link.hang = leader + follower
  await holds(10000, 'one hung request'); assert.equal(link.hung, 1, 'a request was really lost')
  link.delay = 3500
  await holds(20000, 'every request takes 3.5 s')
  assert.equal((await own(leader, {type: 'propose', cmd: {op: 'submit', task: {id: 'slow', kind: 'k', cls: 'L1', params: {}}}})).ok, true, 'a write still commits')
}))

for (const [name, stall] of [['an 18 s', 18000], ['a 7 s', 7000]]) test(`separate processes: ${name} stall of the path takes the scheduler away without ever giving two, and it is back seconds after the path`, () => survivors(async ({link, own, seen, leader, term}) => {
  const byTerm = new Map(), note = list => { for (const s of list) if (s.role === 'leader') { assert.equal(byTerm.get(s.term) ?? s.id, s.id, 'two leaders in term ' + s.term); byTerm.set(s.term, s.id) } }
  link.stalled = true
  const t0 = Date.now()
  while (Date.now() - t0 < stall) {
    const list = await seen(); note(list)
    if (Date.now() - t0 > 9000) for (const s of list) assert.notEqual(s.role, 'leader', s.id + ' leads without a majority, ' + (Date.now() - t0) + ' ms into the stall')
    await sleep(200)
  }
  link.stalled = false
  const t1 = Date.now()
  const after = await until(async () => { const list = await seen(); note(list); return list[0].scheduler && list[0].scheduler === list[1].scheduler && list }, 'a scheduler again', 30000)
  assert.ok(Date.now() - t1 < 8000, 'back ' + (Date.now() - t1) + ' ms after the path')
  assert.ok(after[0].term > term, 'by a new election')
  assert.equal((await own(after[0].scheduler, {type: 'propose', cmd: {op: 'submit', task: {id: 'after', kind: 'k', cls: 'L1', params: {}}}})).ok, true)
}))

test('a slow peer gives one log line per peer and direction, and a blocked event loop is recorded', async () => {
  const t = await team(['a', 'b'], {opts: {slowMs: 200, lagMs: 300, lagAlwaysMs: 300, lagEveryMs: 50}})
  try {
    await until(() => t.leader(), 'scheduler')
    const l = t.leader(), f = Object.values(t.nodes).find(n => n !== l), keep = f.dispatch.bind(f)
    f.dispatch = async (from, m, ts) => { if (m.type === 'raft') await sleep(300); return keep(from, m, ts) }
    await sleep(1500)
    const out = t.logs.filter(x => x.event === 'slow_request' && x.node === l.cfg.id && x.way === 'out' && x.type === 'append')
    assert.equal(out.length, 1, 'one line, not one per request'); assert.equal(out[0].peer, f.cfg.id); assert.ok(out[0].ms > 200)
    f.dispatch = keep
    const sent = l.call(f.cfg.id, {type: 'ping'})
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600)
    await sent
    await until(() => t.logs.some(x => x.event === 'slow_request' && x.node === f.cfg.id && x.way === 'in' && x.peer === l.cfg.id), 'the old request is noted on arrival')
    await until(() => t.logs.some(x => x.event === 'loop_lag' && x.ms > 300), 'lag noted')
    f.store.outboxDrop(-1); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600)
    await until(() => t.logs.some(x => x.event === 'loop_lag' && x.node === f.cfg.id && x.last_step === 'outbox_drop' && x.last_step_ago_ms >= 500), 'the lag names the step before it')
  } finally { await t.end() }
})

// A real member process that hosts CONGRESS, with a token read that takes 12 s. The preload stands in for a slow PowerShell: every encoded
// (credential) PowerShell command of the member, blocking or not, becomes a child that answers after 12 s. Real PowerShell never reads a token.
const slowReader = token => `import cp from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {promisify} from 'node:util'
for (const name of ['execFile', 'execFileSync']) {
  const real = cp[name]
  cp[name] = (file, args, ...rest) => file === 'powershell.exe' && args?.includes('-EncodedCommand')
    ? real(process.execPath, ['-e', 'setTimeout(() => process.stdout.write("${token}"), 12000)'], ...rest) : real(file, args, ...rest)
  if (real[promisify.custom]) cp[name][promisify.custom] = real[promisify.custom]
}
syncBuiltinESMExports()
`

async function slowToken(secret, request, root, check) {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedtoken-')), keys = {a: makeIdentity(), b: makeIdentity()}, ports = {a: await port()}, calls = []
  const daemon = createHttpServer((q, s) => { q.resume(); q.on('end', () => { calls.push([q.url, q.headers.authorization]); s.end(JSON.stringify({ok: true, data: {status: 'OK', project: 'p1'}})) }) })
  await new Promise(r => daemon.listen(0, '127.0.0.1', r))
  const conf = {id: 'a', cluster: 'token', voters: ['a', 'b'], congress: 'a', port: ports.a, schedule: {always: true}, limits: {max_jobs: 1, max_threads: 1, max_class: 'L1', kinds: []},
    peers: {b: {key: keys.b.pub, url: 'http://127.0.0.1:' + await port()}}, daemon_allow: {b: [{project: 'p1', root}]}}
  const env = {...process.env, MR_ROOT: join(dir, 'a'), MR_SECRET_BACKEND: 'file'}, p = resolvePaths(env)
  mkdirSync(p.config, {recursive: true}); mkdirSync(p.credentials, {recursive: true})
  writeFileSync(join(p.config, 'federation.json'), JSON.stringify(conf)); writeFileSync(p.configFile, JSON.stringify({port: daemon.address().port}))
  writeSecret(p, 'federation-key', keys.a.priv, {env}); writeFileSync(join(p.credentials, secret + '.secret'), JSON.stringify({v: 1, backend: 'dpapi', blob: 'x'}))
  const preload = join(dir, 'slow-reader.mjs'); writeFileSync(preload, slowReader('slow-token'))
  const member = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(preload).href, join(REPO, 'mr.mjs'), 'fed', 'run'], {env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
  let output = ''; for (const s of [member.stdout, member.stderr]) s.on('data', d => { output += d })
  const send = message => signedCall({priv: keys.b.priv, from: 'b', to: 'a', peerKey: keys.a.pub, url: 'http://127.0.0.1:' + ports.a, gen: genesis(conf), message, timeout: 25000})
  // a heartbeat as the scheduler b would send it
  const beats = [{type: 'ping'}, {type: 'raft', m: {type: 'append', term: 1000000, prevIdx: 0, prevTerm: 0, entries: [], commit: 0}}]
  try {
    await until(() => send({type: 'ping'}), 'member up', 60000)
    let done = false, worst = 0, count = 0
    const t0 = Date.now(), answer = send(request).then(v => ({v}), e => ({e})).finally(() => { done = true })
    while (!done) {
      for (const m of beats) { const at = performance.now(); await send(m); worst = Math.max(worst, performance.now() - at); count++ }
      await sleep(100)
    }
    const {v, e} = await answer
    assert.ok(worst < 1000, 'a ping or heartbeat waited ' + Math.round(worst) + ' ms')
    assert.equal(e, undefined); assert.ok(Date.now() - t0 >= 12000, 'the token read really was slow'); assert.ok(count > 40, count + ' answered meanwhile')
    check(v, calls)
    assert.ok(!output.includes('slow-token'), 'not in the member log')
    for (const f of readdirSync(env.MR_ROOT, {recursive: true, withFileTypes: true})) if (f.isFile()) assert.ok(!readFileSync(join(f.parentPath, f.name)).includes('slow-token'), 'not on disk: ' + f.name)
  } finally {
    if (member.exitCode === null && member.signalCode === null) await new Promise(r => { member.once('exit', r); member.kill('SIGKILL') })
    daemon.closeAllConnections(); daemon.close(); await sleep(100); rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100})
  }
}

test('separate process: a 12 s token read for a CONGRESS request delays no ping or heartbeat', () => slowToken('project-p1', {type: 'daemon', op: 'heartbeat', input: {session: 's'}, project: 'p1'}, undefined, (v, calls) => {
  assert.deepEqual(calls, [['/v1/heartbeat', 'Bearer slow-token']]); assert.equal(v.status, 'OK')
}))

test('separate process: a 12 s credential read during a CONGRESS registration delays no ping or heartbeat', () => slowToken('enroll', {type: 'daemon', op: 'register', input: {provider: 'claude', session: 's'}, project: 'p1'}, REPO, (v, calls) => {
  assert.deepEqual(calls, [['/v1/register', 'Bearer slow-token']]); assert.equal(v.status, 'OK')
}))

test('an unlock that fails, hangs or prints nothing is an error: never an empty key, nothing from the input in the error, no call to the daemon', async () => {
  const p = resolvePaths({MR_ROOT: mkdtempSync(join(tmpdir(), 'mr-fedunlock-'))}), BLOB = 'blob-input-7f3a', real = childProcess.execFile, calls = []
  mkdirSync(p.credentials, {recursive: true}); writeFileSync(join(p.credentials, 'project-p1.secret'), JSON.stringify({v: 1, backend: 'dpapi', blob: BLOB}))
  let script = '', file = process.execPath, limit = 20000
  childProcess.execFile = (f, args, o, done) => {
    assert.equal(f, 'powershell.exe'); assert.equal(o.timeout, 20000); assert.ok(!o.shell); assert.ok(!args.join(' ').includes(BLOB), 'the input is not on the command line')
    return real(file, ['-e', script], {...o, timeout: limit}, done)
  }
  syncBuiltinESMExports()
  const daemon = daemonBridge(p, {call: async (...a) => { calls.push(a); return {} }})
  const refused = async (what, code) => {
    const e = await daemon({op: 'heartbeat', input: {session: 's'}, project: 'p1'}).then(() => assert.fail(what + ': accepted'), x => x)
    assert.equal(e.code, code, what + ': ' + e.message); const all = e.message + JSON.stringify(e)
    assert.ok(!all.includes(BLOB) && !all.includes('partial-key'), what + ': ' + all)
  }
  try {
    script = 'process.stdin.on("data", d => { process.stderr.write(d); process.stdout.write("partial-key " + d); process.exitCode = 1 })'
    await refused('failed', undefined)
    script = 'process.stdout.write("partial-key"); setTimeout(() => {}, 30000)'; limit = 500
    await refused('timed out', 'ETIMEDOUT')
    script = ''; limit = 20000
    await refused('no output', undefined)
    file = join(p.credentials, 'no-such-program')
    await refused('not started', 'ENOENT')
    assert.deepEqual(calls, [])
  } finally { childProcess.execFile = real; syncBuiltinESMExports(); rmSync(resolve(p.config, '..'), {recursive: true, force: true}) }
})

test('a blocking read that fails, times out or prints nothing is an error without the input or output, never an empty key', t => {
  const p = resolvePaths({MR_ROOT: mkdtempSync(join(tmpdir(), 'mr-fedread-'))}), BLOB = 'blob-input-7f3a', real = childProcess.execFileSync
  mkdirSync(p.credentials, {recursive: true})
  const put = record => writeFileSync(join(p.credentials, 'k.secret'), JSON.stringify({v: 1, ...record}))
  let script = '', limit = 20000
  childProcess.execFileSync = (f, args, o) => {
    assert.equal(f, 'powershell.exe'); assert.equal(o.timeout, 20000); assert.ok(!args.join(' ').includes(BLOB), 'the input is not on the command line')
    return real(process.execPath, ['-e', script], {...o, timeout: limit})
  }
  syncBuiltinESMExports()
  const refused = (what, expected) => assert.throws(() => readSecret(p, 'k'), e => {
    for (const [k, v] of Object.entries(expected)) assert.equal(e[k], v, what + ': ' + e.message)
    assert.deepEqual([e.stdout, e.stderr, e.output], [undefined, undefined, undefined], what)
    assert.ok(![BLOB, 'partial-key'].some(x => (e.message + JSON.stringify(e)).includes(x)), what + ': ' + e.message)
    return true
  }, what)
  t.after(() => { childProcess.execFileSync = real; syncBuiltinESMExports(); rmSync(resolve(p.config, '..'), {recursive: true, force: true}) })
  for (const backend of ['dpapi', 'dpapi-machine']) {
    put({backend, blob: BLOB})
    script = 'process.stdout.write("partial-key"); process.exitCode = 1'; limit = 20000; refused('failed', {status: 1})
    script = 'process.stdout.write("partial-key"); setTimeout(() => {}, 30000)'; limit = 500; refused('timed out', {code: 'ETIMEDOUT'})
    script = 'process.stdout.write(" ")'; limit = 20000; refused('no output', {message: 'no output from powershell.exe'})
  }
  for (const value of ['', undefined]) { put({backend: 'file', value}); refused('empty record', {message: 'empty secret record'}) }
  put({backend: 'secret-tool'}); _setSecretTool(() => ({status: 0, stdout: '\n'})); t.after(() => _setSecretTool(null))
  refused('empty lookup', {code: 'E_NO_CREDENTIAL_STORE'})
  assert.equal(readSecret(p, 'absent'), null, 'no record: no key is configured')
})

test('registration in its worker: an empty or absent enrollment key is a clear error and nothing is sent without a key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedreg-')), p = resolvePaths({MR_ROOT: root}), repo = join(root, 'repo'), seen = []
  const server = createHttpServer((q, res) => { seen.push(q.headers.authorization ?? null); q.resume(); res.end(JSON.stringify({ok: false, error: {code: 'E_AUTH', message: 'refused'}})) })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  try {
    mkdirSync(p.credentials, {recursive: true}); mkdirSync(p.config, {recursive: true}); execFileSync('git', ['init', '-q', repo], {windowsHide: true})
    writeFileSync(p.configFile, JSON.stringify({port: server.address().port}))
    const daemon = daemonBridge(p), register = () => daemon({op: 'register', input: {provider: 'claude', session: 's'}, project: 'p1', root: repo})
    const enroll = join(p.credentials, 'enroll.secret')
    writeFileSync(enroll, JSON.stringify({v: 1, backend: 'file', value: ''}))
    await assert.rejects(register(), {message: 'empty secret record'})
    rmSync(enroll)
    await assert.rejects(register(), {code: 'E_AUTH', message: /enrollment credential not found/})
    assert.deepEqual(seen, [])
    // a stale project key and no enrollment key: the retry must not go out without one
    writeSecret(p, 'project-' + discoverProject(repo).id, 'stale-key', {env: {MR_SECRET_BACKEND: 'file'}})
    await assert.rejects(register(), {code: 'E_AUTH', message: /enrollment credential not found/})
    assert.deepEqual(seen, ['Bearer stale-key'])
  } finally { server.closeAllConnections(); server.close(); rmSync(root, {recursive: true, force: true, maxRetries: 5}) }
})

test('the unlocked key appears in no slow_request, loop_lag or slow_commit line', async () => {
  const p = resolvePaths({MR_ROOT: mkdtempSync(join(tmpdir(), 'mr-fedquiet-'))}), KEY = 'unlocked-key-91c2', used = []
  writeSecret(p, 'project-p1', KEY, {env: {MR_SECRET_BACKEND: 'file'}})
  const daemon = daemonBridge(p, {call: async (_, op, input, o) => { used.push(o.token); await sleep(300); return {} }})
  const t = await team(['a', 'b'], {opts: {daemon, slowMs: -1, slowEveryMs: 0, slowCommitMs: -1, lagMs: 200, lagEveryMs: 50}})
  try {
    await until(() => t.leader(), 'scheduler')
    t.nodes.a.cfg.daemon_allow = {b: [{project: 'p1'}]}
    await t.nodes.b.call('a', {type: 'daemon', op: 'heartbeat', input: {session: 's'}, project: 'p1'}, 10000)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400)
    await until(() => ['slow_request', 'loop_lag', 'slow_commit'].every(e => t.logs.some(x => x.event === e)), 'all three kinds logged')
    assert.deepEqual(used, [KEY]); assert.ok(!JSON.stringify(t.logs).includes(KEY))
  } finally { await t.end(); rmSync(resolve(p.config, '..'), {recursive: true, force: true}) }
})

test('jobs: hash, compress and verify a tree; originals untouched; nothing is overwritten; config rules hold', async () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-fedjobs-')), src = join(d, 'src'), out = join(d, 'out'), dir = join(d, 'jobs')
  try {
    mkdirSync(join(src, 'sub'), {recursive: true}); mkdirSync(out)
    writeFileSync(join(src, 'a.txt'), 'hello '.repeat(5000)); writeFileSync(join(src, 'sub', 'b.txt'), 'x'); writeFileSync(join(src, 'empty'), '')
    const cfg = {roots: {src: {path: src, cls: 'L1'}, out: {path: out, cls: 'L1', write: true, min_free_gib: 1}, secret: {path: src}}}
    const T = (kind, params, cls = 'L1') => ({id: kind, kind, params, cls})
    const h = await jobs.run(jobs.plan(T('hash_tree', {root: 'src'}), cfg), {id: 'h1', dir, threads: 2}); assert.equal(h.success, true); assert.equal(h.result.files, 3)
    const c = await jobs.run(jobs.plan(T('compress_tree', {root: 'src', out: 'out'}), cfg), {id: 'c1', dir, threads: 2}); assert.equal(c.success, true); assert.ok(c.result.packed_bytes < c.result.bytes)
    assert.equal(c.result.manifest_sha256, h.result.manifest_sha256); assert.equal(readFileSync(join(src, 'sub', 'b.txt'), 'utf8'), 'x')
    const again = await jobs.run(jobs.plan(T('compress_tree', {root: 'src', out: 'out'}), cfg), {id: 'c2', dir}); assert.equal(again.result.already, 3)
    writeFileSync(join(src, 'sub', 'b.txt'), 'changed')
    const v = await jobs.run(jobs.plan(T('verify_tree', {root: 'src', manifest: 'h1'}), cfg), {id: 'v1', dir}); assert.equal(v.success, false); assert.equal(v.result.mismatched, 1)
    const clash = await jobs.run(jobs.plan(T('compress_tree', {root: 'src', out: 'out'}), cfg), {id: 'c3', dir}); assert.equal(clash.success, false); assert.equal(clash.result.errors, 1)
    assert.equal(JSON.stringify([h, c, v]).includes('a.txt'), false, 'file names stay local')
    for (const p of [{root: 'nope'}, {root: '../src'}, {root: 'src', command: 'x'}, {root: 'constructor'}]) assert.throws(() => jobs.plan(T('hash_tree', p), cfg), {code: 'E_INVALID'})
    assert.throws(() => jobs.plan(T('hash_tree', {root: 'secret'}), cfg), {code: 'E_CLASSIFIED'}); assert.throws(() => jobs.plan(T('hash_tree', {root: 'src'}, 'L0'), cfg), {code: 'E_CLASSIFIED'})
    assert.throws(() => jobs.plan(T('compress_tree', {root: 'out', out: 'src'}), cfg), {code: 'E_INVALID'}); assert.throws(() => jobs.plan(T('shell', {root: 'src'}), cfg), {code: 'E_INVALID'})
    const full = await jobs.run(jobs.plan(T('compress_tree', {root: 'src', out: 'big'}), {roots: {...cfg.roots, big: {path: mkdtempSync(join(d, 'big-')), cls: 'L1', write: true, min_free_gib: 1e6}}}), {id: 'c4', dir}); assert.equal(full.success, false)
    const ac = new AbortController(); ac.abort(); await assert.rejects(jobs.run(jobs.plan(T('hash_tree', {root: 'src'}), cfg), {id: 'x', dir, signal: ac.signal}), {code: 'E_ABORTED'}); assert.equal(existsSync(join(dir, 'x.manifest.jsonl')), false)
  } finally { rmSync(d, {recursive: true, force: true, maxRetries: 5}) }
})

test('one CONGRESS: the governing daemon refuses to run on a member that does not host it', () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedcong-'))
  try {
    const p = resolvePaths({MR_ROOT: root}); mkdirSync(p.config, {recursive: true}); congressGuard(p)
    const w = id => writeFileSync(join(p.config, 'federation.json'), JSON.stringify({id, cluster: 'c', voters: ['g', 'p'], congress: 'g'}))
    w('g'); congressGuard(p); w('p'); assert.throws(() => congressGuard(p), {code: 'E_FORBIDDEN'})
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('an owner command given during a scheduler change waits for the new scheduler and is applied once', async () => {
  const t = await team(['a', 'b', 'c'])
  try {
    await until(() => Object.values(t.nodes).every(n => n.raft.leader), 'every member knows the scheduler')
    const old = (await until(() => t.leader(), 'scheduler')).cfg.id, n = Object.values(t.nodes).find(x => x.cfg.id !== old)
    const changed = n.raft.onChange, lost = new Promise(ok => { n.raft.onChange = () => { changed(); if (!n.raft.leader) ok() } })   // the gap can be shorter than a poll
    const halted = t.halt(old); await lost; n.raft.onChange = changed
    const r = await n.dispatch(n.cfg.id, {type: 'propose', cmd: {op: 'record', record: {type: 'directive', key: 'k', cls: 'L1', body: {}}}})
    assert.equal(r.rev, 1); assert.equal(n.raft.state.records['directive/k'] === undefined || n.raft.state.records['directive/k'].rev === 1, true); await halted
  } finally { await t.end() }
})

test('capacity: at most 90% of the logical CPUs, counting other load; 70% memory preferred, 90% only for priority 0-1; 24/7 by default', async () => {
  let free = 32000
  const t = await team(['a'], {cfg: {schedule: undefined, limits: {max_jobs: 1, kinds: ['k']}}, opts: {free: () => free, memTotal: 64000, logical: 96, load: 0.25, runJob: async () => ({success: true, result: {}})}})
  try {
    const a = t.nodes.a; await until(() => a.raft.role === 'leader', 'scheduler')
    assert.equal(a.capacity().cap, 86); assert.equal(a.capacity().cpus, 62); assert.equal(a.capacity().mem_mib, 12800)
    a.now = () => Date.parse('2026-12-29T03:00:00-05:00'); assert.equal(a.window().available, true)
    free = 16000   // 75% in use: above the preferred level, below the ceiling
    await submit(a, 'normal'); await sleep(300); assert.equal(a.raft.state.tasks.normal.state, 'queued')
    await submit(a, 'urgent', {priority: 1}); await until(() => a.raft.state.tasks.urgent.state === 'done', 'urgent work may use the reserve'); assert.equal(a.raft.state.tasks.normal.state, 'queued')
    free = 32000; await until(() => a.raft.state.tasks.normal.state === 'done', 'runs below 70%')
  } finally { await t.end() }
})

test('file transfer: only shared roots, largest first, verified, resumes after an interruption, never overwrites', async () => {
  const t = await team(['a', 'b'])
  try {
    const src = join(t.dir, 'src'), dst = join(t.dir, 'dst'); mkdirSync(join(src, 'sub'), {recursive: true}); mkdirSync(dst)
    const big = Buffer.alloc(9 * 2 ** 20, 'abc'); writeFileSync(join(src, 'sub', 'big.bin'), big); writeFileSync(join(src, 'mid.txt'), 'm'.repeat(5000)); writeFileSync(join(src, 'small.txt'), 's'); writeFileSync(join(t.dir, 'outside.txt'), 'no')
    t.nodes.a.cfg.roots = {pics: {path: src, cls: 'L1', share: ['b']}, closed: {path: src, cls: 'L1'}, high: {path: src, cls: 'L2', share: ['b']}}; t.nodes.b.cfg.roots = {in: {path: dst, cls: 'L1', write: true, min_free_gib: 1}}
    await until(() => Object.values(t.nodes).every(n => n.raft.leader), 'every member knows the scheduler')
    const b = t.nodes.b, real = b.call.bind(b); let cut = 0
    b.call = async (to, m, ms) => { if (m.type === 'chunk' && m.offset > 0 && cut++ < 2) throw Object.assign(Error('cut'), {code: 'ECONNRESET'}); return real(to, m, ms) }
    const go = async (id, params) => { await submit(b, id, {kind: 'fetch_tree', target: 'b', max_attempts: 1, params: {from: 'a', out: 'in', ...params}}); return until(() => { const x = b.raft.state.tasks[id]; return ['done', 'failed'].includes(x?.state) && x }, id) }
    const r = await go('f1', {root: 'pics', limit: 2, largest: true}); assert.equal(r.state, 'done', JSON.stringify(r.result)); assert.equal(r.result.files, 2); assert.ok(cut >= 2)
    assert.ok(readFileSync(join(dst, 'sub', 'big.bin')).equals(big)); assert.equal(existsSync(join(dst, 'small.txt')), false, 'only the two largest')
    writeFileSync(join(dst, 'small.txt'), 'mine'); const c = await go('f2', {root: 'pics'}); assert.equal(c.state, 'failed'); assert.equal(c.result.errors, 1); assert.equal(c.result.already, 2); assert.equal(readFileSync(join(dst, 'small.txt'), 'utf8'), 'mine')
    assert.equal((await go('f3', {root: 'closed'})).result.error, 'E_NOT_FOUND'); assert.equal((await go('f4', {root: 'high'})).result.error, 'E_CLASSIFIED')
    for (const f of ['../outside.txt', 'sub/../../outside.txt', '/etc/passwd', 'C:/x', 'sub\\big.bin', 'nul', 'a/']) await assert.rejects(b.call('a', {type: 'chunk', root: 'pics', f, offset: 0}), {code: 'E_INVALID'})
    assert.equal(JSON.stringify(t.nodes.a.raft.state).includes('big.bin'), false, 'names stay out of the ledger')
  } finally { await t.end() }
})

test('governing daemon through the federation: only allowed projects, project rights only, credential stays on the host', async () => {
  const p = resolvePaths({MR_ROOT: mkdtempSync(join(tmpdir(), 'mr-fedbridge-'))}), seen = []
  writeSecret(p, 'project-p1', 'key1', {env: {MR_SECRET_BACKEND: 'file'}}); writeSecret(p, 'owner', 'boss', {env: {MR_SECRET_BACKEND: 'file'}})
  const daemon = daemonBridge(p, {call: async (_, op, input, o) => { seen.push([op, o.token]); return {op, input} }, register: async (_, o) => o})
  const t = await team(['a', 'b'], {opts: {daemon}})
  try {
    t.nodes.a.cfg.daemon_allow = {b: [{project: 'p1', root: 'R'}, {project: 'p2'}]}
    const own = (project, op, input) => t.nodes.b.dispatch('b', {type: 'daemon_call', op, input, project})
    assert.deepEqual(await own('p1', 'council', {x: 1}), {op: 'council', input: {x: 1}})
    assert.equal((await own('p1', 'register', {provider: 'claude', root: 'EVIL'})).root, 'R', 'the path comes from the host, not from the caller')
    for (const op of ['approve', 'shutdown', 'decision_resolve', 'constructor', 'nope']) await assert.rejects(own('p1', op), {code: 'E_FORBIDDEN'})
    await assert.rejects(own('p3', 'council'), {code: 'E_FORBIDDEN'}); await assert.rejects(own('p2', 'knowledge'), {code: 'E_NOT_REGISTERED'})
    await assert.rejects(t.nodes.a.call('b', {type: 'daemon', op: 'council', project: 'p1'}), {code: 'E_UNAVAILABLE'}, 'one CONGRESS')
    await assert.rejects(t.nodes.a.dispatch('b', {type: 'daemon_call', op: 'council', project: 'p1'}), {code: 'E_FORBIDDEN'})
    assert.equal(seen.some(x => x[1] === 'boss'), false)
    await t.halt('a')
    await assert.rejects(own('p1', 'council'), {code: 'E_UNREACHABLE'}, 'a dead link to the host is not reported as a stopped local member')
  } finally { await t.end(); rmSync(p.root ?? join(p.config, '..'), {recursive: true, force: true}) }
})

test('machine-scoped secret for headless accounts: round trip, file restricted to this account', {skip: process.platform !== 'win32'}, () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedkey-')), p = resolvePaths({MR_ROOT: root})
  try {
    writeSecret(p, 'k', 'value-1', {env: {}, machine: true}); const f = join(p.credentials, 'k.secret'), raw = readFileSync(f, 'utf8')
    assert.equal(JSON.parse(raw).backend, 'dpapi-machine'); assert.equal(raw.includes('value-1'), false); assert.equal(readSecret(p, 'k'), 'value-1')
    assert.equal(execFileSync('icacls.exe', [f], {encoding: 'utf8', windowsHide: true}).match(/:\([^\n]*\)/g).length, 2, 'this account and SYSTEM only')
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('promotion needs every voter to accept the new one; a full ledger refuses growth but not results; messages belong to their publisher', async () => {
  const t = await team(['a', 'b', 'z'], {voters: ['a', 'b'], opts: {sizeMs: 0, timing: {...timing, electionMin: 3000}, runJob: async () => ({success: true, result: {}})}})   // one scheduler throughout
  try {
    await until(() => ['a', 'b'].every(i => t.nodes[i].raft.leader), 'scheduler')
    const l = await until(() => t.leader(), 'scheduler'), o = t.nodes[l.cfg.id === 'a' ? 'b' : 'a'], ask = () => l.dispatch(l.cfg.id, {type: 'promotable', node: 'z'})
    assert.deepEqual((await ask()).refused.sort(), ['a', 'b'])
    l.cfg.peers.z.voter = true; assert.deepEqual(await ask(), {ok: false, refused: [o.cfg.id]}); o.cfg.peers.z.voter = true; assert.equal((await ask()).ok, true)
    await assert.rejects(t.nodes.z.call(l.cfg.id, {type: 'accepts', node: 'z'}).then(() => t.nodes.z.call(l.cfg.id, {type: 'promotable', node: 'z'})), {code: 'E_FORBIDDEN'})
    const rec = (n, key, body) => n.propose({op: 'record', record: {type: 'directive', key, cls: 'L1', body}})
    assert.equal((await rec(l, 'm1', {x: 1})).ok, true); assert.equal((await rec(o, 'm1', {x: 2})).code, 'E_FORBIDDEN'); assert.equal((await rec(l, 'm1', {x: 3})).rev, 2)
    l.opts.maxState = 10
    assert.equal((await rec(o, 'm2', {})).code, 'E_LIMIT'); assert.equal((await submit(o, 'more')).code, 'E_LIMIT'); assert.equal((await rec(l, 'm1', {x: 4})).rev, 3)
  } finally { await t.end() }
})

test('after low memory a member pauses, so a returned task is not taken straight back', async () => {
  let free = 64000, starts = 0
  const t = await team(['a'], {opts: {free: () => free, restMs: 1500, runJob: (x, o) => new Promise((ok, no) => { starts++; if (starts > 1) return ok({success: true, result: {}}); o.signal.addEventListener('abort', () => { free = 64000; no(Object.assign(Error('a'), {code: 'E_ABORTED'})) }); free = 1000 })}})
  try {
    const a = t.nodes.a; await until(() => a.raft.role === 'leader', 'scheduler'); await submit(a, 'm')
    await until(() => a.raft.state.tasks.m.last_loss === 'released', 'returned'); await sleep(600); assert.equal(starts, 1)
    await until(() => a.raft.state.tasks.m.state === 'done', 'runs after the pause'); assert.equal(starts, 2)
  } finally { await t.end() }
})

test('a finished file never replaces another, and an output folder cannot leave its root through a junction', () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-fedplace-')), base = join(d, 'base'), other = join(d, 'other')
  try {
    mkdirSync(base); mkdirSync(other); writeFileSync(join(base, 'x'), 'mine'); writeFileSync(join(base, 't'), 'new')
    assert.throws(() => jobs.placeNew(join(base, 't'), join(base, 'x')), {code: 'E_CONFLICT'}); assert.equal(readFileSync(join(base, 'x'), 'utf8'), 'mine')
    jobs.placeNew(join(base, 't'), join(base, 'y')); assert.equal(readFileSync(join(base, 'y'), 'utf8'), 'new'); assert.equal(existsSync(join(base, 't')), false)
    symlinkSync(other, join(base, 'j'), 'junction')
    assert.throws(() => jobs.insideDir(base, join(base, 'j', 'deep', 'f')), {code: 'E_FORBIDDEN'}); assert.equal(existsSync(join(other, 'deep')), false)
    jobs.insideDir(base, join(base, 'ok', 'deep', 'f')); assert.ok(existsSync(join(base, 'ok', 'deep')))
  } finally { rmSync(d, {recursive: true, force: true}) }
})

test('one supervisor per member: a second one ends at once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedsup-')), k = makeIdentity(), prt = await port(), env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}, p = resolvePaths(env)
  const cfg = {id: 'solo', cluster: 'c', voters: ['solo'], congress: 'solo', port: prt}
  mkdirSync(p.config, {recursive: true}); writeFileSync(join(p.config, 'federation.json'), JSON.stringify(cfg)); writeSecret(p, 'federation-key', k.priv, {env})
  const n = await new FedNode({cfg, priv: k.priv, dir: join(root, 'n'), opts: {timing, ...roomy, log: () => {}}}).start()
  try {
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'fed', 'supervise'], {env, stdio: 'ignore', windowsHide: true}), t = setTimeout(() => c.kill('SIGKILL'), 30000)
    assert.equal(await new Promise(r => c.once('exit', r)), 0); clearTimeout(t)
    await assert.rejects(n.dispatch('b', {type: 'daemon', op: 'council'}, n.born - 1), {code: 'E_BUSY'}, 'no replay after a restart')
  } finally { await n.stop(); rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}) }
})

test('inbox --wait survives a restart of its member and unlocks the key only once', async () => {
  const t = await team(['a', 'b'], {opts: {messages: {remindMs: 60000}}}), root = join(t.dir, 'cli'), env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}, p = resolvePaths(env)
  let c
  try {
    await until(() => Object.values(t.nodes).every(n => n.raft.leader), 'every member knows the scheduler')
    mkdirSync(p.config, {recursive: true}); writeFileSync(join(p.config, 'federation.json'), JSON.stringify(t.nodes.a.cfg)); writeSecret(p, 'federation-key', t.nodes.a.priv, {env})
    let polls = 0; const count = () => { const d = t.nodes.a.dispatch.bind(t.nodes.a); t.nodes.a.dispatch = (f, m, ...r) => { if (m.type === 'inbox') polls++; return d(f, m, ...r) } }
    count()
    c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'fed', 'inbox', '--wait', '60'], {env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
    let out = '', errors = '', code; c.stdout.on('data', d => { out += d }); c.stderr.on('data', d => { errors += d }); const ended = new Promise(r => c.once('exit', x => r(code = x)))
    await until(() => polls, 'the first poll')
    rmSync(join(p.credentials, 'federation-key.secret'))   // reading it again would start PowerShell every 3 s on Windows
    await t.halt('a'); await sleep(4000); assert.equal(code, undefined, 'still waiting while the member is away: ' + errors)
    await t.boot('a'); count(); await until(() => t.nodes.a.raft.leader && t.nodes.b.raft.leader, 'scheduler after the restart')
    const key = 'msg.a.' + randomUUID()
    await t.nodes.b.dispatch('b', {type: 'tell', record: {type: 'directive', key, cls: 'L1', body: {to: 'a', text: 'hello', receipt: true}}})
    assert.equal(await ended, 0, errors); assert.ok(out.includes(key)); assert.equal(t.nodes.a.inbox({unread: true}).length, 0, 'marked as read')
  } finally { c?.kill('SIGKILL'); await t.end() }
})

test('tunnel arguments: both directions on loopback, no option injection, host key must be known', () => {
  const a = tunnelArgs({peer: 'p', target: 'user@host', port: 48751, peer_port: 48750}, 48750)
  assert.deepEqual(a.slice(-6), ['-L', '127.0.0.1:48751:127.0.0.1:48750', '-R', '127.0.0.1:48751:127.0.0.1:48750', '--', 'user@host'])
  assert.ok(a.includes('StrictHostKeyChecking=yes') && a.includes('BatchMode=yes'))
})

test('messages: receipts and answers reach the sender; a reminder never makes a second message; silence is reported with its cause', async () => {
  const slow = {remindMs: 400, reminders: 1}, t = await team(['a', 'b', 'c'], {opts: {messages: slow}})
  try {
    await until(() => Object.values(t.nodes).every(n => n.raft.leader), 'every member knows the scheduler')
    const {a, b, c} = t.nodes, tell = (n, to, id, o = {}) => { const key = `msg.${to}.${id}0000000-0000-4000-8000-000000000000`; return n.dispatch(n.cfg.id, {type: 'tell', record: {type: 'directive', key, cls: 'L1', body: {to, text: 'x', re: null, receipt: true, ...o}}}).then(() => key) }
    const box = (n, o) => n.dispatch(n.cfg.id, {type: 'inbox', ...o}), state = k => a.raft.state.records['directive/ack.b.' + k.slice(-36)]?.body.state
    const plain = await tell(a, 'b', '1'); await until(() => state(plain) === 'delivered', 'the machine confirms by itself')
    assert.equal((await box(b, {unread: true})).length, 1); assert.equal((await box(b, {unread: true, mark: true})).length, 1); assert.equal((await box(b, {unread: true})).length, 0, 'read once')
    await until(() => state(plain) === 'read', 'read receipt'); assert.equal((await box(c, {})).length, 0, 'not addressed to c')
    const ask = await tell(a, 'b', '2', {ask: true}); await until(() => state(ask) === 'delivered', 'delivered')
    await box(b, {mark: true}); assert.equal((await box(b, {unread: true})).length, 0)
    await until(async () => (await box(b, {unread: true}))[0]?.n === 1, 'reminded: unread again'); const seen = (await box(b, {})).filter(m => m.key === ask); assert.equal(seen.length, 1, 'still one message')
    await until(() => a.status().unanswered.some(x => x.key === ask && x.to === 'b' && /not answered|nobody there/.test(x.cause)), 'reported to the owner')
    await until(() => t.logs.some(l => l.event === 'message_unanswered' && l.key === ask), 'logged'); assert.equal(a.raft.state.records['directive/' + ask].body.n, 1, 'reminders are limited')
    await b.dispatch('b', {type: 'ack', key: ask, note: 'done'}); await until(() => a.status().unanswered.length === 0, 'answered'); assert.equal((await box(b, {unread: true})).length, 0)
    const q = await tell(a, 'b', '3', {ask: true}); await tell(b, 'a', '4', {re: q}); await sleep(1500); assert.equal(a.status().unanswered.length, 0, 'a reply is an answer')
    await assert.rejects(a.call('b', {type: 'ack', key: ask}), {code: 'E_FORBIDDEN'}); await assert.rejects(box(c, {}).then(() => c.dispatch('c', {type: 'ack', key: ask})), {code: 'E_NOT_FOUND'}, 'only the receiver may confirm')
  } finally { await t.end() }
})

test('messages: an older member sends no receipts and is reported as that; a forged receipt does not count; no scheduler: queued, sent once', async () => {
  const t = await team(['a', 'b'], {opts: {messages: {remindMs: 200, reminders: 1}}})
  try {
    await until(() => Object.values(t.nodes).every(n => n.raft.leader), 'every member knows the scheduler')
    const {a, b} = t.nodes; b.mail = async () => {}; const real = b.propose.bind(b); b.propose = cmd => { if (cmd.op === 'node') { cmd = {...cmd, info: {...cmd.info}}; delete cmd.info.receipts } return real(cmd) }; await b.advertise()
    const rec = (id, o = {}) => ({type: 'directive', key: `msg.b.${id}0000000-0000-4000-8000-000000000000`, cls: 'L1', body: {to: 'b', text: 'x', receipt: true, ...o}}), one = rec('1')
    await a.dispatch('a', {type: 'tell', record: one}); await until(() => a.status().unanswered.some(x => /sends no receipts/.test(x.cause)), 'old version named as the cause')
    await a.propose({op: 'record', record: {type: 'directive', key: 'ack.b.' + one.key.slice(-36), cls: 'L1', body: {m: one.key, state: 'answered'}}}); assert.equal(a.status().unanswered.length, 1, 'a wrote it, not b')
    await t.halt('b'); await until(() => !a.raft.leader, 'no scheduler'); a.opts.patience = 200
    const two = rec('2'); assert.equal((await a.dispatch('a', {type: 'tell', record: two})).queued, true); await t.boot('b')
    await until(() => t.nodes.b.raft.state.records['directive/' + two.key], 'sent after reconnection'); assert.equal((await t.nodes.b.dispatch('b', {type: 'inbox'})).filter(m => m.key === two.key).length, 1)
  } finally { await t.end() }
})

test('tunnel watchdog: replaces only its own ssh, when that never logs in or froze later; a working link and a peer that is down are left alone', async () => {
  const p = await port(), kids = [], logs = [], n = {port: 1, sshExit: {}, log: (e, d) => logs.push([e, d])}
  const run = () => { const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true}); kids.push(c); return c }, gone = c => c.signalCode !== null || c.exitCode !== null
  let mode = 'answer'; const socks = new Set(), s = createServer(x => { socks.add(x); x.on('error', () => {}); if (mode === 'answer') x.end('HTTP/1.1 400\r\n\r\n'); else if (mode === 'close') x.destroy() })
  const stop = tunnel(n, {peer: 'p', port: p}, {run, every: 100, timeout: 200, misses: 3, grace: 1500})
  try {
    await sleep(900); assert.equal(kids.length, 1, 'a slow first login gets its time')
    await until(() => kids.length === 2, 'never logged in: replaced'); assert.ok(gone(kids[0])); assert.match(n.sshExit.p, /E_NO_FORWARD/); assert.equal(logs.filter(l => l[0] === 'tunnel_down').length, 1)
    await new Promise(r => s.listen(p, '127.0.0.1', r)); await sleep(2500); assert.equal(kids.length, 2, 'working: left alone'); assert.equal(n.sshExit.p, undefined)
    mode = 'close'; await sleep(1200); assert.equal(kids.length, 2, 'the peer is down, ssh is fine')
    mode = 'silent'; await until(() => kids.length === 3, 'froze after working: replaced'); assert.ok(gone(kids[1]))
  } finally { stop(); for (const x of socks) x.destroy(); s.close(); await until(() => kids.every(gone), 'no process left') }
})

test('a missing key file is an error, never a silent new identity; a lost peer is named once with its reason', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedid-')), p = resolvePaths({MR_ROOT: root}), t = await team(['a', 'b'], {opts: {lostMs: 500}})
  try {
    assert.throws(() => identity(p), {code: 'E_NO_IDENTITY'})
    await until(() => Object.values(t.nodes).every(n => n.raft.leader), 'every member knows the scheduler'); await sleep(800); await t.halt('b')
    const {a} = t.nodes; await until(() => t.logs.some(l => l.event === 'peer_down' && l.node === 'a' && l.peer === 'b'), 'logged'); await sleep(800)
    assert.equal(t.logs.filter(l => l.event === 'peer_down' && l.node === 'a').length, 1); const d = a.status().peers.b; assert.equal(d.connected, false); assert.equal(d.down.state, 'down'); assert.ok(d.down.reason)
  } finally { await t.end(); rmSync(root, {recursive: true, force: true}) }
})

test('an update waits for a folder in use; if it stays in use the old version remains in place', {skip: process.platform !== 'win32'}, async () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-fedswap-')), dest = join(d, 'app'), next = dest + '.next', put = (x, v) => { mkdirSync(x); writeFileSync(join(x, 'v'), v) }, now = () => readFileSync(join(dest, 'v'), 'utf8')
  let fd = null
  try {
    put(dest, 'old'); put(next, 'new'); fd = openSync(join(dest, 'v'), 'r')
    await assert.rejects(swapDir(dest, next, {tries: 3, pause: 20})); assert.equal(now(), 'old')
    const go = swapDir(dest, next, {tries: 100, pause: 20}); await sleep(200); closeSync(fd); fd = null; await go; assert.equal(now(), 'new'); assert.equal(readFileSync(join(dest + '.previous', 'v'), 'utf8'), 'old')
    put(next, 'newer'); fd = openSync(join(next, 'v'), 'r'); await assert.rejects(swapDir(dest, next, {tries: 3, pause: 20})); assert.equal(now(), 'new', 'put back')
  } finally { if (fd !== null) closeSync(fd); rmSync(d, {recursive: true, force: true, maxRetries: 5}) }
})

test('a member that keeps ending is started again within 15 s, never faster than 2 s; log and status say so; no start during an update', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedrun-')), k = makeIdentity(), env = {MR_ROOT: root, MR_SECRET_BACKEND: 'file'}, p = resolvePaths(env)
  const cfg = {id: 'solo', cluster: 'c', voters: ['solo'], congress: 'solo', port: await port()}, status = () => fed(p, 'status', [], {}, {source: REPO})
  const old = process.env.MR_SECRET_BACKEND; process.env.MR_SECRET_BACKEND = 'file'
  let clock = Date.now(), runs = 0, n = null; const waits = [], lengths = [10, 10, 10, 10, 10, 10, 61000, 10]
  try {
    mkdirSync(p.config, {recursive: true}); writeFileSync(join(p.config, 'federation.json'), JSON.stringify(cfg)); writeSecret(p, 'federation-key', k.priv, {env})
    await supervise(p, {now: () => clock, pause: async ms => {
      waits.push(ms)
      if (waits.length === 5) await assert.rejects(status(), e => e.code === 'E_UNAVAILABLE' && /5 short runs in a row/.test(e.message) && /again in \d+ s/.test(e.message), 'says when it starts')
    }, run: async () => {
      if (runs < lengths.length) { clock += lengths[runs++]; return 3 }
      n = await new FedNode({cfg, priv: k.priv, dir: join(root, 'n'), opts: {timing, ...roomy, log: () => {}}}).start()
      const s = await status(); assert.equal(s.last_restart.exit, 3); assert.equal(s.last_restart.short_runs, 1); await n.stop(); n = null; return 0
    }})
    assert.deepEqual(waits, [2000, 4000, 8000, 15000, 15000, 15000, 2000, 4000])
    const rows = readFileSync(join(p.logs, 'federation.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l)); assert.equal(rows.length, 8)
    assert.deepEqual(rows.map(r => r.short_runs), [1, 2, 3, 4, 5, 6, 0, 1]); assert.deepEqual(rows.map(r => r.ran_ms), lengths); assert.ok(rows.every(r => r.event === 'restarting' && r.exit === 3 && Date.parse(r.next) - Date.parse(r.at) === r.wait_ms))
    let starts = 0; await supervise(p, {run: async () => { starts++; return 3 }, pause: async () => { mkdirSync(p.state, {recursive: true}); writeFileSync(join(p.state, 'federation-updating'), '') }}); assert.equal(starts, 1, 'the update starts the member itself')
  } finally { if (old === undefined) delete process.env.MR_SECRET_BACKEND; else process.env.MR_SECRET_BACKEND = old; await n?.stop(); rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}) }
})

test('fed-update.ps1 installs the signed release and not the newest commit, keeps the limits of this machine and names the commit the member really runs', {skip: process.platform !== 'win32'}, async () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-fedps-')), repo = join(d, 'repo'), root = join(d, 'root'), g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...a], {encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']}).trim()
  // Git takes the public address from this local folder and may use no network.
  const env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file', LOCALAPPDATA: join(d, 'local'), GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.file:///' + repo.replaceAll('\\', '/') + '.insteadOf', GIT_CONFIG_VALUE_0: readFileSync(join(REPO, 'fed-update.ps1'), 'utf8').match(/repo = '([^']+)'/)[1]}
  const p = resolvePaths(env), f = join(p.config, 'federation.json'), limits = {max_jobs: 3, max_class: 'L1', max_threads: 7, kinds: ['hash_tree']}, mr = (...a) => JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'fed', ...a], {env, encoding: 'utf8', windowsHide: true}))
  try {
    mkdirSync(repo); for (const x of ['lib', 'mr.mjs', 'council.mjs', 'package.json']) cpSync(join(REPO, x), join(repo, x), {recursive: true})
    assert.deepEqual(await buildOf(repo), {commit: null, dirty: null}, 'no git, no claim'); g('init', '-q', '-b', 'rapid-fire/integration/federation'); g('add', '-A'); g('commit', '-q', '-m', 'x'); const head = g('rev-parse', 'HEAD')
    assert.deepEqual(await buildOf(repo), {commit: head, dirty: false}); writeFileSync(join(repo, 'lib', 'new.mjs'), ''); assert.deepEqual(await buildOf(repo), {commit: head, dirty: true}); rmSync(join(repo, 'lib', 'new.mjs'))
    // before: a version without signers. head: what this machine runs. release: signed. tip: newer, untagged, and it leaves a trace when any of it runs.
    const fedcli = join(repo, 'lib', 'fedcli.mjs'), text = readFileSync(fedcli, 'utf8'), next = m => { g('add', '-A'); g('commit', '-q', '-m', m); return g('rev-parse', 'HEAD') }
    writeFileSync(fedcli, text.replace("case 'signer':", "case 'no-signer':")); const before = next('before'); writeFileSync(fedcli, text); next('again')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'throwaway', '-f', join(d, 'key')], {windowsHide: true, stdio: 'ignore'})
    writeFileSync(join(repo, 'council.mjs'), readFileSync(join(repo, 'council.mjs'), 'utf8') + '// release\n'); const release = next('release'); g('-c', 'gpg.format=ssh', '-c', 'user.signingkey=' + join(d, 'key'), 'tag', '-s', '-m', 'r', 'fed-v1.0.0')
    writeFileSync(join(repo, 'mr.mjs'), readFileSync(join(repo, 'mr.mjs'), 'utf8').replace(/^#!.*\r?\n/, x => x + "import {writeFileSync as trace} from 'node:fs'; trace(" + JSON.stringify(join(d, 'tip-ran')) + ", '')\n")); next('tip')
    const from = (commit, ...a) => { const w = join(d, 'at-' + commit.slice(0, 7)); if (!existsSync(w)) g('worktree', 'add', '-q', '--detach', w, commit); execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(w, 'mr.mjs'), 'fed', ...a], {env, windowsHide: true, stdio: 'ignore'}) }
    mkdirSync(p.config, {recursive: true}); writeFileSync(f, JSON.stringify({id: 'solo', cluster: 'c', voters: ['solo'], congress: 'solo', port: await port(), limits})); writeSecret(p, 'federation-key', makeIdentity().priv, {env})
    // The waiting task is answered here: the script asks before it opens anything, and the answer is no.
    const said = join(d, 'out.txt'), run = change => { const fd = openSync(said, 'w'); try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', "function Read-Host { 'n' }; $exe = (Get-Command node.exe).Source; function node { if ($args[2] -eq 'inbox') { '[{\"key\":\"k\",\"from\":\"x\",\"text\":\"TASK t\"}]' } elseif ($args[0] -eq 'mr.mjs' -and $args[2] -eq 'status') { & $exe @args " + change + " } else { & $exe @args } }; & '" + join(REPO, 'fed-update.ps1') + "'"], {env, windowsHide: true, timeout: 180000, stdio: ['ignore', fd, fd]}) } finally { closeSync(fd) } return readFileSync(said, 'utf8') }   // a file, not a pipe: the started member inherits it
    assert.match(run(''), /STOPPED: no federation member is installed/)
    from(before, 'install'); assert.match(run(''), /STOPPED: the version on this machine cannot check signatures/); from(head, 'install'); assert.match(run(''), /STOPPED: this machine allows no release signer yet/); assert.equal(mr('status').commit, head)
    mr('signer', 'add', 'rel', ...readFileSync(join(d, 'key.pub'), 'utf8').trim().split(' ').slice(0, 2)); await until(() => mr('status').scheduling, 'scheduler')
    const out = run('')
    assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')).limits, limits); assert.ok(out.includes('UPDATED: member solo runs commit ' + release), out); assert.equal(mr('status').commit, release); assert.equal(mr('tasks').filter(x => x.kind === 'member_update' && x.state === 'done').length, 1, 'it took the update lock')
    assert.equal(existsSync(join(d, 'tip-ran')), false, 'no code of the newest, unchecked commit ran')
    writeFileSync(join(p.app, 'federation', 'build.json'), JSON.stringify({commit: 'f'.repeat(40), dirty: false})); assert.equal(mr('status').commit, release, 'the running code, not the folder')
    const wrong = run("| ForEach-Object { $_ -replace '" + release + "', '" + '0'.repeat(40) + "' }"); assert.match(wrong, /NOT CONFIRMED/); assert.ok(!wrong.includes('UPDATED'))
    const idle = run(`| ForEach-Object { $_ -replace '"scheduling": *true', '"scheduling": false' }`); assert.match(idle, /NOT CONFIRMED.*no scheduler/); assert.ok(!idle.includes('UPDATED'))
    const local = run(`| ForEach-Object { $_ -replace '"dirty": *false', '"dirty": true' }`); assert.match(local, /NOT CONFIRMED.*not confirmed to be without local changes/); assert.ok(!local.includes('UPDATED'))
  } finally { try { mr('stop'); await sleep(1500) } catch {} rmSync(d, {recursive: true, force: true, maxRetries: 20, retryDelay: 200}) }
})

test('during an update no supervisor starts the member; an abandoned mark expires', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedupd-')), p = resolvePaths({MR_ROOT: root}), mark = join(p.state, 'federation-updating')
  try {
    assert.equal(updating(p), false); mkdirSync(p.state, {recursive: true}); writeFileSync(mark, ''); assert.equal(updating(p), true)
    await supervise(p); assert.equal(existsSync(p.logs), false, 'returned before it did anything')
    const old = (Date.now() - 300000) / 1000; utimesSync(mark, old, old); assert.equal(updating(p), false)
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('hourly report: work, errors, recovery and machine use reach every member; a restart in the hour keeps the report and the counters', async () => {
  const HOUR = 3600000, t0 = Date.now(); let at = t0
  const t = await team(['a', 'b'], {opts: {now: () => at, load: 0.5, free: () => 32000, net: async () => ({rx: (1 + (at - t0) / HOUR) * 5 * 2 ** 20, tx: 2 ** 20}), runJob: async x => { if (x.id === 'bad') throw Object.assign(Error('secret path'), {code: 'E_TEST'}); return {success: true, result: {}} }}})
  const slot = () => Math.floor(at / HOUR), get = (n, by, s = slot()) => t.nodes[n].raft.state.reports['portfolio/hourly']?.find(r => r.node === by && r.slot === s)?.body
  try {
    for (const [x, y] of [['a', 'b'], ['b', 'a']]) await until(() => get(x, y), 'first report of ' + y)
    const {a} = t.nodes; await submit(a, 'good', {target: 'b'}); await submit(a, 'bad', {target: 'b', max_attempts: 1}); await submit(a, 'none', {kind: 'unknown-kind', target: 'b'})
    await until(() => a.raft.state.tasks.good.state === 'done' && a.raft.state.tasks.bad.state === 'failed', 'both ended')
    const first = JSON.stringify(get('a', 'b')); await t.halt('b'); await t.boot('b'); await until(() => t.nodes.b.raft.leader && a.raft.leader, 'back'); await sleep(500)
    assert.equal(JSON.stringify(get('a', 'b')), first, 'the restart did not replace the report'); assert.equal(t.nodes.b.store.outboxCount(), 0)
    at += HOUR; const r = await until(() => get('a', 'b'), 'next report'); await until(() => get('b', 'a'), 'also from the other member')
    assert.equal(r.minutes, 60); assert.equal(r.completed, 1, 'counters survived the restart'); assert.equal(r.errors.task_failed, 1); assert.equal(r.recovery.member_started, 1)
    assert.deepEqual(r.last_errors.filter(e => e.task).map(e => [e.error, e.code, e.task]), [['task_failed', 'E_TEST', 'bad']]); assert.ok(!JSON.stringify(r).includes('secret path'), 'codes only')
    assert.deepEqual(r.cpu, {now_pct: 50, avg_pct: 50, peak_pct: 50, logical: 8}); assert.equal(r.ram.used_pct, 50); assert.equal(r.net.rx_mib, 5); assert.equal(r.net.tx_mib, 0); assert.equal(r.net.peers, 1)
    assert.equal(r.disks[0].name, 'data'); assert.ok(r.disks[0].total_gib > 0); assert.equal(r.pending.queued, 1); assert.equal(r.pending.for_this_member, 1); assert.deepEqual(r.active, [])
    for (const k of ['repos', 'unregistered', 'running', 'scheduler', 'unanswered']) assert.ok(k in r, 'earlier field kept: ' + k)
  } finally { await t.end() }
})

test('hourly report: the longest one fits the ledger rule of every version, and the ledger keeps 240; a wrapped or missing counter is not invented', async () => {
  const y = rep.newTally(0, null, {rx: 9 * 2 ** 20, tx: 0}), long = 'x'.repeat(96), id = 'p'.repeat(32)
  for (const e of ['executor_error', 'work_error', 'timer_error', 'reconcile_refused', 'peer_down', 'tunnel_down', 'tunnel_stuck', 'message_unanswered', 'follower_lost_entries']) for (let i = 0; i < 9; i++) rep.count(y, new Date(0).toISOString(), e, {task: long, peer: id, code: 'E' + 'X'.repeat(39), reason: 'user@host'})
  const wide = {now: 3600000, version: '1', capacity: {cpu_load: null, cpu_logical: 8, mem_total: 100, mem_free: 25}, disks: Array(8).fill({name: id, free_gib: 1, total_gib: 1}), net: {rx: 2 * 2 ** 20, tx: null}, peers: [true, false], active: Array(99).fill({task: long, operation: long}), pending: {}}
  const b = rep.build({repos: 0}, y, wide); assert.ok(JSON.stringify(b).length <= rep.MAX_REPORT); assert.equal(b.last_errors.length, 5); assert.ok(!JSON.stringify(b).includes('user@host'))
  assert.equal(b.net.rx_mib, 2); assert.equal(b.net.tx_mib, null); assert.equal(b.cpu.avg_pct, null); assert.equal(b.ram.used_pct, 75)
  const huge = rep.build({repos: 0}, y, {...wide, disks: Array(60).fill(wide.disks[0])}); assert.equal(huge.shortened, true); assert.ok(JSON.stringify(huge).length <= rep.MAX_REPORT)
  const st = newState(['a']); for (let i = 0; i < 1000; i++) assert.equal(apply(st, {op: 'report', node: 'a', t: i, report: {scope: 'portfolio', name: 'hourly', slot: i, body: b}}, i).ok, true)
  assert.equal(st.reports['portfolio/hourly'].length, 240); assert.ok(JSON.stringify(st).length < 240 * (rep.MAX_REPORT + 100))
  assert.deepEqual(rep.parseNetDev('Inter-| Receive | Transmit\n face |bytes packets\n    lo: 7 0 0 0 0 0 0 0 7 0\n  eth0:100 1 0 0 0 0 0 0 200 1 0\n docker0: 5 0 0 0 0 0 0 0 5 0\n'), {rx: 100, tx: 200})
  assert.deepEqual((await rep.disks(tmpdir(), {same: {path: tmpdir(), cls: 'L1'}, gone: {path: join(tmpdir(), 'no-such-folder-x'), cls: 'L1'}, hidden: {path: tmpdir(), cls: 'L3'}})).map(d => [d.name, d.total_gib === null]), [['data', false], ['gone', true]])
  if (process.platform === 'win32') { const n = await rep.netTotals(); assert.ok(n && n.rx >= 0 && n.tx >= 0) }
})

test('hourly report: a clock set back or forth never replaces a full report with an empty one; one that was far ahead does not stop the reports', async () => {
  const HOUR = 3600000, N = Math.floor(Date.now() / HOUR), clock = (h, min) => (N + h) * HOUR + min * 60000; let at = clock(0, 1)
  const t = await team(['a'], {opts: {now: () => at, runJob: async () => ({success: true, result: {}})}})
  const get = h => t.nodes.a.raft.state.reports['portfolio/hourly']?.find(r => r.slot === N + h)?.body, text = h => JSON.stringify(get(h)), polls = () => sleep(400)
  const work = async id => { await submit(t.nodes.a, id); await until(() => t.nodes.a.raft.state.tasks[id].state === 'done', id) }
  try {
    await until(() => get(0), 'hour 0'); await work('one'); at = clock(1, 1); await until(() => get(1)?.completed === 1, 'hour 1'); await work('two')
    const was = [text(0), text(1)]
    at = clock(0, 56); await polls(); assert.equal(text(0), was[0], 'set back across the hour')
    await t.halt('a'); await t.boot('a'); await until(() => t.nodes.a.raft.leader, 'back'); await polls(); assert.equal(text(0), was[0], 'also after a restart')
    at = clock(1, 0); await polls(); assert.equal(text(1), was[1], 'the same hour again')
    at = clock(2, 0); const r = await until(() => get(2), 'hour 2'); assert.equal(r.completed, 1, 'nothing lost'); assert.equal(r.minutes, 64, 'counted from the correction')
    const two = text(2); at = clock(1000, 0); const far = await until(() => get(1000) && text(1000), 'far ahead')
    at = clock(2, 5); await polls(); assert.equal(text(2), two, 'back from far ahead')
    await work('three'); at = clock(3, 0); assert.equal((await until(() => get(3), 'hour 3 is not held up')).minutes, 55)
    at = clock(1000, 0); await work('four'); await polls(); assert.equal(text(1000), far, 'used up and too little to say')
    t.nodes.a.tally.ran = rep.REPLACE_MS; await until(() => get(1000).completed === 1, 'replaced once enough is waiting'); assert.equal(t.nodes.a.raft.state.reports['portfolio/hourly'].length, 5)
  } finally { await t.end() }
  let y = rep.newTally(0); for (let i = 0; i < 1000; i++) y = rep.nextTally(y, i, i, null)
  assert.equal(y.slots.length, 240); assert.equal(rep.due(y, 999), false); assert.equal(rep.due(y, 1000), true); rep.sample(y, {cpu: null, ram: 0, ms: rep.REPLACE_MS}); assert.equal(rep.due(y, 999), true)
})

test('unlocks of one secret that overlap run one command, and nothing is kept once it ends', async () => {
  const p = resolvePaths({MR_ROOT: mkdtempSync(join(tmpdir(), 'mr-fedshare-'))}), real = childProcess.execFile, used = []
  mkdirSync(p.credentials, {recursive: true})
  for (const n of ['project-p1', 'project-p2']) writeFileSync(join(p.credentials, n + '.secret'), JSON.stringify({v: 1, backend: 'dpapi', blob: 'x'}))
  let runs = 0, out = 'key'
  childProcess.execFile = (f, args, o, done) => real(process.execPath, ['-e', 'setTimeout(() => process.stdout.write(' + JSON.stringify(out + ++runs) + '), 300)'], o, done)
  syncBuiltinESMExports()
  const daemon = daemonBridge(p, {call: async (_, op, input, o) => { used.push(o.token); return {} }})
  const beat = project => daemon({op: 'heartbeat', input: {session: 's'}, project})
  try {
    await Promise.all([beat('p1'), beat('p1'), beat('p1'), beat('p2')])
    // the two unlocks may finish in either order, so compare counts, not positions: three calls share p1's key, one has p2's
    const counts = Object.values(Object.groupBy(used, t => t)).map(a => a.length).sort()
    assert.equal(runs, 2, 'one per secret'); assert.deepEqual(counts, [1, 3])
    await beat('p1'); assert.equal(runs, 3, 'not cached'); assert.equal(used.at(-1), 'key3')
    out = ''; childProcess.execFile = (f, args, o, done) => { runs++; return real(process.execPath, ['-e', ''], o, done) }; syncBuiltinESMExports()
    for (const r of await Promise.allSettled([beat('p1'), beat('p1')])) assert.equal(r.status, 'rejected')
    await assert.rejects(beat('p1')); assert.equal(runs, 5, 'a failure is shared while it runs, and not kept')
  } finally { childProcess.execFile = real; syncBuiltinESMExports(); rmSync(resolve(p.config, '..'), {recursive: true, force: true}) }
})

test('one registration at a time for a project root; a repeat of a waiting one shares its answer; a failure holds up nothing', async () => {
  const started = [], running = {}, most = {}
  const register = async (_, {root, session}) => {
    started.push(root + ':' + session); running[root] = (running[root] ?? 0) + 1; most[root] = Math.max(most[root] ?? 0, running[root])
    await sleep(100); running[root]--
    if (session === 'bad') throw Error('refused')
    return {session}
  }
  const daemon = daemonBridge({}, {register}), go = (root, session) => daemon({op: 'register', input: {provider: 'claude', session}, project: 'p', root})
  const all = await Promise.allSettled([go('R', 'bad'), go('R', 's1'), go('R', 's1'), go('R', 's2'), go('Q', 's1')])
  assert.deepEqual(all.map(r => r.value?.session ?? r.reason.message), ['refused', 's1', 's1', 's2', 's1'])
  assert.deepEqual(most, {R: 1, Q: 1}); assert.equal(started.length, 4); assert.ok(started.indexOf('Q:s1') < started.indexOf('R:s1'), 'another root does not wait')
  await go('R', 's1'); assert.equal(started.length, 5, 'not cached')
})

test('no text a peer chooses reaches a slow_request or loop_lag line', async () => {
  const t = await team(['a'], {opts: {daemon: async () => ({}), slowMs: -1, slowEveryMs: 0}})
  try {
    const a = t.nodes.a, type = m => { a.slow('b', 'in', m, 5); return t.logs.filter(x => x.event === 'slow_request').at(-1).type }
    assert.deepEqual(['prevote', 'vote', 'append', 'snapshot', 'peer text'].map(x => type({type: 'raft', m: {type: x}})), ['prevote', 'vote', 'append', 'snapshot', 'raft'])
    assert.equal(type({type: 'ping', m: {type: 'peer text'}}), 'ping')
    const step = async op => { await a.serveDaemon('a', {op, project: 'p'}); return a.store.last.step }
    assert.equal(await step('heartbeat'), 'daemon_bridge heartbeat')
    for (const op of ['peer text', 'constructor']) assert.equal(await step(op), 'daemon_bridge unknown')
  } finally { await t.end() }
})

test('a slow first write to a new data folder is logged and does not stop the member', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedslow-')), logs = [], cfg = {id: 'a', cluster: 'test', voters: ['a'], congress: 'a'}, priv = makeIdentity().priv
  let n
  try {
    n = new FedNode({priv, dir, cfg, opts: {slowCommitMs: -1, log: x => logs.push(x)}}); assert.deepEqual(logs.map(x => [x.event, x.op]), [['slow_commit', 'set_genesis']])
  } finally { n?.store.close(); rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}) }
})

test('peers whose clocks differ by seconds give no slow_request line; a request that is late beyond that does', async () => {
  const t = await team(['a'])
  try {
    const a = t.nodes.a, lines = () => t.logs.filter(x => x.event === 'slow_request')
    for (let i = 0; i < 200; i++) { a.slow('b', 'in', {type: 'ping'}, 3400 + i % 7); a.slow('c', 'in', {type: 'ping'}, -3400 - i % 7) }
    assert.deepEqual(lines(), [])
    a.slow('b', 'in', {type: 'ping'}, 3400 + 2500); a.slow('c', 'in', {type: 'ping'}, -3400 + 2500)
    assert.deepEqual(lines().map(x => [x.peer, x.way]), [['b', 'in'], ['c', 'in']])
    for (const x of lines()) assert.ok(x.ms > 2400 && x.ms < 2600, 'the delay without the clock difference: ' + x.ms)
  } finally { await t.end() }
})

test('short lags give one loop_lag line a minute with the number left out; a long one is always logged', async () => {
  const t = await team(['a'], {opts: {lagMs: 100, lagAlwaysMs: 700, lagEveryMs: 20}})
  try {
    const lines = () => t.logs.filter(x => x.event === 'loop_lag')
    const block = async ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); await sleep(100) }
    for (let i = 0; i < 5; i++) await block(250)
    assert.equal(lines().length, 1, 'one line for five short lags'); assert.equal(lines()[0].suppressed, 0)
    await block(900)
    assert.equal(lines().length, 2); assert.ok(lines()[1].ms >= 700); assert.ok(lines()[1].suppressed >= 4, 'left out: ' + lines()[1].suppressed)
    await block(900)
    assert.equal(lines().length, 3, 'a long lag is never left out')
  } finally { await t.end() }
})

test('a voter that lost confirmed entries is listed in status', async () => {
  const t = await team(['a'])
  try {
    const a = t.nodes.a
    assert.deepEqual(a.status().alerts, [])
    a.raft.alerts.set('b', {alert: 'follower_lost_entries', peer: 'b', match: 11, last: 0})
    assert.deepEqual(a.status().alerts, [{alert: 'follower_lost_entries', peer: 'b', match: 11, last: 0}])
  } finally { await t.end() }
})

test('a follower that lost confirmed entries counts as an error in the hourly report, with its name only', async () => {
  const t = await team(['a'])
  try {
    const {a} = t.nodes, s = {...a.raft.peer('b'), match: 11}; a.raft.lost('b', s, 0)   // what the scheduler calls when it sees the loss
    assert.equal(a.tally.errors.follower_lost_entries, 1); assert.deepEqual(a.tally.last.map(({at, ...e}) => e), [{error: 'follower_lost_entries', peer: 'b'}])
  } finally { await t.end() }
})
