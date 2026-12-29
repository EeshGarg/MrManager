// Federation members over real signed HTTP, including separate OS processes that are killed.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, existsSync, openSync, closeSync, utimesSync} from 'node:fs'
import {createServer} from 'node:net'
import {execFileSync, spawn} from 'node:child_process'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {join, resolve} from 'node:path'
import {FedNode, genesis, identity, makeIdentity, signedCall, validateConfig} from '../lib/fednode.mjs'
import {congressGuard, daemonBridge, fed, supervise, swapDir, tunnel, tunnelArgs, updating} from '../lib/fedcli.mjs'
import {buildOf} from '../lib/fedsync.mjs'
import {readSecret, writeSecret} from '../lib/secrets.mjs'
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

test('fed-update.ps1 keeps the limits of this machine and names the commit the member really runs', {skip: process.platform !== 'win32'}, async () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-fedps-')), repo = join(d, 'repo'), root = join(d, 'root'), g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...a], {encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']}).trim()
  // Git takes the public address from this local folder and may use no network.
  const env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file', LOCALAPPDATA: join(d, 'local'), GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.file:///' + repo.replaceAll('\\', '/') + '.insteadOf', GIT_CONFIG_VALUE_0: readFileSync(join(REPO, 'fed-update.ps1'), 'utf8').match(/repo = '([^']+)'/)[1]}
  const p = resolvePaths(env), f = join(p.config, 'federation.json'), limits = {max_jobs: 3, max_class: 'L1', max_threads: 7, kinds: ['hash_tree']}, mr = (...a) => JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'fed', ...a], {env, encoding: 'utf8', windowsHide: true}))
  try {
    mkdirSync(repo); for (const x of ['lib', 'mr.mjs', 'council.mjs', 'package.json']) cpSync(join(REPO, x), join(repo, x), {recursive: true})
    assert.deepEqual(await buildOf(repo), {commit: null, dirty: null}, 'no git, no claim'); g('init', '-q', '-b', 'rapid-fire/integration/federation'); g('add', '-A'); g('commit', '-q', '-m', 'x'); const head = g('rev-parse', 'HEAD')
    assert.deepEqual(await buildOf(repo), {commit: head, dirty: false}); writeFileSync(join(repo, 'lib', 'new.mjs'), ''); assert.deepEqual(await buildOf(repo), {commit: head, dirty: true}); rmSync(join(repo, 'lib', 'new.mjs'))
    mkdirSync(p.config, {recursive: true}); writeFileSync(f, JSON.stringify({id: 'solo', cluster: 'c', voters: ['solo'], congress: 'solo', port: await port(), limits})); writeSecret(p, 'federation-key', makeIdentity().priv, {env})
    // The waiting task is answered here: the script asks before it opens anything, and the answer is no.
    const said = join(d, 'out.txt'), run = before => { const fd = openSync(said, 'w'); try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', "function Read-Host { 'n' }; $exe = (Get-Command node.exe).Source; function node { if ($args[2] -eq 'inbox') { '[{\"key\":\"k\",\"from\":\"x\",\"text\":\"TASK t\"}]' } else { & $exe @args " + before + " } }; & '" + join(REPO, 'fed-update.ps1') + "'"], {env, windowsHide: true, timeout: 180000, stdio: ['ignore', fd, fd]}) } finally { closeSync(fd) } return readFileSync(said, 'utf8') }   // a file, not a pipe: the started member inherits it
    const out = run('')
    assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')).limits, limits); assert.ok(out.includes('UPDATED: member solo runs commit ' + head), out); assert.equal(mr('status').commit, head)
    writeFileSync(join(p.app, 'federation', 'build.json'), JSON.stringify({commit: 'f'.repeat(40), dirty: false})); assert.equal(mr('status').commit, head, 'the running code, not the folder')
    const wrong = run("| ForEach-Object { $_ -replace '" + head + "', '" + '0'.repeat(40) + "' }"); assert.match(wrong, /NOT CONFIRMED/); assert.ok(!wrong.includes('UPDATED'))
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
  for (const e of ['executor_error', 'work_error', 'timer_error', 'reconcile_refused', 'peer_down', 'tunnel_down', 'tunnel_stuck', 'message_unanswered']) for (let i = 0; i < 9; i++) rep.count(y, new Date(0).toISOString(), e, {task: long, peer: id, code: 'E' + 'X'.repeat(39), reason: 'user@host'})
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
