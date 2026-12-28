// Adversarial integration suite for the Mr. Manager council, identity, auth and storage layers.
//   node --disable-warning=ExperimentalWarning --test tests/council-adversarial.test.mjs
// Synthetic projects only. Every sandbox lives under a temp MR_ROOT with a controllable clock; no live paths,
// ports or credentials are touched. Daemons and cores are always stopped in finally blocks (sb.cleanup()).
// Tests marked { todo: 'BUG: ...' } assert the CORRECT behaviour and currently expose a real daemon defect.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {sandbox, raw, codeOf, REPO, T0, HOUR, DEBATE, REVISION, VOTE} from './helpers/sandbox.mjs'
import {backup} from '../lib/store.mjs'

function sbTest(name, opts, fn) {
  if (typeof opts === 'function') { fn = opts; opts = {} }
  const {cfg, ...o} = opts
  return test(name, {timeout: 240000, ...o}, async () => {
    const sb = await sandbox(cfg)
    try { await fn(sb) } finally { await sb.cleanup() }
  })
}
const split = (ps, nums) => Object.fromEntries(ps.map((p, i) => [p.id, nums[i]]))
const sum = o => Object.values(o).reduce((a, b) => a + b, 0)
const touch = ps => ps.forEach(p => p.call('council'))
const rebind = (sb, ps, core) => ps.map(p => sb.actor(core, p.id, p.key, p.dir, p.reg))
const sha = f => createHash('sha256').update(readFileSync(f)).digest('hex')
const propose = (p, e, nums, ps, reason = 'adversarial plan') => p.call('propose', {epoch: e, shares: split(ps, nums), reason})
const vote = (p, e, choice) => p.call('vote', {epoch: e, choice})
const E_OF = h => T0 / HOUR + h
// Invariants that must hold for any council view: integer shares, total 100, every project at/above its floor.
function invariants(shares, floors = {}) {
  assert.equal(sum(shares), 100, 'shares total 100: ' + JSON.stringify(shares))
  for (const [id, v] of Object.entries(shares)) assert.ok(Number.isInteger(v) && v >= (floors[id] ?? 0), `share ${id}=${v} below floor ${floors[id] ?? 0}`)
}
// Registers n synthetic projects over HTTP and applies owner weights/floors.
async function httpFleet(sb, d, n, {weights = [], floors = [], provider = 'claude'} = {}) {
  const ps = []
  for (let i = 1; i <= n; i++) {
    const dir = sb.repo('app' + i)
    const r = await d.api(sb.enroll, 'register', {root: dir, worktree: dir, provider, session: 's' + i})
    assert.equal(r.ok, true, JSON.stringify(r.json))
    ps.push({id: r.data.project, key: r.data.key, session: 's' + i})
  }
  for (const [i, p] of ps.entries()) {
    if (weights[i] === undefined && floors[i] === undefined) continue
    const r = await d.api(sb.owner, 'approve', {project: p.id, ...(weights[i] !== undefined ? {weight: weights[i]} : {}), ...(floors[i] !== undefined ? {floor: floors[i]} : {})})
    assert.equal(r.ok, true, JSON.stringify(r.json))
  }
  return ps
}
// Runs `mr daemon run` against the sandbox and reports how it ended. Never leaves the child running.
async function runDaemon(sb, waitMs = 120000) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'daemon', 'run'], {env: sb.env, cwd: sb.root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
  let out = '', err = ''
  child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d)
  const exit = new Promise(r => child.once('exit', code => r(code)))
  let code = null
  try {
    // Ends when the daemon exits or announces that it serves; the bound only separates a hang from a slow host.
    let timer
    code = await Promise.race([exit, new Promise(r => { timer = setTimeout(() => r(null), waitMs); child.stdout.on('data', () => { if (/daemon on/.test(out)) r(null) }) })])
    clearTimeout(timer)
    const listening = code === null ? await raw(sb.port, {method: 'GET', path: '/v1/version'}).then(r => r.status === 200, () => false) : false
    return {code, listening, out, err}
  } finally { if (child.exitCode === null) { child.kill('SIGKILL'); await exit } }
}
// Seeds a database with real data (3 projects, one proposal, one ballot, bulk checkpoints) and closes the core.
function seedDb(sb, {bulk = 100} = {}) {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const E = E_OF(0)
  propose(ps[0], E, [40, 30, 30], ps)
  sb.hour(0, VOTE)
  vote(ps[1], E, ps[0].id)
  for (let i = 0; i < bulk; i++) ps[0].call('checkpoint', {label: 'c' + i, summary: 'x'.repeat(4000)})
  return {core, ps, E}
}

// ================================================================ concurrent voting
sbTest('concurrent HTTP votes at a 5-of-9 majority boundary: exactly one plan passes, no ballot lost (3 hours)', async sb => {
  const d = await sb.startDaemon()
  sb.hour(0)
  const ps = await httpFleet(sb, d, 9)
  const mk = main => { const o = Object.fromEntries(ps.map((p, i) => [p.id, i === main ? 20 : 10])); o[ps[8].id] += 100 - sum(o); return o }
  const planA = mk(0), planB = mk(1)
  // [A voters, B voters, abstainers, expected winner]
  const governed = []
  const rounds = [[[0, 1, 2, 3, 4], [5, 6, 7, 8], [], 0], [[0, 1, 2, 3], [4, 5, 6, 7], [8], null], [[0, 1, 2, 3], [4, 5, 6, 7, 8], [], 1]]
  for (const [r, [aVoters, bVoters, abst, winner]] of rounds.entries()) {
    sb.hour(r, DEBATE)
    for (const p of ps) assert.equal((await d.api(p.key, 'council')).data.roster[p.id] !== undefined, true)
    if (r > 0) { const al = (await d.api(ps[0].key, 'allocation')).data.pools.claude; governed[r] = al.share; assert.equal(al.source, 'carried') }
    const e = E_OF(r)
    assert.equal((await d.api(ps[0].key, 'propose', {epoch: e, shares: planA, reason: 'plan A round ' + r})).ok, true)
    assert.equal((await d.api(ps[1].key, 'propose', {epoch: e, shares: planB, reason: 'plan B round ' + r})).ok, true)
    sb.hour(r, VOTE)
    const jobs = [...aVoters.map(i => [i, ps[0].id]), ...bVoters.map(i => [i, ps[1].id]), ...abst.map(i => [i, 'abstain'])]
    const res = await Promise.all(jobs.map(([i, choice]) => d.api(ps[i].key, 'vote', {epoch: e, choice}).then(x => ({i, choice, x}))))
    const accepted = res.filter(z => z.x.status === 200), refused = res.filter(z => z.x.status !== 200)
    for (const z of refused) { assert.equal(z.x.error.code, 'E_CONFLICT', 'only a post-pass ballot may be refused: ' + JSON.stringify(z.x.json)); assert.equal(z.x.status, 409) }
    const view = (await d.api(ps[0].key, 'council')).data
    assert.equal(view.passed, winner === null ? null : ps[winner].id, `round ${r} winner`)
    assert.equal(Object.keys(view.votes).length, accepted.length, 'no lost or phantom ballots')
    for (const z of accepted) assert.equal(view.votes[ps[z.i].id], z.choice)
    for (const z of refused) assert.equal(view.votes[ps[z.i].id], undefined)
    if (winner !== null) assert.ok(res.filter(z => z.choice === ps[winner].id).every(z => z.x.status === 200), 'majority-side ballots are never refused')
    else assert.equal(accepted.length, 9)
    if (winner === 0) assert.deepEqual(view.next, planA)
    if (winner === 1) assert.deepEqual(view.next, planB)
  }
  assert.equal(governed[1], planA[ps[0].id], 'round-0 winner governs hour 1')
  assert.equal(governed[2], planA[ps[0].id], 'nothing passed in hour 1: carries over')
  sb.hour(3, DEBATE + 5)
  const h3 = (await d.api(ps[0].key, 'allocation')).data.pools.claude
  assert.equal(h3.share, planB[ps[0].id], 'round-2 winner governs hour 3')
  assert.equal(h3.source, 'carried')
})

sbTest('weighted chamber: a majority of projects without a majority of weight cannot pass, and vice versa', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 5, {weights: [1, 1, 1, 10, 10]})
  const E = E_OF(0)
  propose(ps[0], E, [40, 15, 15, 15, 15], ps)
  sb.hour(0, VOTE)
  for (const i of [0, 1, 2]) vote(ps[i], E, ps[0].id)
  const v = ps[3].call('council')
  assert.equal(v.passed, null, 'chamber A majority (3/5) but chamber B weight 3/23')
  assert.equal(Object.keys(v.votes).length, 3, 'ballots recorded even though nothing passed')
  vote(ps[3], E, ps[0].id)
  assert.equal(ps[0].call('council').passed, ps[0].id, '4/5 projects and 13/23 weight')
  sb.hour(1, 90); touch(ps)
  const E1 = E_OF(1)
  propose(ps[3], E1, [10, 10, 10, 35, 35], ps)
  sb.hour(1, VOTE)
  vote(ps[3], E1, ps[3].id); vote(ps[4], E1, ps[3].id)
  assert.equal(ps[0].call('council').passed, null, 'chamber B majority (20/23) but chamber A only 2/5')
  vote(ps[0], E1, ps[3].id)
  assert.equal(ps[0].call('council').passed, ps[3].id)
})

// ================================================================ duplicates and idempotency
sbTest('duplicate and conflicting ballots; idempotent retries replay and never double count', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const E = E_OF(0)
  propose(ps[0], E, [40, 30, 30], ps)
  assert.equal(ps[0].code('propose', {epoch: E, shares: split(ps, [40, 30, 30]), reason: 'again'}), 'E_CONFLICT', 'one proposal per round')
  // a failed idempotent mutation is not cached: the same key succeeds once the vote phase opens
  assert.equal(ps[1].code('vote', {epoch: E, choice: 'abstain'}, 'early'), 'E_PHASE')
  sb.hour(0, VOTE)
  assert.equal(ps[1].call('vote', {epoch: E, choice: 'abstain'}, 'early').replayed, undefined)
  assert.equal(ps[1].call('vote', {epoch: E, choice: 'abstain'}, 'early').replayed, true)
  assert.equal(ps[1].code('vote', {epoch: E, choice: ps[0].id}, 'early'), 'E_CONFLICT', 'same key, different arguments')
  assert.equal(ps[1].code('vote', {epoch: E, choice: 'abstain'}, 'other-key'), 'E_CONFLICT', 'second ballot under a fresh key')
  assert.equal(ps[1].code('vote', {epoch: E, choice: ps[0].id}), 'E_CONFLICT', 'changing a cast ballot')
  // keys are scoped per credential: the same key string from another project is an independent request
  assert.equal(ps[0].call('vote', {epoch: E, choice: ps[0].id}, 'early').replayed, undefined)
  assert.equal(ps[0].call('vote', {epoch: E, choice: ps[0].id}, 'early').replayed, true)
  const v = ps[2].call('council')
  assert.deepEqual(v.votes, {[ps[1].id]: 'abstain', [ps[0].id]: ps[0].id})
  assert.equal(v.passed, null, '1 of 3 yes plus one abstention')
  vote(ps[2], E, ps[0].id)
  assert.equal(ps[2].call('council').passed, ps[0].id)
  assert.equal(ps[2].code('vote', {epoch: E, choice: ps[0].id}, 'brand-new'), 'E_CONFLICT', 'ballot after pass')
  assert.equal(Object.keys(ps[2].call('council').votes).length, 3)
})

sbTest('proposal and statement rounds: one per round, ballot frozen at minute 40, statement word cap', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const E = E_OF(0)
  propose(ps[0], E, [40, 30, 30], ps)
  sb.hour(0, REVISION)
  propose(ps[0], E, [50, 25, 25], ps)                       // revision round allows a second proposal
  assert.equal(codeOf(() => propose(ps[0], E, [60, 20, 20], ps)), 'E_CONFLICT')
  assert.equal(ps[1].code('statement', {epoch: E, task: 'word '.repeat(151)}), 'E_INVALID')
  assert.equal(ps[1].call('statement', {epoch: E, task: 'ship it', requested: '50'}).council.statements[ps[1].id].task, 'ship it')
  sb.hour(0, VOTE)
  assert.equal(codeOf(() => propose(ps[1], E, [30, 40, 30], ps)), 'E_PHASE')
  assert.equal(ps[1].code('statement', {epoch: E, task: 'late'}), 'E_PHASE')
  assert.equal(ps[1].code('vote', {epoch: E, choice: ps[2].id}), 'E_NOT_FOUND', 'cannot vote for a project that made no proposal')
  assert.equal(ps[1].code('vote', {epoch: E, choice: 'nobody'}), 'E_NOT_FOUND')
  assert.equal(ps[1].code('vote', {epoch: E + 1, choice: 'abstain'}), 'E_STALE_EPOCH')
  assert.equal(ps[1].code('vote', {epoch: E - 1, choice: 'abstain'}), 'E_STALE_EPOCH')
})

// ================================================================ project identity
sbTest('worktrees map to one project id and one voter', async sb => {
  const core = sb.core()
  sb.hour(0)
  const main = sb.repo('wt-main', 'repos', {commit: true})
  const wt = join(sb.root, 'repos', 'wt-main-branch')
  sb.git(main, 'worktree', 'add', '-q', wt)
  const a = sb.project(core, 'wt-main', {dir: main})
  // second session from the linked worktree, authenticated with the project key
  const again = core.handle(a.key, 'register', {root: main, worktree: wt, provider: 'claude', session: 'wt-session'})
  assert.equal(again.project, a.id)
  assert.equal(again.key, null, 'no second key')
  // enrolling the worktree path as a stranger cannot mint another credential or voter
  const stranger = core.handle(sb.enroll, 'register', {root: wt, provider: 'claude', session: 'stranger'})
  assert.equal(stranger.project, a.id)
  assert.equal(stranger.status, 'KEY_EXISTS')
  assert.equal(stranger.key, null)
  const others = [sb.project(core, 'wt-b'), sb.project(core, 'wt-c')]
  const ps = [a, ...others]
  const projects = sb.ownerCall(core, 'projects').projects
  assert.equal(projects.length, 3, 'two worktrees, one project')
  assert.equal(projects.find(p => p.id === a.id).active, 2, 'both sessions live')
  const E = E_OF(0)
  const roster = a.call('council').roster
  assert.equal(Object.keys(roster).length, 3)
  propose(a, E, [40, 30, 30], ps)
  sb.hour(0, VOTE)
  vote(a, E, a.id)
  assert.equal(a.code('vote', {epoch: E, choice: a.id}), 'E_CONFLICT', 'second session of the same project cannot vote again')
  assert.equal(a.call('council').passed, null, 'one project, one vote: 1/3 does not pass')
  vote(others[0], E, a.id)
  assert.equal(a.call('council').passed, a.id)
})

sbTest('a project key cannot act for another project or use owner operations', async sb => {
  const core = sb.core()
  sb.hour(0)
  const [a, b, c] = sb.fleet(core, 3)
  const E = E_OF(0)
  assert.equal(codeOf(() => core.handle(a.key, 'register', {root: b.dir, worktree: b.dir, provider: 'claude', session: 'x'})), 'E_FORBIDDEN')
  assert.equal(a.code('vote', {epoch: E, choice: 'abstain', project: b.id}), 'E_INVALID', 'no actor override field')
  assert.equal(a.code('propose', {epoch: E, shares: split([a, b, c], [40, 30, 30]), reason: 'r', actor: b.id}), 'E_INVALID')
  for (const op of ['approve', 'deny']) assert.equal(a.code(op, {project: b.id}), 'E_FORBIDDEN')
  for (const op of ['projects', 'shutdown']) assert.equal(a.code(op), 'E_FORBIDDEN')
  // acting on a request addressed to another pair of projects
  const req = b.call('request', {epoch: E, from: c.id, points: 3})
  assert.equal(a.code('respond', {epoch: E, id: req.id, action: 'ACCEPT'}), 'E_NOT_FOUND', 'a non-party cannot tell the request exists')
  assert.equal(a.code('cancel', {epoch: E, id: req.id}), 'E_NOT_FOUND', 'a non-party cannot tell the request exists')
  assert.equal(c.call('council').requests[req.id].status, 'REQUESTED')
  // a ballot lands on the caller only
  propose(a, E, [40, 30, 30], [a, b, c])
  sb.hour(0, VOTE)
  vote(b, E, a.id)
  assert.deepEqual(Object.keys(a.call('council').votes), [b.id])
  // a project that never registered in the codex pool cannot touch it
  assert.equal(a.code('vote', {epoch: E, choice: 'abstain', pool: 'codex'}), 'E_NOT_REGISTERED')
  assert.equal(a.code('allocation', {pool: 'codex'}), 'E_NOT_REGISTERED')
})

sbTest('identity edge cases: junction escape, sibling-prefix root, same basename, path case', async sb => {
  const core = sb.core()
  sb.hour(0)
  const outside = sb.repo('evil', 'outside')
  mkdirSync(join(sb.root, 'repos'), {recursive: true})
  const link = join(sb.root, 'repos', 'innocent-link')
  symlinkSync(outside, link, 'junction')
  // Some sessions (an SSH network logon) create junctions Windows will not traverse; there the link is refused outright.
  const traversable = existsSync(join(link, '.git'))
  let viaLink = null
  if (traversable) {
    viaLink = core.handle(sb.enroll, 'register', {root: link, worktree: link, provider: 'claude', session: 'j'})
    assert.equal(viaLink.status, 'PENDING_APPROVAL', 'a junction inside the approved root must not launder an outside repo')
    assert.equal(viaLink.key, null)
  } else {
    assert.throws(() => core.handle(sb.enroll, 'register', {root: link, worktree: link, provider: 'claude', session: 'j'}), {code: 'E_NOT_GIT'}, 'an untraversable junction is refused, never enrolled')
    console.log('NOTE: junctions are not traversable in this session; verified refusal only, approval-through-link step not exercised')
  }
  const sibling = sb.repo('sib', 'repos-evil')
  assert.equal(core.handle(sb.enroll, 'register', {root: sibling, worktree: sibling, provider: 'claude', session: 'k'}).status, 'PENDING_APPROVAL', 'prefix of the approved root is not inside it')
  const x = sb.project(core, 'twin', {dir: sb.repo('twin', 'repos/one')}), y = sb.project(core, 'twin', {dir: sb.repo('twin', 'repos/two')})
  assert.notEqual(x.id, y.id, 'same basename, different location, different project')
  assert.match(x.id, /^twin-[0-9a-f]{6}$/)
  if (process.platform === 'win32') {
    const shout = x.dir.toUpperCase()
    const r = core.handle(x.key, 'register', {root: shout, worktree: shout, provider: 'claude', session: 'case'})
    assert.equal(r.project, x.id, 'case-insensitive path maps to the same project')
  }
  // the owner approves the outside project: it is then a real, separate voter
  if (!traversable) return
  const pend = viaLink.project
  assert.equal(sb.ownerCall(core, 'approve', {project: pend}).status, 'APPROVED')
  const keyed = core.handle(sb.enroll, 'register', {root: link, worktree: link, provider: 'claude', session: 'j2'})
  assert.equal(keyed.status === 'REGISTERED' || keyed.status === 'QUEUED', true, keyed.status)
  assert.ok(keyed.key)
})

// ================================================================ competing proposals
sbTest('competing proposals: exactly one passes both chambers; the revision text is what governs', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 5)
  const E = E_OF(0)
  const X = [30, 40, 10, 10, 10], Y = [10, 50, 10, 20, 10], Z = [10, 10, 60, 10, 10]
  propose(ps[1], E, X, ps)                                    // debate-round proposal by project 1
  propose(ps[2], E, Z, ps)
  sb.hour(0, REVISION)
  propose(ps[1], E, Y, ps)                                    // revision supersedes: ballots count for the author
  sb.hour(0, VOTE)
  vote(ps[3], E, ps[1].id); vote(ps[4], E, ps[2].id); vote(ps[2], E, ps[2].id); vote(ps[0], E, ps[1].id)
  assert.equal(ps[0].call('council').passed, null, '2 votes each: no majority')
  vote(ps[1], E, ps[1].id)
  const v = ps[0].call('council')
  assert.equal(v.passed, ps[1].id)
  assert.deepEqual(v.next, split(ps, Y), 'latest proposal of the winning author')
  assert.equal(ps[0].code('vote', {epoch: E, choice: ps[2].id}), 'E_CONFLICT')
  sb.hour(1, 90)
  const al = ps[2].call('allocation').pools.claude
  assert.equal(al.share, Y[2], 'loser governed by the winner plan')
  assert.equal(al.source, 'carried')
})

sbTest('tie, abstention flood and unknown choices do not pass anything', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 4)
  const E = E_OF(0)
  propose(ps[0], E, [40, 20, 20, 20], ps)
  propose(ps[1], E, [20, 40, 20, 20], ps)
  sb.hour(0, VOTE)
  vote(ps[0], E, ps[0].id); vote(ps[2], E, ps[0].id)
  vote(ps[1], E, ps[1].id); vote(ps[3], E, ps[1].id)
  const v = ps[0].call('council')
  assert.equal(v.passed, null, '2-2 in a roster of 4 is not a strict majority')
  assert.equal(Object.keys(v.votes).length, 4)
  sb.hour(1, 90); touch(ps)
  const al = ps[0].call('allocation').pools.claude
  assert.equal(al.share, 25, 'baseline governs when nothing passed')
  const E1 = E_OF(1)
  sb.hour(1, VOTE)
  for (const p of ps) assert.equal(p.code('vote', {epoch: E1, choice: '__proto__'}), 'E_NOT_FOUND')
  for (const p of ps) vote(p, E1, 'abstain')
  assert.equal(ps[0].call('council').passed, null)
})

// ================================================================ protected reserves
sbTest('protected reserves hold under proposals and transfers (partial accepts, two donors, 100-point asks)', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3, {floors: [30, 33, 0]})          // baseline 34/33/33 -> floors 30/33/0
  const floors = split(ps, [30, 33, 0])
  const E = E_OF(0)
  assert.deepEqual(ps[0].call('council').shares, split(ps, [34, 33, 33]))
  assert.equal(codeOf(() => propose(ps[0], E, [29, 33, 38], ps)), 'E_INVALID', 'plan below own floor')
  assert.equal(codeOf(() => propose(ps[2], E, [34, 32, 34], ps)), 'E_INVALID', 'plan below another project\'s floor')
  assert.equal(codeOf(() => propose(ps[2], E, [30, 33, 36], ps)), 'E_INVALID', 'total 99')
  propose(ps[2], E, [30, 33, 37], ps)                          // exactly at the floors is valid
  const r1 = ps[2].call('request', {epoch: E, from: ps[0].id, points: 5}).id
  assert.equal(ps[0].code('respond', {epoch: E, id: r1, action: 'ACCEPT'}), 'E_CONFLICT', 'full 5 would breach the reserve')
  const accepted = ps[0].call('respond', {epoch: E, id: r1, action: 'ACCEPT', points: 4})
  assert.deepEqual(accepted.council.shares, split(ps, [30, 33, 37]))
  // second request on the same donor, and a donor already sitting on its floor
  const r2 = ps[1].call('request', {epoch: E, from: ps[0].id, points: 1}).id
  assert.equal(ps[0].code('respond', {epoch: E, id: r2, action: 'ACCEPT'}), 'E_CONFLICT')
  const r3 = ps[2].call('request', {epoch: E, from: ps[1].id, points: 2}).id
  assert.equal(ps[1].code('respond', {epoch: E, id: r3, action: 'ACCEPT'}), 'E_CONFLICT', 'second donor at its floor')
  const r4 = ps[1].call('request', {epoch: E, from: ps[2].id, points: 100}).id
  assert.equal(ps[2].code('respond', {epoch: E, id: r4, action: 'ACCEPT'}), 'E_CONFLICT', 'a 100-point ask cannot starve the donor either')
  const r5 = ps[1].call('request', {epoch: E, from: ps[2].id, points: 7}).id
  ps[2].call('respond', {epoch: E, id: r5, action: 'ACCEPT'})
  const final = ps[0].call('council')
  invariants(final.shares, floors)
  assert.deepEqual(final.shares, split(ps, [30, 40, 30]))
  assert.equal(final.requests[r2].status, 'REQUESTED', 'a refused accept leaves the request open')
  // owner reserve above the baseline is capped at the baseline, never above it
  assert.equal(ps[0].call('allocation').pools.claude.floor, 30)
})

sbTest('a counteroffer is re-checked against the reserve when accepted', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3, {floors: [30, 0, 0]})
  const E = E_OF(0)
  const r1 = ps[1].call('request', {epoch: E, from: ps[0].id, points: 3}).id
  const r2 = ps[2].call('request', {epoch: E, from: ps[0].id, points: 3}).id
  ps[0].call('respond', {epoch: E, id: r2, action: 'COUNTER', points: 2})     // offer 2 while 4 points of slack exist
  ps[0].call('respond', {epoch: E, id: r1, action: 'ACCEPT'})                   // slack now 1
  assert.equal(ps[2].code('respond', {epoch: E, id: r2, action: 'ACCEPT'}), 'E_CONFLICT', 'stale counteroffer would breach the reserve')
  let v = ps[0].call('council')
  assert.equal(v.requests[r2].status, 'COUNTERED', 'failed accept rolls back, request stays answerable')
  invariants(v.shares, split(ps, [30, 0, 0]))
  ps[2].call('cancel', {epoch: E, id: r2})
  const r3 = ps[2].call('request', {epoch: E, from: ps[0].id, points: 1}).id
  ps[0].call('respond', {epoch: E, id: r3, action: 'ACCEPT'})
  v = ps[0].call('council')
  assert.equal(v.shares[ps[0].id], 30)
  invariants(v.shares, split(ps, [30, 0, 0]))
})

sbTest('a reserve at the floor survives a passed plan into the next hour; owner floors cap at the baseline', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3, {floors: [90, 0, 0]})            // 90 is capped to the baseline share (34)
  const E = E_OF(0)
  assert.equal(ps[0].call('allocation').pools.claude.floor, 34)
  assert.equal(codeOf(() => propose(ps[1], E, [33, 33, 34], ps)), 'E_INVALID', 'below the capped floor')
  propose(ps[1], E, [34, 33, 33], ps)
  propose(ps[0], E, [34, 10, 56], ps)
  sb.hour(0, VOTE)
  vote(ps[0], E, ps[0].id); vote(ps[2], E, ps[0].id)
  assert.equal(ps[1].call('council').passed, ps[0].id)
  sb.hour(1, 90); touch(ps)
  const E1 = E_OF(1)
  assert.equal(ps[0].call('allocation').pools.claude.share, 34)
  const r = ps[2].call('request', {epoch: E1, from: ps[0].id, points: 1}).id
  assert.equal(ps[0].code('respond', {epoch: E1, id: r, action: 'ACCEPT'}), 'E_CONFLICT', 'plan left the donor exactly at its reserve')
  assert.equal(ps[0].call('respond', {epoch: E1, id: r, action: 'REJECT'}).council.requests[r].status, 'REJECTED')
})

// ================================================================ transfer conflicts
sbTest('transfer races over HTTP: two concurrent accepts against one donor, the reserve holds', async sb => {
  const d = await sb.startDaemon()
  sb.hour(0)
  const ps = await httpFleet(sb, d, 3, {floors: [30, 0, 0]})
  const E = E_OF(0)
  const q = async (p, from, points) => (await d.api(p.key, 'request', {epoch: E, from: from.id, points})).data.id
  const [a, b] = [await q(ps[1], ps[0], 3), await q(ps[2], ps[0], 3)]
  const res = await Promise.all([a, b].map(id => d.api(ps[0].key, 'respond', {epoch: E, id, action: 'ACCEPT'})))
  assert.deepEqual(res.map(r => r.status).sort(), [200, 409], JSON.stringify(res.map(r => r.json)))
  assert.equal(res.find(r => r.status === 409).error.code, 'E_CONFLICT')
  const win = res[0].status === 200 ? ps[1] : ps[2]
  const exp = split(ps, [31, 33, 33]); exp[win.id] += 3
  const v = (await d.api(ps[0].key, 'council')).data
  assert.deepEqual(v.shares, exp)
  invariants(v.shares, {[ps[0].id]: 30})
  // concurrent donor accept vs requester cancel: exactly one outcome
  const c = await q(ps[1], ps[2], 2)
  const race = await Promise.all([d.api(ps[2].key, 'respond', {epoch: E, id: c, action: 'ACCEPT'}), d.api(ps[1].key, 'cancel', {epoch: E, id: c})])
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409])
  const end = (await d.api(ps[0].key, 'council')).data
  assert.ok(['ACCEPTED', 'CANCELLED'].includes(end.requests[c].status))
  const exp2 = {...exp}
  if (end.requests[c].status === 'ACCEPTED') { exp2[ps[2].id] -= 2; exp2[ps[1].id] += 2 }
  assert.deepEqual(end.shares, exp2)
  invariants(end.shares, {[ps[0].id]: 30})
})

sbTest('transfer state machine: cancel/accept/counter races, wrong actors, limits', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const [p0, p1, p2] = ps
  const E = E_OF(0)
  const req = (p, from, points, extra = {}) => p.call('request', {epoch: E, from: from.id, points, ...extra}).id
  const resp = (p, id, args) => p.code('respond', {epoch: E, id, ...args})
  const r1 = req(p1, p0, 5)
  p1.call('cancel', {epoch: E, id: r1})
  assert.equal(resp(p0, r1, {action: 'ACCEPT'}), 'E_CONFLICT', 'accept after cancel')
  assert.equal(p1.code('cancel', {epoch: E, id: r1}), 'E_CONFLICT', 'cancel twice')
  const r2 = req(p1, p0, 3)
  p0.call('respond', {epoch: E, id: r2, action: 'ACCEPT'})
  assert.equal(p1.code('cancel', {epoch: E, id: r2}), 'E_CONFLICT', 'cancel after accept')
  assert.equal(resp(p0, r2, {action: 'ACCEPT'}), 'E_CONFLICT', 'accept twice cannot pay twice')
  assert.equal(p0.call('council').shares[p0.id], 31)
  const r3 = req(p1, p0, 4)
  assert.equal(resp(p1, r3, {action: 'ACCEPT'}), 'E_FORBIDDEN', 'requester cannot accept its own ask')
  assert.equal(resp(p2, r3, {action: 'ACCEPT'}), 'E_NOT_FOUND', 'third party: same as nonexistent')
  assert.equal(resp(p0, r3, {action: 'COUNTER', points: 4}), 'E_INVALID', 'counter must be below the ask')
  assert.equal(resp(p0, r3, {action: 'COUNTER', points: 0}), 'E_INVALID')
  assert.equal(resp(p0, r3, {action: 'ACCEPT', points: 5}), 'E_INVALID', 'cannot grant more than requested')
  p0.call('respond', {epoch: E, id: r3, action: 'COUNTER', points: 2})
  assert.equal(resp(p0, r3, {action: 'ACCEPT'}), 'E_FORBIDDEN', 'donor cannot accept its own counter')
  assert.equal(resp(p0, r3, {action: 'COUNTER', points: 1}), 'E_FORBIDDEN', 'no second counter')
  assert.equal(resp(p2, r3, {action: 'REJECT'}), 'E_NOT_FOUND', 'third party: same as nonexistent')
  p1.call('cancel', {epoch: E, id: r3})
  assert.equal(resp(p1, r3, {action: 'ACCEPT'}), 'E_CONFLICT', 'accepting a counter after cancelling')
  assert.equal(resp(p0, '99', {action: 'ACCEPT'}), 'E_NOT_FOUND')
  assert.equal(p0.code('request', {epoch: E, from: p0.id, points: 1}), 'E_INVALID', 'self request')
  assert.equal(p0.code('request', {epoch: E, from: 'ghost-000000', points: 1}), 'E_INVALID')
  assert.equal(p0.code('request', {epoch: E, from: p1.id, points: 101}), 'E_INVALID')
  assert.equal(p0.code('request', {epoch: E, from: p1.id, points: 1, note: 'w '.repeat(151)}), 'E_INVALID')
  // per-requester ceiling: 20 per hour
  for (let i = 0; i < 20; i++) req(p2, p1, 1)
  assert.equal(p2.code('request', {epoch: E, from: p1.id, points: 1}), 'E_RATE_LIMIT')
  assert.equal(p0.call('request', {epoch: E, from: p1.id, points: 1}).id !== undefined, true, 'other requesters unaffected')
  invariants(p0.call('council').shares)
})

sbTest('open requests expire at the hour boundary and no transfer debt carries over', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const E = E_OF(0)
  const done = ps[1].call('request', {epoch: E, from: ps[0].id, points: 4}).id
  ps[0].call('respond', {epoch: E, id: done, action: 'ACCEPT'})
  const open = ps[2].call('request', {epoch: E, from: ps[0].id, points: 2}).id
  const countered = ps[1].call('request', {epoch: E, from: ps[2].id, points: 3}).id
  ps[2].call('respond', {epoch: E, id: countered, action: 'COUNTER', points: 1})
  assert.deepEqual(ps[0].call('council').shares, split(ps, [30, 37, 33]))
  sb.hour(1, 5)
  assert.equal(ps[0].code('respond', {epoch: E, id: open, action: 'ACCEPT'}), 'E_STALE_EPOCH')
  assert.equal(ps[1].code('respond', {epoch: E, id: countered, action: 'ACCEPT'}), 'E_STALE_EPOCH')
  assert.equal(ps[1].code('cancel', {epoch: E, id: countered}), 'E_STALE_EPOCH')
  const v1 = ps[0].call('council')
  assert.deepEqual(v1.requests, {}, 'fresh epoch has no requests')
  assert.equal(ps[0].code('respond', {epoch: E + 1, id: open, action: 'ACCEPT'}), 'E_NOT_FOUND', 'old ids do not resolve in the new hour')
  assert.deepEqual(v1.shares, split(ps, [34, 33, 33]), 'transfers do not carry; the baseline governs')
  const old = sb.storedState(core, E)
  assert.equal(old.closed, true)
  assert.equal(old.requests[done].status, 'ACCEPTED')
  assert.equal(old.requests[open].status, 'EXPIRED')
  assert.equal(old.requests[countered].status, 'EXPIRED')
})

// ================================================================ agent failure
sbTest('agent failure: a silent project leaves the roster before the first proposal, expired sessions are refused', {cfg: {council: {eligible_minutes: 10}}}, async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 4)
  assert.equal(Object.keys(ps[0].call('council').roster).length, 4)
  for (let t = 70; t <= 1300; t += 60) {             // three agents heartbeat every minute; the fourth died after registering (sessions are ended after 4 x ttl of silence)
    sb.hour(0, t)
    for (const p of ps.slice(0, 3)) p.call('heartbeat', {session: p.reg.session})
  }
  core.tick()                                         // maintenance ends sessions silent for 4 x the 300 s ttl
  const roster = ps[0].call('council').roster
  assert.deepEqual(Object.keys(roster).sort(), ps.slice(0, 3).map(p => p.id).sort(), 'dead project dropped while the roster is open')
  assert.equal(sb.ownerCall(core, 'projects').projects.find(p => p.id === ps[3].id).active, 0, 'its session expired')
  assert.equal(ps[3].code('heartbeat', {session: ps[3].reg.session}), 'E_NOT_REGISTERED', 'expired session must re-register')
  // re-registering with the same session id revives it
  const back = core.handle(ps[3].key, 'register', {root: ps[3].dir, worktree: ps[3].dir, provider: 'claude', session: ps[3].reg.session})
  assert.equal(back.project, ps[3].id)
  assert.equal(ps[3].call('heartbeat', {session: ps[3].reg.session}).session, ps[3].reg.session)
  assert.equal(Object.keys(ps[0].call('council').roster).length, 4, 'a returning project rejoins before the first proposal')
})

sbTest('agent failure: a project that dies after the roster froze stays in it and counts against the majority', {cfg: {council: {eligible_minutes: 10}}}, async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 4)
  const E = E_OF(0)
  sb.hour(0, 100)
  propose(ps[0], E, [40, 20, 20, 20], ps)                  // first proposal freezes the roster of 4
  sb.hour(0, VOTE)                                         // projects[3] has been silent for 40 minutes
  vote(ps[0], E, ps[0].id); vote(ps[1], E, ps[0].id)
  const v = ps[0].call('council')
  assert.equal(Object.keys(v.roster).length, 4, 'frozen roster keeps the stale project')
  assert.equal(v.passed, null, '2 of 4 is not a strict majority, the dead project counts as a non-yes')
  vote(ps[2], E, ps[0].id)
  assert.equal(ps[0].call('council').passed, ps[0].id, '3 of 4 passes without the dead agent')
  assert.equal(ps[3].code('vote', {epoch: E, choice: ps[0].id}), 'E_CONFLICT')
  // next hour: the dead project is no longer eligible, the survivors form a fresh 3-project roster on the baseline
  sb.hour(1, 10)
  touch(ps.slice(0, 3))
  const v1 = ps[0].call('council')
  assert.deepEqual(Object.keys(v1.roster).sort(), ps.slice(0, 3).map(p => p.id).sort())
  assert.equal(v1.source, 'carried:adapted', 'a plan for 4 projects adapts to a roster of 3 (0.9)')
  invariants(v1.shares)
})

// ================================================================ restart recovery

sbTest('restart mid-vote and mid-transfer: ballots, counteroffers and idempotency records survive; uncommitted work does not', async sb => {
  let core = sb.core()
  sb.hour(0)
  let ps = sb.fleet(core, 3)
  const E = E_OF(0)
  propose(ps[0], E, [50, 30, 20], ps)
  const req = ps[1].call('request', {epoch: E, from: ps[2].id, points: 5}).id
  ps[2].call('respond', {epoch: E, id: req, action: 'COUNTER', points: 2})
  sb.hour(0, VOTE)
  ps[0].call('vote', {epoch: E, choice: ps[0].id}, 'k-v')
  // a transaction that never commits (crash mid-write) must vanish on restart
  core.db.exec('BEGIN IMMEDIATE')
  core.db.exec("UPDATE councils SET state='{}'")
  sb.closeCore(core)
  core = sb.core(); ps = rebind(sb, ps, core)
  let v = ps[1].call('council')
  assert.deepEqual(v.votes, {[ps[0].id]: ps[0].id})
  assert.equal(v.requests[req].status, 'COUNTERED')
  assert.equal(v.requests[req].counter, 2)
  assert.equal(ps[0].call('vote', {epoch: E, choice: ps[0].id}, 'k-v').replayed, true, 'idempotency record survives restart')
  assert.equal(Object.keys(ps[1].call('council').votes).length, 1)
  sb.closeCore(core); core = sb.core(); ps = rebind(sb, ps, core)       // restart again, still mid-vote
  vote(ps[1], E, ps[0].id)
  assert.equal(ps[1].call('council').passed, ps[0].id)
  sb.closeCore(core); core = sb.core(); ps = rebind(sb, ps, core)       // restart after the plan passed, transfer still open
  ps[1].call('respond', {epoch: E, id: req, action: 'ACCEPT'})
  v = ps[2].call('council')
  assert.deepEqual(v.shares, split(ps, [34, 35, 31]))
  assert.equal(v.passed, ps[0].id)
  assert.deepEqual(v.next, split(ps, [50, 30, 20]))
  sb.hour(1, 90)
  assert.equal(ps[2].call('allocation').pools.claude.share, 20, 'the plan that passed before the restarts governs the next hour')
})

sbTest('hard crash (SIGKILL) mid-vote and mid-transfer: the daemon recovers from the WAL', async sb => {
  let d = await sb.startDaemon()
  sb.hour(0)
  const ps = await httpFleet(sb, d, 3)
  const E = E_OF(0)
  const api = (p, op, args, key) => d.api(p.key, op, args, {key})
  assert.equal((await api(ps[0], 'propose', {epoch: E, shares: split(ps, [50, 30, 20]), reason: 'crash test'})).ok, true)
  const req = (await api(ps[1], 'request', {epoch: E, from: ps[2].id, points: 5})).data.id
  assert.equal((await api(ps[2], 'respond', {epoch: E, id: req, action: 'COUNTER', points: 2})).ok, true)
  sb.hour(0, VOTE)
  assert.equal((await api(ps[0], 'vote', {epoch: E, choice: ps[0].id}, 'kv')).ok, true)
  await d.kill()
  d = await sb.startDaemon()
  const v = (await api(ps[1], 'council', {})).data
  assert.deepEqual(v.votes, {[ps[0].id]: ps[0].id})
  assert.equal(v.requests[req].status, 'COUNTERED')
  const replay = await api(ps[0], 'vote', {epoch: E, choice: ps[0].id}, 'kv')
  assert.equal(replay.data.replayed, true)
  assert.equal((await api(ps[1], 'vote', {epoch: E, choice: ps[0].id})).data.council.passed, ps[0].id)
  assert.equal((await api(ps[1], 'respond', {epoch: E, id: req, action: 'ACCEPT'})).ok, true)
  assert.deepEqual((await api(ps[2], 'council', {})).data.shares, split(ps, [34, 35, 31]))
})

// ================================================================ late arrivals
sbTest('late arrivals: before the first proposal joins this hour; afterwards waits for the next hour', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const E = E_OF(0)
  ps[0].call('statement', {epoch: E, task: 'warmup'})          // statements do not freeze the roster
  sb.hour(0, 200)
  const early = sb.project(core, 'early')
  assert.equal(early.reg.status, 'REGISTERED')
  assert.equal(Object.keys(ps[0].call('council').roster).length, 4)
  const all = [...ps, early]
  propose(ps[0], E, [40, 20, 20, 20], all)                      // first proposal freezes the roster
  sb.hour(0, 300)
  const late = sb.project(core, 'late')
  assert.equal(late.reg.status, 'QUEUED')
  assert.equal(Object.hasOwn(late.call('council').roster, late.id), false)
  assert.equal(late.call('allocation').pools.claude.share, null)
  // an outside-root project approved by the owner after the freeze also waits
  const outsider = sb.repo('outsider', 'outside')
  const pend = core.handle(sb.enroll, 'register', {root: outsider, worktree: outsider, provider: 'claude', session: 'o1'})
  assert.equal(pend.status, 'PENDING_APPROVAL')
  sb.ownerCall(core, 'approve', {project: pend.project})
  const o = core.handle(sb.enroll, 'register', {root: outsider, worktree: outsider, provider: 'claude', session: 'o1'})
  assert.equal(o.status, 'QUEUED')
  const outsiderActor = sb.actor(core, o.project, o.key, outsider, o)
  for (const p of [late, outsiderActor]) {
    assert.equal(p.code('statement', {epoch: E, task: 'x'}), 'E_FORBIDDEN')
    assert.equal(p.code('propose', {epoch: E, shares: split(all, [25, 25, 25, 25]), reason: 'x'}), 'E_FORBIDDEN')
    assert.equal(p.code('request', {epoch: E, from: ps[0].id, points: 1}), 'E_FORBIDDEN')
  }
  sb.hour(0, VOTE)
  assert.equal(late.code('vote', {epoch: E, choice: ps[0].id}), 'E_FORBIDDEN')
  vote(ps[0], E, ps[0].id); vote(ps[1], E, ps[0].id); vote(early, E, ps[0].id)
  assert.equal(ps[0].call('council').passed, ps[0].id, '3 of the 4 frozen roster members')
  assert.equal(late.code('vote', {epoch: E, choice: ps[0].id}), 'E_FORBIDDEN', 'a latecomer stays out even after the pass')
  // next hour: everyone, including the latecomers, is in the roster
  sb.hour(1, 90)
  touch([...all, late, outsiderActor])
  const v = ps[0].call('council')
  assert.equal(Object.keys(v.roster).length, 6)
  assert.equal(late.call('allocation').pools.claude.status, 'REGISTERED')
  assert.notEqual(late.call('allocation').pools.claude.share, null)
  invariants(v.shares)
  assert.equal(v.source, 'carried:adapted', 'a plan drawn for 4 projects adapts to 6 (0.9)')
  propose(late, E_OF(1), [10, 10, 10, 10, 10, 50], [...all, late, outsiderActor])
})

// ================================================================ clock changes
sbTest('clock moved backwards: every council op fails E_CLOCK, nothing mutates, work resumes when the clock returns', async sb => {
  const core = sb.core()
  sb.hour(5)
  const ps = sb.fleet(core, 3)
  const E = E_OF(5)
  propose(ps[0], E, [40, 30, 30], ps)
  sb.hour(5, VOTE)
  vote(ps[1], E, ps[0].id)
  const before = JSON.stringify(sb.councilRows(core))
  sb.hour(4, 100)
  for (const epoch of [E - 1, E]) {
    const args = {
      statement: {epoch, task: 'x'}, propose: {epoch, shares: split(ps, [40, 30, 30]), reason: 'r'}, vote: {epoch, choice: 'abstain'},
      request: {epoch, from: ps[1].id, points: 1}, respond: {epoch, id: '1', action: 'ACCEPT'}, cancel: {epoch, id: '1'}, council: {}, allocation: {}}
    for (const [op, a] of Object.entries(args)) assert.equal(ps[2].code(op, a), 'E_CLOCK', `${op} epoch ${epoch}`)
  }
  assert.equal(JSON.stringify(sb.councilRows(core)), before, 'a refused op leaves every council row byte-identical')
  // operations that do not touch councils keep working while the clock is wrong
  assert.equal(ps[2].call('health').ok, true)
  assert.ok(ps[2].call('usage').pools)
  assert.equal(ps[2].call('report', {event: 'during-skew', tokens: 5, tasks: 1}).recorded, true)
  assert.ok(ps[2].call('checkpoint', {label: 'skew', summary: 'clock went backwards'}).id)
  sb.hour(5, VOTE + 30)
  vote(ps[2], E, ps[0].id)
  const v = ps[0].call('council')
  assert.equal(v.passed, ps[0].id)
  assert.equal(Object.keys(v.votes).length, 2, 'ballot cast before the skew survived it')
})

sbTest('clock jumps forward several hours: the plan carries only from the immediately previous hour', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const E0 = E_OF(0)
  const open = ps[1].call('request', {epoch: E0, from: ps[0].id, points: 3}).id
  propose(ps[0], E0, [50, 30, 20], ps)
  sb.hour(0, VOTE)
  vote(ps[0], E0, ps[0].id); vote(ps[1], E0, ps[0].id)
  assert.equal(ps[2].call('council').passed, ps[0].id)
  // three hours later, nothing happened in between (daemon down, laptop asleep, clock stepped)
  sb.hour(3, 90); touch(ps)
  const v3 = ps[0].call('council')
  assert.equal(v3.epoch, E_OF(3))
  assert.equal(v3.source, 'baseline', 'plan from hour 0 is too old to govern hour 3')
  assert.deepEqual(v3.shares, split(ps, [34, 33, 33]))
  assert.deepEqual(sb.councilRows(core).map(r => r.epoch), [E0, E_OF(3)], 'no phantom epochs invented for the skipped hours')
  const old = sb.storedState(core, E0)
  assert.equal(old.closed, true)
  assert.equal(old.requests[open].status, 'EXPIRED', 'open requests expire when the epoch is closed late')
  sb.hour(4, 90); touch(ps)
  assert.deepEqual(ps[0].call('council').shares, split(ps, [34, 33, 33]), 'the baseline, not the stale plan, carries on')
})

sbTest('clock jumps forward after a carried hour: skipping the hour after it still resets', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const E0 = E_OF(0)
  propose(ps[0], E0, [50, 30, 20], ps)
  sb.hour(0, VOTE)
  vote(ps[0], E0, ps[0].id); vote(ps[1], E0, ps[0].id)
  sb.hour(1, 90); touch(ps)
  assert.equal(ps[0].call('allocation').pools.claude.share, 50, 'immediately previous hour carries')
  sb.hour(3, 90); touch(ps)                       // hour 2 never observed
  const v = ps[0].call('council')
  assert.equal(v.source, 'baseline')
  assert.deepEqual(v.shares, split(ps, [34, 33, 33]))
})

sbTest('BUG: stepping the clock back inside the hour must not reopen the ballot after votes were cast', {}, async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const E = E_OF(0)
  propose(ps[0], E, [40, 30, 30], ps)
  sb.hour(0, VOTE)
  vote(ps[1], E, 'abstain')
  sb.hour(0, 50)                                  // wall clock stepped back 40 minutes, same UTC hour
  const code = ps[2].code('propose', {epoch: E, shares: split(ps, [10, 10, 80]), reason: 'late takeover attempt'})
  assert.ok(code, 'a proposal after a ballot was cast must be refused (E_CLOCK or E_PHASE)')
  assert.equal(Object.keys(ps[0].call('council').proposals).length, 1)
})

// ================================================================ partial provider outage
sbTest('partial provider outage: broken Claude telemetry never blocks the Codex pool or either council', async sb => {
  const core = sb.core()
  sb.hour(0)
  const T = T0 + DEBATE
  const codexLine = (at, used) => JSON.stringify({timestamp: new Date(at * 1000).toISOString(), payload: {type: 'token_count', rate_limits: {
    primary: {used_percent: used, window_minutes: 300, resets_at: T0 + 9000}, secondary: {used_percent: 12, window_minutes: 10080, resets_at: T0 + 400000}}}})
  sb.writeCodexLog(['not json at all', '{"rate_limits":', JSON.stringify({payload: {rate_limits: {primary: null}}}), codexLine(T - 30, 17)])
  const win = (at, used, reset) => ({used_percentage: used, captured_at: at, resets_at: reset})
  const goodCache = (now, five = {}) => ({updated_at: now, windows: {five_hour: {...win(now - 5, 20, now + 9000), ...five}, seven_day: win(now - 5, 30, now + 400000)}})
  const ps = sb.fleet(core, 3)
  const codexJoin = p => core.handle(p.key, 'register', {root: p.dir, worktree: p.dir, provider: 'codex', session: 'cx-' + p.id.slice(0, 4)})
  ps.forEach(codexJoin)
  const claudeRows = () => core.db.prepare("SELECT count(*) n FROM telemetry WHERE pool='claude' AND win='five_hour'").get().n
  const broken = [
    ['missing cache', null],
    ['empty file', ''],
    ['truncated json', '{"windows":'],
    ['json null', 'null'],
    ['json array', '[]'],
    ['windows null', {windows: null}],
    ['windows junk', {windows: {five_hour: 'x', seven_day: 5}}],
    ['used above 100', goodCache(T, {used_percentage: 150})],
    ['used negative', goodCache(T, {used_percentage: -5})],
    ['used as string', goodCache(T, {used_percentage: '20'})],
    ['reset in the past', goodCache(T, {resets_at: T - 10})],
    ['captured in the future', goodCache(T, {captured_at: T + 99999})],
  ]
  const check = label => {
    core.tick()
    const u = ps[0].call('usage').pools
    assert.equal(u.claude.ready, false, label)
    assert.equal(u.codex.ready, true, label + ': codex unaffected')
    assert.equal(u.codex.windows.five_hour.used, 17)
    assert.equal(ps[1].call('health').ok, true)
    assert.equal(ps[1].call('council').pool, 'claude', label + ': claude council still serves')
    assert.equal(ps[1].call('council', {pool: 'codex'}).pool, 'codex')
    return u
  }
  for (const [label, content] of broken) {
    if (content !== null) sb.writeClaudeCache(content)
    const u = check(label)
    assert.ok(Object.values(u.claude.windows).some(w => w.state === 'unknown'), label)
  }
  assert.equal(claudeRows(), 0, 'garbage never reaches the five_hour telemetry history')
  // a project registering while Claude telemetry is dead is told so, and in Codex it is not
  sb.writeClaudeCache(''); core.tick()
  const degr = sb.project(core, 'degr')
  assert.equal(degr.reg.status, 'DEGRADED')
  assert.equal(core.handle(degr.key, 'register', {root: degr.dir, worktree: degr.dir, provider: 'codex', session: 'cx-degr'}).status, 'REGISTERED')
  const all = [...ps, degr]
  // stale and full windows are reported as such, never as ready
  sb.writeClaudeCache(goodCache(T, {captured_at: T - 1000}))
  assert.equal(check('stale').claude.windows.five_hour.state, 'stale')
  sb.writeClaudeCache(goodCache(T, {used_percentage: 100}))
  assert.equal(check('exhausted').claude.windows.five_hour.state, 'current')
  sb.writeClaudeCache({updated_at: T, windows: {five_hour: win(T - 5, 20, T + 9000)}})
  const half = check('one window only').claude.windows
  assert.equal(half.five_hour.state, 'current'); assert.equal(half.seven_day.state, 'unknown')
  // both councils run a complete cycle while Claude is down; their outcomes are independent
  const E = E_OF(0)
  all[0].call('propose', {epoch: E, shares: split(all, [40, 20, 20, 20]), reason: 'claude plan'})
  all[1].call('propose', {pool: 'codex', epoch: E, shares: split(all, [20, 40, 20, 20]), reason: 'codex plan'})
  sb.hour(0, VOTE)
  for (const p of all.slice(0, 3)) { p.call('vote', {epoch: E, choice: all[0].id}); p.call('vote', {pool: 'codex', epoch: E, choice: all[1].id}) }
  assert.equal(all[3].call('council').passed, all[0].id)
  assert.equal(all[3].call('council', {pool: 'codex'}).passed, all[1].id)
  sb.hour(1, 90); touch(all)
  const al = all[0].call('allocation').pools
  assert.equal(al.claude.share, 40); assert.equal(al.codex.share, 20)
  assert.equal(all[1].call('allocation').pools.codex.share, 40)
  // recovery without a restart, then the opposite outage: Codex logs vanish, Claude is healthy
  sb.writeClaudeCache(goodCache(T0 + HOUR + 90))
  rmSync(join(sb.root, 'codex'), {recursive: true, force: true})
  core.tick()
  const u = ps[0].call('usage').pools
  assert.equal(u.claude.ready, true)
  assert.equal(u.codex.ready, false)
  assert.equal(all[0].call('council', {pool: 'codex'}).pool, 'codex')
  assert.ok(all[0].call('economics').pools.claude, 'economics tolerates telemetry gaps')
})

// ================================================================ hostile input to the council core
sbTest('BUG: schema additionalProperties:false is bypassed by inherited property names', {}, async sb => {
  const core = sb.core()
  sb.hour(0)
  const [a] = sb.fleet(core, 1)
  for (const extra of ['{"constructor":"x"}', '{"toString":1}', '{"__proto__":{"a":1}}', '{"hasOwnProperty":true}'])
    assert.equal(a.code('health', JSON.parse(extra)), 'E_INVALID', extra)
})

sbTest('BUG: prototype-chain names resolve as request ids', {}, async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 2)
  const E = E_OF(0)
  assert.equal(ps[0].code('respond', {epoch: E, id: '99', action: 'ACCEPT'}), 'E_NOT_FOUND')
  for (const id of ['valueOf', 'toString']) assert.equal(ps[0].code('respond', {epoch: E, id, action: 'ACCEPT'}), 'E_NOT_FOUND', id)
})

// ================================================================ database corruption and recovery
const FAIL_CLOSED = /not a database|malformed|corrupt|newer than this build|integrity/i
async function assertFailsClosed(sb, label) {
  const r = await runDaemon(sb)
  assert.notEqual(r.code, null, `${label}: daemon must exit, not start serving on a damaged database (out: ${r.out.slice(0, 200)})`)
  assert.notEqual(r.code, 0, label)
  assert.equal(r.listening, false)
  assert.match(r.out + r.err, FAIL_CLOSED, `${label}: error must say what is wrong`)
  return r
}

sbTest('corrupt database (garbage bytes) with the daemon stopped: fails closed, file untouched', async sb => {
  const {core} = seedDb(sb)
  sb.closeCore(core)
  writeFileSync(sb.paths.db, Buffer.alloc(8192, 0x41))
  const before = sha(sb.paths.db)
  await assertFailsClosed(sb, 'garbage')
  assert.equal(sha(sb.paths.db), before, 'the damaged file was not replaced by an empty database')
  assert.deepEqual(readdirSync(sb.paths.data).filter(f => f.endsWith('.sqlite')), ['manager.sqlite'])
})

sbTest('truncated database (40% of its pages) with the daemon stopped: fails closed, file untouched', async sb => {
  const {core} = seedDb(sb)
  sb.closeCore(core)
  const size = statSync(sb.paths.db).size
  assert.ok(size > 100000, 'seed is large enough to span many pages')
  truncateSync(sb.paths.db, Math.floor(size * 0.4))
  const before = sha(sb.paths.db)
  await assertFailsClosed(sb, 'truncated')
  assert.equal(sha(sb.paths.db), before)
})

sbTest('BUG: a zero-byte database file is silently re-initialised', {}, async sb => {
  const {core} = seedDb(sb)
  sb.closeCore(core)
  truncateSync(sb.paths.db, 0)
  const r = await runDaemon(sb)
  assert.notEqual(r.code, null, 'daemon must refuse to start on an emptied database file instead of silently resetting')
  assert.notEqual(r.code, 0)
  assert.equal(statSync(sb.paths.db).size, 0)
})

sbTest('database from a newer build is refused, not downgraded', async sb => {
  const {core} = seedDb(sb)
  sb.closeCore(core)
  const db = new DatabaseSync(sb.paths.db)
  db.exec('PRAGMA user_version=99')
  db.close()
  const r = await assertFailsClosed(sb, 'newer schema')
  assert.match(r.out + r.err, /newer than this build/)
  const chk = new DatabaseSync(sb.paths.db, {readOnly: true})
  assert.equal(chk.prepare('PRAGMA user_version').get().user_version, 99)
  assert.equal(chk.prepare('SELECT count(*) n FROM projects').get().n, 3, 'data intact')
  chk.close()
})

sbTest('a store.backup snapshot restores a corrupted database; ballots before the backup survive, later ones are lost', async sb => {
  const {core, ps, E} = seedDb(sb)
  const file = backup(sb.paths, null, 'adv')                   // own connection while the daemon core is live (WAL content included)
  assert.ok(readdirSync(sb.paths.backups).includes(file.split(/[\\/]/).pop()))
  vote(ps[2], E, ps[0].id)                                      // 2 of 3: passes, but only AFTER the backup
  assert.equal(ps[0].call('council').passed, ps[0].id)
  sb.closeCore(core)
  const snap = new DatabaseSync(file, {readOnly: true})
  assert.equal(snap.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(snap.prepare('SELECT count(*) n FROM projects').get().n, 3)
  snap.close()
  writeFileSync(sb.paths.db, Buffer.alloc(8192, 0x41))
  for (const ext of ['-wal', '-shm']) rmSync(sb.paths.db + ext, {force: true})
  await assertFailsClosed(sb, 'corrupted before restore')
  copyFileSync(file, sb.paths.db)
  const core2 = sb.core()
  const ps2 = rebind(sb, ps, core2)
  const v = ps2[0].call('council')                               // original project keys still authenticate
  assert.deepEqual(v.votes, {[ps[1].id]: ps[0].id}, 'state as of the backup')
  assert.equal(v.passed, null)
  assert.equal(Object.keys(v.proposals).length, 1)
  assert.equal(Object.keys(v.roster).length, 3)
  vote(ps2[2], E, ps[0].id)                                      // the lost ballot can simply be cast again
  assert.equal(ps2[0].call('council').passed, ps[0].id)
  assert.equal(ps2[0].call('checkpoints').checkpoints.length, 20, 'checkpoint history restored')
})

// ================================================================ unauthorized and hostile HTTP
sbTest('unauthorized and hostile HTTP requests get deterministic error codes', async sb => {
  const d = await sb.startDaemon()
  sb.hour(0)
  const [A, B, C] = await httpFleet(sb, d, 3)
  const E = E_OF(0)
  const J = {'Content-Type': 'application/json'}
  const post = (token, op, body = {}, {headers = {}, host, rawBody} = {}) => raw(sb.port, {
    path: '/v1/' + op, host, body: rawBody ?? JSON.stringify(body), headers: {...J, ...(token ? {Authorization: 'Bearer ' + token} : {}), ...headers}})
    .catch(e => { e.message += ` [${op} host=${host} headers=${Object.keys(headers)}]`; throw e })
  const want = (label, r, status, code) => { assert.equal(r.status, status, `${label}: ${r.text.slice(0, 200)}`); assert.equal(r.json?.error?.code, code, label); assert.equal(r.json?.ok, false) }
  const vote1 = {epoch: E, choice: 'abstain'}

  // --- authentication
  want('no token', await post(null, 'allocation'), 401, 'E_AUTH')
  want('no token, mutation', await post(null, 'vote', vote1), 401, 'E_AUTH')
  want('garbage token', await post('abc', 'allocation'), 401, 'E_AUTH')
  want('unknown 64-hex token', await post('0'.repeat(64), 'allocation'), 401, 'E_AUTH')
  want('uppercase token', await post(A.key.toUpperCase(), 'allocation'), 401, 'E_AUTH')
  want('token with a leading character', await post('x' + A.key, 'allocation'), 401, 'E_AUTH')
  want('basic scheme', await post(null, 'allocation', {}, {headers: {Authorization: 'Basic ' + A.key}}), 401, 'E_AUTH')
  want('token in query string', await raw(sb.port, {path: `/v1/allocation?token=${A.key}`, headers: J, body: '{}'}), 404, 'E_NOT_FOUND')
  want('capabilities need a token', await post(null, 'capabilities'), 401, 'E_AUTH')
  // --- role confusion
  want('enroll token on project op', await post(sb.enroll, 'vote', vote1), 409, 'E_NOT_REGISTERED')
  want('enroll token on allocation', await post(sb.enroll, 'allocation'), 409, 'E_NOT_REGISTERED')
  want('owner token on project op', await post(sb.owner, 'vote', vote1), 409, 'E_NOT_REGISTERED')
  for (const op of ['projects', 'approve', 'deny', 'shutdown']) {
    const body = op === 'approve' || op === 'deny' ? {project: B.id} : {}
    want(`project token on owner op ${op}`, await post(A.key, op, body), 403, 'E_FORBIDDEN')
    want(`enroll token on owner op ${op}`, await post(sb.enroll, op, body), 403, 'E_FORBIDDEN')
    want(`no token on owner op ${op}`, await post(null, op, body), 401, 'E_AUTH')
  }
  want('project key registering another project', await post(A.key, 'register', {root: B.dir ?? sb.repo('zz'), provider: 'claude', session: 'x'}), 403, 'E_FORBIDDEN')
  want('owner bounds: weight 0', await post(sb.owner, 'approve', {project: B.id, weight: 0}), 400, 'E_INVALID')
  want('owner bounds: floor 101', await post(sb.owner, 'approve', {project: B.id, floor: 101}), 400, 'E_INVALID')
  want('owner unknown project', await post(sb.owner, 'approve', {project: 'ghost-000000'}), 404, 'E_NOT_FOUND')
  // --- browser and DNS-rebinding defences (checked before authentication)
  want('Origin header', await post(A.key, 'allocation', {}, {headers: {Origin: 'http://evil.example'}}), 403, 'E_FORBIDDEN')
  want('Origin null', await post(A.key, 'allocation', {}, {headers: {Origin: 'null'}}), 403, 'E_FORBIDDEN')
  want('Origin without token', await post(null, 'allocation', {}, {headers: {Origin: 'http://x'}}), 403, 'E_FORBIDDEN')
  for (const host of ['localhost:' + sb.port, '127.0.0.1', `127.0.0.1:${sb.port + 1}`, 'evil.example', `evil.example:${sb.port}`, `[::1]:${sb.port}`])
    want('Host ' + host, await post(A.key, 'allocation', {}, {host}), 403, 'E_FORBIDDEN')
  // --- request shape
  want('oversize 20KB', await post(A.key, 'propose', {epoch: E, shares: {}, reason: 'x'.repeat(20000)}), 413, 'E_TOO_LARGE')
  want('oversize 400KB', await post(A.key, 'checkpoint', {label: 'x', summary: 'y'.repeat(400000)}), 413, 'E_TOO_LARGE')
  want('just under the cap but over the field limit', await post(A.key, 'propose', {epoch: E, shares: {}, reason: 'x'.repeat(5000)}), 400, 'E_INVALID')
  want('malformed JSON', await post(A.key, 'vote', null, {rawBody: '{"epoch":'}), 400, 'E_INVALID')
  want('not JSON at all', await post(A.key, 'vote', null, {rawBody: 'epoch=1&choice=abstain'}), 400, 'E_INVALID')
  for (const body of ['[]', '5', '"x"', 'true']) want('non-object body ' + body, await post(A.key, 'vote', null, {rawBody: body}), 400, 'E_INVALID')
  want('empty object missing fields', await post(A.key, 'vote', {}), 400, 'E_INVALID')
  want('extra field', await post(A.key, 'vote', {...vote1, project: B.id}), 400, 'E_INVALID')
  want('wrong type', await post(A.key, 'vote', {epoch: '5', choice: 'abstain'}), 400, 'E_INVALID')
  want('float epoch', await post(A.key, 'vote', {epoch: 1.5, choice: 'abstain'}), 400, 'E_INVALID')
  want('content-type text/plain', await post(A.key, 'vote', null, {rawBody: JSON.stringify(vote1), headers: {'Content-Type': 'text/plain'}}), 400, 'E_INVALID')
  want('bad idempotency key', await post(A.key, 'report', {event: 'e1'}, {headers: {'Idempotency-Key': 'bad key!'}}), 400, 'E_INVALID')
  want('long idempotency key', await post(A.key, 'report', {event: 'e1'}, {headers: {'Idempotency-Key': 'k'.repeat(129)}}), 400, 'E_INVALID')
  // --- routing
  want('unknown operation', await post(A.key, 'nosuchop'), 400, 'E_UNSUPPORTED')
  want('capitalised path', await post(A.key, 'Allocation'), 404, 'E_NOT_FOUND')
  want('path traversal', await raw(sb.port, {path: '/v1/../v1/allocation', headers: {...J, Authorization: 'Bearer ' + A.key}, body: '{}'}), 404, 'E_NOT_FOUND')
  want('no operation', await raw(sb.port, {path: '/v1/', headers: J, body: '{}'}), 404, 'E_NOT_FOUND')
  want('other prefix', await raw(sb.port, {path: '/admin', headers: J, body: '{}'}), 404, 'E_NOT_FOUND')
  want('GET on a state op', await raw(sb.port, {method: 'GET', path: '/v1/allocation', headers: {Authorization: 'Bearer ' + A.key}}), 400, 'E_UNSUPPORTED')
  want('PUT', await raw(sb.port, {method: 'PUT', path: '/v1/vote', headers: {...J, Authorization: 'Bearer ' + A.key}, body: JSON.stringify(vote1)}), 400, 'E_UNSUPPORTED')
  const ver = await raw(sb.port, {method: 'GET', path: '/v1/version'})
  assert.equal(ver.status, 200)
  assert.equal(ver.json.ok, true)
  assert.equal(ver.headers['cache-control'], 'no-store')
  // none of the hostile requests above changed anything
  const view = (await d.api(A.key, 'council')).data
  assert.deepEqual(view.votes, {})
  assert.deepEqual(view.requests, {})

  // --- denial and re-approval revoke credentials
  assert.equal((await d.api(sb.owner, 'deny', {project: B.id})).data.status, 'DENIED')
  want('denied project key', await post(B.key, 'allocation'), 401, 'E_AUTH')
  const reenroll = (await d.api(sb.enroll, 'register', {root: sb.repo('app2'), worktree: sb.repo('app2'), provider: 'claude', session: 'again'})).data
  assert.equal(reenroll.status, 'DENIED')
  assert.equal(reenroll.key, null)
  assert.equal((await d.api(sb.owner, 'approve', {project: B.id})).data.status, 'APPROVED')
  want('old key stays dead after re-approval', await post(B.key, 'allocation'), 401, 'E_AUTH')
  const fresh = (await d.api(sb.enroll, 'register', {root: sb.repo('app2'), worktree: sb.repo('app2'), provider: 'claude', session: 'again'})).data
  assert.ok(fresh.key && fresh.key !== B.key)
  assert.equal((await d.api(fresh.key, 'allocation')).ok, true)
  // --- a pending (unapproved) project can neither obtain a key nor act
  const out = sb.repo('stranger', 'outside')
  const pend = (await d.api(sb.enroll, 'register', {root: out, worktree: out, provider: 'claude', session: 'p'})).data
  assert.equal(pend.status, 'PENDING_APPROVAL'); assert.equal(pend.key, null)
  // --- diagnostics never leak other projects' activity to non-owners
  const diag = (await d.api(C.key, 'diagnostics')).data
  assert.ok(diag.recent_audit.every(r => r.actor === C.id || r.actor === 'other'))
  assert.ok(!JSON.stringify(diag).includes(A.key))
  // --- rate limiting is per credential and returns the deterministic code (kept last: it burns A's minute budget)
  const burst = []
  for (let i = 0; i < 4; i++) burst.push(...await Promise.all(Array.from({length: 65}, () => post(A.key, 'health'))))
  const limited = burst.filter(r => r.status === 429)
  assert.ok(limited.length > 0, 'a 260-request burst in one minute must trip the 120/min limit')
  assert.ok(limited.every(r => r.json.error.code === 'E_RATE_LIMIT'))
  assert.equal((await post(C.key, 'health')).status, 200, 'other credentials unaffected')
  assert.equal((await raw(sb.port, {method: 'GET', path: '/v1/version'})).status, 200, 'daemon survived everything')
})

// ================================================================ cross-boundary governance
sbTest('cross-boundary governance: a plan governs the whole next hour, carries while nothing passes, resets after a gap', async sb => {
  const core = sb.core()
  sb.hour(0)
  const ps = sb.fleet(core, 3)
  const E0 = E_OF(0)
  const P = [50, 30, 20], Q = [20, 60, 20]
  const share = (p, pool = 'claude') => p.call('allocation').pools[pool]
  propose(ps[0], E0, P, ps)
  sb.hour(0, VOTE)
  vote(ps[0], E0, ps[0].id)
  sb.setClock(T0 + HOUR - 1)                                   // last second of the hour
  vote(ps[1], E0, ps[0].id)
  const now0 = share(ps[0])
  assert.equal(now0.share, 34, 'a plan that just passed does not change the hour it passed in')
  assert.equal(now0.next, 50)
  sb.setClock(T0 + HOUR)                                       // first second of the next hour
  assert.equal(ps[2].code('vote', {epoch: E0, choice: ps[0].id}), 'E_STALE_EPOCH', 'a ballot for the closed hour is stale')
  core.tick()                                                  // the daemon\'s own minute tick performs the rollover
  assert.deepEqual(sb.councilRows(core).map(r => r.epoch), [E0, E0 + 1])
  assert.equal(sb.storedState(core, E0).closed, true)
  // hour 1: P governs from the first second to the last
  for (const sec of [0, 600, 1500, 2700]) {
    sb.hour(1, sec)
    ps.forEach((p, i) => { const a = share(p); assert.equal(a.share, P[i], `hour 1 +${sec}s project ${i}`); assert.equal(a.source, 'carried') })
    touch(ps)
  }
  sb.hour(1, 3000)
  const req = ps[1].call('request', {epoch: E_OF(1), from: ps[0].id, points: 5}).id
  ps[0].call('respond', {epoch: E_OF(1), id: req, action: 'ACCEPT'})
  assert.equal(share(ps[0]).share, 45, 'transfers adjust the live hour')
  sb.hour(1, 3599); touch(ps)
  // hour 2: nothing passed in hour 1, so the plan carries; the transfer does not
  sb.hour(2, 5); core.tick(); touch(ps)
  ps.forEach((p, i) => assert.equal(share(p).share, P[i], 'plan carries over, transfer debt does not'))
  const E2 = E_OF(2)
  propose(ps[1], E2, Q, ps)
  sb.hour(2, VOTE)
  vote(ps[1], E2, ps[1].id); vote(ps[2], E2, ps[1].id)
  assert.equal(ps[0].call('council').passed, ps[1].id)
  assert.equal(share(ps[1]).share, P[1], 'the winning plan does not apply to the hour it won in')
  sb.hour(2, 3500); touch(ps)
  // hour 3: Q governs
  sb.hour(3, 5); core.tick(); touch(ps)
  ps.forEach((p, i) => assert.equal(share(p).share, Q[i]))
  sb.hour(3, 3000); touch(ps)
  // hour 4 is never observed (daemon down); hour 5: the gap resets governance to the baseline
  sb.hour(5, 5)
  touch(ps)
  const v5 = ps[0].call('council')
  assert.equal(v5.epoch, E_OF(5))
  assert.deepEqual(v5.shares, split(ps, [34, 33, 33]), 'plan Q is two hours old and must not govern')
  sb.hour(5, 3000); touch(ps)
  sb.hour(6, 5); core.tick(); touch(ps)
  assert.deepEqual(ps[0].call('council').shares, split(ps, [34, 33, 33]), 'baseline carries on')
  assert.deepEqual(sb.councilRows(core).map(r => r.epoch), [0, 1, 2, 3, 5, 6].map(E_OF), 'no epoch invented for the unobserved hour')
  // the audit trail of the pass is on disk
  const iso = new Date(E0 * 3600000).toISOString()
  const md = readFileSync(join(sb.paths.transcripts, 'claude', iso.slice(0, 10), iso.slice(11, 13) + 'Z.md'), 'utf8')
  assert.match(md, /passed both chambers; governs the next hour/)
  assert.ok(md.includes(ps[0].id))
})
