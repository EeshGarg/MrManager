// `mr fed board` and `mr fed doctor`: the table, the watch, every finding with its fix, and proof that neither changes anything.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs'
import {createServer as httpServer} from 'node:http'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {FedNode, configFile, identity, makeIdentity, publicOf, saveFed} from '../lib/fednode.mjs'
import {board, boardRows, clockChecks, doctor, doctorText, linkChecks, messageChecks, resourceChecks, startChecks, startupProbe, trustChecks} from '../lib/fedview.mjs'
import {resolvePaths} from '../lib/paths.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms = 30000) { const t = Date.now(); for (;;) { let v = null; try { v = await fn() } catch {} if (v) return v; if (Date.now() - t > ms) assert.fail('timed out: ' + what); await sleep(20) } }
const port = () => new Promise(ok => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)) }) })
const T = '2026-01-02T03:04:05', KEY = n => `msg.b.00000000-0000-0000-0000-00000000000${n}`
const msg = (n, body = {}) => ({type: 'directive', key: KEY(n), node: 'a', t: 1, body: {to: 'b', text: 'x', receipt: true, ...body}})
const receipt = (n, state) => ({type: 'directive', key: 'ack.b.' + KEY(n).slice(-36), node: 'b', t: 2, body: {m: KEY(n), state}})
// a: this member and scheduler. b: linked. c: a learner that has just reported and is gone since. d: gone.
function snap() {
  return {s: {id: 'a', version: '2', started: T, scheduling: true, scheduler: 'a', members: {voters: ['a', 'b', 'd'], learners: ['c']}, quorum: {need: 2, voters_connected: 2, automatic_failover: true}, log: {commit: 5}, outbox: 0, unanswered: [], running: [{id: 'l1', local: true, operation: null}],
    nodes: {a: {version: '2', seen: 900000, running: 1}, b: {version: '1', seen: 890000, running: 3}, c: {version: '2', started: T, seen: 880000, running: 0}, d: {version: '1', seen: 100000, running: 0}},
    peers: {b: {trusted: true, connected: true, since: T, last_contact: T}, c: {trusted: true, connected: false, last_contact: null, down: {state: 'never_connected', since: T, reason: null}}, d: {trusted: true, connected: false, last_contact: T, down: {state: 'down', since: T, reason: 'E_TIMEOUT'}}}},
  records: [msg(1), msg(2, {ask: true}), receipt(2, 'read'), msg(3), receipt(3, 'read')], tasks: [{id: 't', kind: 'hash_tree', operation: 'photos', state: 'claimed', node: 'b'}, {id: 'u', kind: 'hash_tree', state: 'done', node: 'b'}]}
}

test('board: one row per member and link; what this member cannot know is unknown, not zero', () => {
  const rows = Object.fromEntries(boardRows(snap()).map(r => [r.who, r])), at = '2026-01-02 03:04:05'
  assert.deepEqual(Object.keys(rows), ['member a', 'member b', 'member c', 'member d', 'link a-b', 'link a-c', 'link a-d'])
  assert.deepEqual(rows['member a'], {who: 'member a', status: 'up, scheduler', since: at, version: '2', 'last contact': 'this machine', 'waiting messages': 'none', 'running work': 'local job'})
  assert.deepEqual(rows['member b'], {who: 'member b', status: 'up, voter', since: 'unknown', version: '1', 'last contact': 'now', 'waiting messages': '1 unread, 1 unanswered', 'running work': 'hash_tree (photos), 2 more'})
  assert.equal(rows['member c'].status, 'no contact, learner', 'members report to the scheduler itself: without contact here a recent record proves nothing'); assert.equal(rows['member c']['last contact'], 'none since start'); assert.equal(rows['member c']['running work'], 'unknown')
  const f = snap(); f.s.scheduler = 'b'; f.tasks[0].node = 'c'; f.s.peers.c.reported_after = T   // a follower that hears the scheduler b
  const seen = Object.fromEntries(boardRows(f).map(r => [r.who, r])); assert.equal(seen['member c'].status, 'no direct link, learner'); assert.equal(seen['member c']['last contact'], `last heard after ${at}, by the scheduler`); assert.equal(seen['member c']['running work'], 'holds hash_tree (photos)')
  delete f.s.peers.c.reported_after; assert.equal(boardRows(f).find(r => r.who === 'member c')['last contact'], 'none since start', 'an older local member does not say it')
  assert.equal(rows['member d'].status, 'no contact, voter'); assert.equal(rows['member d']['last contact'], at)
  assert.deepEqual(['link a-b', 'link a-c', 'link a-d'].map(k => rows[k].status + ' ' + rows[k].since), ['connected ' + at, 'never connected ' + at, 'down ' + at])
  const cut = snap(); cut.s.scheduling = false; cut.s.scheduler = null
  const alone = Object.fromEntries(boardRows(cut).map(r => [r.who, r]))
  assert.equal(alone['member a'].status, 'up, voter, no scheduler'); assert.equal(alone['member c'].status, 'no contact, learner', 'an old ledger copy proves nothing about c')
  assert.equal(alone['member b']['running work'], 'unknown'); assert.equal(alone['member b']['waiting messages'], 'unknown')
})

// a schedules. b and c are linked to a only (and to each other in the last two cases); c is a voter or a learner, and may be a version that records no more than the last one did.
for (const learner of [false, true]) for (const how of ['live, behind the scheduler', 'stopped', 'cut off', 'linked, but not reaching the scheduler', ...learner ? ['linked, and restarted without a scheduler'] : []]) test(`board with running members: only direct contact is "up"; a ${learner ? 'learner' : 'voter'} that is ${how}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedboard-')), ids = ['a', 'b', 'c'], voters = learner ? ['a', 'b'] : ids, keys = {}, ports = {}, nodes = {}, linked = how.startsWith('linked'); let shift = 0
  for (const i of ids) { keys[i] = makeIdentity(); ports[i] = await port() }
  const make = async i => { nodes[i] = await new FedNode({priv: keys[i].priv, dir: join(dir, i), cfg: {id: i, cluster: 'test', voters, congress: 'a', port: ports[i], preferred: i === 'a', limits: {max_jobs: 1, kinds: []},
    peers: Object.fromEntries(ids.filter(x => x !== i).map(x => [x, {key: keys[x].pub, url: linked || [i, x].includes('a') ? 'http://127.0.0.1:' + ports[x] : undefined}]))},
  opts: {timing: {heartbeat: 100, electionMin: 1500, electionSpread: 500, standbyDelay: 3000, proposeTimeout: 4000}, pollMs: 60, minuteMs: 300, lostMs: 2000, rpcTimeout: 1000, logical: 8, load: 0, free: () => 64000, memTotal: 64000, log: () => {}, now: () => Date.now() + (i === 'b' ? shift : 0)}}).start()
    if (i === 'c' && !linked) { const real = nodes.c.propose.bind(nodes.c); nodes.c.propose = x => real(x.op === 'node' ? {...x, info: {version: 'old', receipts: 1}} : x) } }
  const row = async (i, of) => { const own = m => nodes[i].dispatch(i, m), s = await own({type: 'status'}); return boardRows({s, records: await own({type: 'records', kind: 'directive'}), tasks: await own({type: 'tasks'})}).find(r => r.who === 'member ' + of) }
  const heard = async () => Date.parse((await row('b', 'c'))['last contact'].match(/^last heard after (.*), by the scheduler$/)?.[1])
  try {
    for (const i of ids) await make(i)
    await until(() => nodes.a.raft.role === 'leader' && nodes.b.raft.leader === 'a', 'a schedules')
    if (learner) await until(async () => (await nodes.a.propose({op: 'members', members: {voters, learners: ['c']}})).ok, 'c joins')
    await until(async () => nodes.b.raft.state.nodes.c && (await row('a', 'c')).status.startsWith('up'), 'c has reported'); await sleep(1000)
    if (how.startsWith('live')) {
      assert.match((await row('b', 'c')).status, /^no direct link, /)
      const first = await heard(); await until(async () => (await heard()) >= first + 1000, 'live: the time moves on'); assert.ok(await heard() <= Date.now())
      shift = -7200000; await until(async () => Math.abs(await heard() - Date.now() - shift) < 5000, 'the clock of b was set back'); shift = 0; await until(async () => Math.abs(await heard() - Date.now()) < 5000, 'and forth')
    } else if (linked) {
      const known = r => r.status.startsWith('up') && r.since !== 'unknown' && r.version !== 'unknown', unknown = r => r.status.startsWith('up') && r.since === 'unknown' && r.version === 'unknown'
      await until(async () => known(await row('b', 'c')) && known(await row('a', 'c')), 'start and version from a recent report')
      if (how.includes('restarted')) {
        await nodes.a.stop(); await until(() => !nodes.b.raft.leader, 'no scheduler'); await nodes.c.stop(); await make('c')
        await until(() => nodes.c.contact.b, 'c is back and linked to b'); assert.ok(unknown(await row('b', 'c')), JSON.stringify(await row('b', 'c')))
      } else {
        delete nodes.a.cfg.peers.c.url; delete nodes.c.cfg.peers.a.url
        await until(async () => unknown(await row('b', 'c')), 'its reports have stopped: what it runs now is not known', 10000); assert.equal(nodes.b.raft.leader, 'a')
      }
    } else {
      const url = nodes.a.cfg.peers.c.url
      if (how === 'stopped') await nodes.c.stop(); else { delete nodes.a.cfg.peers.c.url; delete nodes.c.cfg.peers.a.url }
      const gone = Date.now()
      await until(async () => !(await row('a', 'c')).status.startsWith('up'), how + ': the scheduler says so soon', 10000)
      const at = await row('a', 'c'); assert.match(at.status, /^no contact, /); assert.match(at['last contact'], /^\d{4}-/); assert.ok(Date.parse(at['last contact']) <= gone + 1000)
      await sleep(1000); const last = await row('b', 'c'); assert.match(last.status, /^no direct link, /); assert.ok(await heard() <= gone + 1000)
      await sleep(1500); assert.deepEqual(await row('b', 'c'), last, how + ': the time stands still, so --watch prints nothing')
      if (how === 'stopped') { await make('c'); await until(async () => (await row('a', 'c')).status.startsWith('up') && (await heard()) > gone, 'c is back') }
      else { await until(async () => /^no contact/.test((await row('c', 'b')).status), 'c itself claims nothing about b'); assert.match((await row('c', 'a')).status, /^no contact/); nodes.a.cfg.peers.c.url = url }
    }
  } finally { for (const n of Object.values(nodes)) await n.stop().catch(() => {}); await sleep(50); rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}) }
})

test('board --watch prints a row again only when it changed, with the time, and fetches the ledger only when it moved', async () => {
  let turn = 0; const lines = [], asked = [], cfg = {id: 'a', voters: ['a', 'b', 'd'], peers: {b: {}, c: {}, d: {}}}
  const ask = async m => {
    asked.push(turn + m.type); const x = snap()
    if (turn === 1) x.s.peers.b.last_contact = '2026-01-02T03:04:10'                                                      // only time passed
    if (turn === 2) x.s.peers.b = {trusted: true, connected: false, last_contact: T, down: {state: 'down', since: T, reason: 'E'}}
    if (turn === 3) throw Object.assign(Error('x'), {code: 'E_UNAVAILABLE'})
    return m.type === 'status' ? x.s : x[m.type]
  }
  const per = []
  await board({ask, cfg, watch: true, print: l => lines.push(l), now: () => new Date(2026, 0, 2, 9, 0, turn), sleep: async () => { per.push(lines.splice(0)); turn++ }, over: () => { if (turn < 4) return false; per.push(lines.splice(0)); return true }})
  assert.equal(per[0].length, 8); assert.match(per[0][0], /^time +who +status +since +version +last contact +waiting messages +running work$/); assert.match(per[0][1], /^09:00:00 {2}member a /)
  assert.deepEqual(per[1], [])
  assert.deepEqual(per[2].map(l => l.slice(0, 18).trim()), ['09:00:02  member b', '09:00:02  link a-b'])
  assert.match(per[3][0], /member a +not running/); assert.match(per[3][1], /member b +unknown/); assert.ok(!per[3].some(l => /removed|link/.test(l)))
  assert.deepEqual(per[4].map(l => l.slice(10, 18).trim()), ['member a', 'member b', 'member c', 'member d', 'link a-b'], 'the members are back and the restored link is shown; the other links did not change')
  assert.deepEqual(asked.filter(x => /records|tasks/.test(x)), ['0records', '0tasks', '4records', '4tasks'])
})

test('board and doctor show a member that lost confirmed ledger entries; without alerts, or from an older member, nothing is added', () => {
  const x = snap(), cfg = {id: 'a', voters: ['a', 'b'], peers: {}}, ledger = s => linkChecks(s, cfg).filter(c => c.check === 'ledger'); const n = boardRows(x).length
  assert.deepEqual(ledger(x.s), []); x.s.alerts = []; assert.equal(boardRows(x).length, n); assert.deepEqual(ledger(x.s), [])
  x.s.alerts = [{alert: 'follower_lost_entries', peer: 'b', match: 11, last: 0}]
  assert.equal(boardRows(x).length, n + 1); assert.deepEqual(boardRows(x).at(-1), {who: 'alert b', status: 'lost ledger entries it had confirmed', since: '-', version: '-', 'last contact': '-', 'waiting messages': '-', 'running work': '-'})
  const [p] = ledger(x.s); assert.equal(p.state, 'problem'); assert.match(p.text, /^b had confirmed the ledger up to entry 11, but then its copy ended at 0$/); assert.match(p.fix, /on b/)
})

const only = (list, state) => list.filter(x => x.state === state)
test('doctor: links, trust, voter flags, clock and messages: each problem names its fix', () => {
  const {s} = snap(), k = {key: 'K', url: 'http://127.0.0.1:1'}, cfg = {id: 'a', voters: ['a', 'b'], peers: {b: k, c: {...k, voter: true}, d: k}, tunnels: [{peer: 'd'}]}
  const fixFor = (reason, extra = {}, clocks) => { const x = snap().s; Object.assign(x.peers.d.down, {reason}); Object.assign(x.peers.d, extra); return linkChecks(x, cfg, clocks).find(c => c.text.startsWith('no link to d')).fix }
  assert.match(fixFor('last ssh exit: Permission denied (publickey)'), /tunnel-key/); assert.match(fixFor('Host key verification failed.'), /host key/)
  assert.match(fixFor('ssh: connect to host x port 22: Connection timed out'), /is on, awake/); assert.match(fixFor('E_NO_FORWARD'), /link port/)
  assert.match(fixFor('the reply is not signed by the expected node'), /mr fed key/); assert.match(fixFor('not trusted', {trusted: false}), /mr fed trust d/)
  assert.match(fixFor('the reply is not signed by the expected node', {}, {d: {ms: null, unsigned_ms: 400000}}), /compare the clocks/)
  assert.equal(doctorText([{check: 'links', state: 'ok', text: 'one\r\ntwo\x1b[2J'}]).split('\n').length, 3, 'a reason from ssh stays on one line')
  const lost = snap().s; Object.assign(lost, {scheduling: false, scheduler: null})
  assert.match(only(linkChecks(lost, cfg), 'problem').find(x => x.check === 'scheduler').text, /2 of 3 voters are connected here and 2 are needed/)

  const trust = trustChecks(s, cfg, {c: {ok: false, refused: ['b']}})
  assert.deepEqual(only(trust, 'problem').map(x => x.check + ': ' + x.text), ['voter flags: d is a voter but not marked as one here', 'voter flags: c is to become a voter, but not every voter accepts it yet: b'])
  assert.equal(only(trustChecks(s, {...cfg, peers: {...cfg.peers, d: {...k, voter: true}}}, {c: {ok: true, refused: []}}), 'problem').length, 0)
  assert.deepEqual(only(trustChecks(s, {...cfg, voters: ['a', 'b', 'd'], peers: {b: k, c: k, e: k}}), 'problem').map(x => x.text), ['d belongs to the federation but is not trusted here', 'e is trusted here but does not belong to the federation'])

  assert.deepEqual(clockChecks(s, {b: {ms: 700}, c: {ms: -90000}, d: {ms: null}}).map(x => x.state), ['ok', 'problem', 'unknown'])
  const claimed = clockChecks(s, {c: {ms: null, unsigned_ms: 600000}})[1]; assert.equal(claimed.state, 'unknown', 'nobody signed it'); assert.match(claimed.text, /not confirmed.* 600 s ahead/)
  assert.match(clockChecks(s, {c: {ms: -90000}})[1].text, /c is 90 s behind/); assert.ok(clockChecks(s, null).every(x => x.state === 'unknown'), 'an older member cannot measure')

  const sent = snap(); sent.s.unanswered = [{key: KEY(1), to: 'b', state: 'delivered', minutes: 25, cause: 'the machine has it; nobody there has read it'}, {key: KEY(4), to: 'd', state: 'sent', minutes: 30, cause: 'the machine is not connected'}]
  const m = messageChecks(sent); assert.match(m[0].text, /b has not read a message from this machine for 25 min/); assert.match(m[0].fix, /on b .*mr fed inbox/); assert.match(m[1].fix, /link to d/)
  const here = snap(); here.s.id = 'b'; here.s.peers = {}; assert.deepEqual(messageChecks(here).map(x => x.text), ['1 message for this machine not read', '1 question read here but not answered'])
})

test('doctor: how the member started, whether it comes back, disk and memory', () => {
  const ENTRY = 'C:\\Apps\\federation\\mr.mjs', NODE = 'C:\\Program Files\\nodejs\\node.exe', cmd = (entry = ENTRY, node = NODE) => `"${node}" --disable-warning=ExperimentalWarning "${entry}" fed supervise`, RUN = 'conhost.exe --headless ' + cmd()
  const task = o => ({command: cmd(), enabled: true, logon: 2, boot: true, repeats: true, result: 0x41301, ...o}), chain = (session, ...names) => names.map(name => ({name, session}))
  const go = (p, key = 'dpapi-machine') => startChecks({task: null, run: false, chain: chain(0, 'node.exe', 'node.exe', 'svchost.exe'), ...p}, {key, running: true, entry: ENTRY, exists: f => [ENTRY, NODE].includes(f)}).map(x => `${x.state} ${x.text}`)
  let r = go({task: task()}); assert.match(r[0], /^ok started by the boot task; it is restarted/); assert.match(r[1], /^ok by itself when the computer starts, without a login, and a regular check/)
  assert.match(go({task: task({result: 0x41303})})[1], /^ok .*not proved/); assert.match(go({task: task({result: -2147023781})})[1], /^problem .*0x8007045B/i)
  assert.match(go({task: task({enabled: false})})[1], /^problem .*disabled/); assert.match(go({task: task({boot: false})})[1], /^problem .*does not start/); assert.match(go({task: task({logon: 3})})[1], /^problem/)
  assert.match(go({task: task()}, 'dpapi')[1], /^problem .*opens only after sign-in/); assert.match(go({task: 'denied'})[1], /^unknown a boot task exists/); assert.match(go({task: 'failed'})[1], /^unknown Windows did not say/)
  // Something starts, but not this member.
  for (const [command, re] of [[cmd('C:\\old checkout\\mr.mjs'), /starts C:\\old checkout\\mr\.mjs and not the installed member/], [cmd(ENTRY, 'C:\\gone\\node.exe'), /uses C:\\gone\\node\.exe, which is not there/], [cmd().replace('supervise', 'status'), /does not start the member/], ['"C:\\x.exe" ', /does not start the member/]]) {
    for (const x of [go({task: task({command})})[1], go({run: 'conhost.exe --headless ' + command}, 'dpapi')[1]]) { assert.match(x, /^problem /); assert.match(x, re) }
  }
  assert.match(go({task: task({command: null})})[1], /^unknown .*could not be read/); assert.match(go({task: task({command: cmd(ENTRY.toUpperCase().replaceAll('\\', '/'))})}, 'dpapi-machine')[1], /which is not there/, 'the same place, written otherwise')
  r = go({run: RUN, chain: chain(1, 'node.exe', 'node.exe', 'conhost.exe')}, 'dpapi'); assert.match(r[0], /^ok started at sign-in/); assert.match(r[1], /^ok when this account signs in, not before/)
  assert.match(go({run: RUN})[1], /^problem only when its account signs in/); assert.match(go({})[1], /^problem nothing starts this member again/)
  assert.match(go({chain: chain(0, 'node.exe', 'node.exe', 'cmd.exe', 'sshd.exe')})[0], /^ok started over an SSH session, and may end/)
  assert.match(go({chain: chain(1, 'node.exe', 'powershell.exe')})[0], /^problem .*Nothing restarts it/); assert.match(go({chain: []})[0], /^unknown/)
  assert.equal(startChecks(null, {})[0].state, 'unknown')

  const G = 2 ** 30, res = resourceChecks({data: 2 * G, roots: [{alias: 'in', cls: 'L1', free: G, write: false, floor: 25 * G}, {alias: 'out', cls: 'L1', free: 24 * G, write: true, floor: 25 * G}, {alias: 'gone', cls: 'L1', free: null, floor: G}], mem: {total: 16 * G, free: 1 * G}})
  assert.deepEqual(res.map(x => x.state), ['ok', 'ok', 'problem', 'problem', 'problem']); assert.match(res[2].text, /24.0 GiB free, less than 25.0/)
  assert.equal(resourceChecks({data: 2 * G, roots: [], mem: {total: 16 * G, free: 3 * G}})[1].state, 'ok')
})

test('the Windows probe reads parents, a missing task and a missing login entry', {skip: process.platform !== 'win32'}, async () => {
  const r = await startupProbe({task: 'MrManagerTestNoSuchTask', pid: process.pid})
  assert.equal(r.task, null); assert.equal(r.run, false); assert.equal(r.chain[0].name, 'node.exe'); assert.ok(r.chain.length >= 2)
})

test('the commands against running members: real output, a wrong clock is found, and nothing is changed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedview-')), env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}, paths = resolvePaths(env), before = process.env.MR_SECRET_BACKEND
  const mr = (...a) => new Promise((ok, fail) => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', resolve(import.meta.dirname, '..', 'mr.mjs'), 'fed', ...a], {env, windowsHide: true, timeout: 60000}, (e, out, er) => e ? fail(Error(e.message + er)) : ok(out)))
  const wrong = httpServer((q, s) => { s.setHeader('date', new Date(Date.now() + 600000).toUTCString()); s.writeHead(401).end() })   // refuses, as a member whose clock is 10 minutes ahead does
  const nodes = []
  process.env.MR_SECRET_BACKEND = 'file'
  try {
    await new Promise(r => wrong.listen(0, '127.0.0.1', r))
    const priv = identity(paths, {create: true}), b = makeIdentity(), pa = await port(), pb = await port(), base = {cluster: 'test', voters: ['a', 'b'], congress: 'a', limits: {max_jobs: 1, kinds: []}}
    const cfg = {...base, id: 'a', port: pa, roots: {}, peers: {b: {key: b.pub, url: 'http://127.0.0.1:' + pb}, late: {key: makeIdentity().pub, url: 'http://127.0.0.1:' + wrong.address().port}}}
    saveFed(paths, cfg); utimesSync(configFile(paths), new Date(Date.now() - 60000), new Date(Date.now() - 60000))
    const off = await mr('board'); assert.match(off, /member a +not running/); assert.match(off, /member b +unknown/)
    assert.match(await mr('doctor'), /PROBLEM +member +the member on this machine is not running\r?\n +Fix: here: mr fed start/)
    const opts = {timing: {heartbeat: 100, electionMin: 1500, electionSpread: 500, standbyDelay: 300, proposeTimeout: 4000}, pollMs: 60, minuteMs: 600000, lostMs: 5000, logical: 8, load: 0, free: () => 64000, memTotal: 64000, log: () => {}}
    mkdirSync(join(paths.data, 'federation'), {recursive: true})
    nodes.push(await new FedNode({cfg, priv, dir: join(paths.data, 'federation'), opts}).start(), await new FedNode({cfg: {...base, id: 'b', port: pb, peers: {a: {key: publicOf(priv), url: 'http://127.0.0.1:' + pa}}}, priv: b.priv, dir: join(root, 'b'), opts}).start())
    const [a, other] = nodes
    await until(() => a.raft.leader && a.raft.state.nodes.a && a.raft.state.nodes.b && a.status().peers.b.connected, 'both members work')
    await other.tell({type: 'directive', key: 'msg.a.00000000-0000-0000-0000-000000000001', cls: 'L1', body: {to: 'a', text: 'hello', receipt: true}})
    await until(() => Object.values(a.raft.state.records).some(r => r.key.startsWith('ack.a.')) && !a.store.outboxCount() && a.raft.state.reports['portfolio/hourly']?.length === 2, 'delivery confirmed, start reports written')
    await sleep(500)
    const facts = () => JSON.stringify({ledger: nodes.map(n => [n.raft.state, n.raft.last, n.raft.term, n.store.get('read') ?? null, n.store.outboxCount(), n.running.size]), cfg: readFileSync(configFile(paths), 'utf8'), at: statSync(configFile(paths)).mtimeMs})
    const was = facts(), table = await mr('board'), text = await mr('doctor')
    assert.equal(facts(), was, 'neither command changed the ledger, the read marks, the outbox or the configuration')
    assert.match(table, /member a +up, .*1 unread/); assert.match(table, /member b +up, /); assert.match(table, /link a-b +connected +\d{4}-/); assert.match(table, /link a-late +never connected/)
    assert.match(text, /OK +clock +b: same time/); assert.match(text, /UNKNOWN +clock +late: not confirmed\. An answer without a signature says it is (599|600|601) s ahead/); assert.match(text, /1 message for this machine not read/); assert.match(text, /Nothing was changed\.\s*$/)
    const real = other.dispatch.bind(other), says = f => { other.dispatch = async (from, m, ...x) => { const r = await real(from, m, ...x); return m.type === 'ping' ? f(r) : r } }
    says(r => ({...r, now: r.now + 90000})); const far = (await a.clocks()).b; assert.ok(Math.abs(far.ms - 90000) < 3000, 'the signed time counts, not the header: ' + JSON.stringify(far))
    says(({now, ...r}) => r); const older = (await a.clocks()).b; assert.ok(Math.abs(older.ms) < 3000, 'an older version sends no time'); other.dispatch = real
    const forged = (await a.clocks()).late; assert.equal(forged.ms, null); assert.ok(forged.unsigned_ms > 590000)
    const list = await doctor({paths, cfg: {...cfg, roots: {}}, connect: () => { throw Error('damaged') }, version: '1', task: 'x'})
    assert.match(list[0].text, /key cannot be read/); assert.ok(list.filter(x => x.state === 'problem').every(x => x.fix)); assert.match(doctorText(list), /Fix: restore the key file/)
    mkdirSync(paths.state, {recursive: true}); writeFileSync(join(paths.state, 'federation-pending.json'), JSON.stringify({release: 'fed-v1.0.0', pid: null}))
    assert.match(await mr('doctor'), /PROBLEM +update +the update to fed-v1\.0\.0 was cut off\r?\n +Fix: here: mr fed start/)
    utimesSync(configFile(paths), new Date(Date.now() + 5000), new Date(Date.now() + 5000))
    assert.match(await mr('doctor'), /settings were changed after it started/)
  } finally {
    if (before === undefined) delete process.env.MR_SECRET_BACKEND; else process.env.MR_SECRET_BACKEND = before
    for (const n of nodes) await n.stop()
    wrong.closeAllConnections(); wrong.close(); await sleep(50); rmSync(root, {recursive: true, force: true, maxRetries: 5})
  }
})
