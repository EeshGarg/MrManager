// Multi-process race tests that go through the daemon layer: idempotency keys, council ballots, session heartbeat vs reaper.
// Clients are real child processes (HTTP against a real sandbox daemon on an OS-assigned port, or an in-process core on the shared DB).
// Sandbox only (temp MR_ROOT, fake clock). Each test is bounded well under 60 s.
import test from 'node:test'
import assert from 'node:assert/strict'
import {sandbox, T0, HOUR, DEBATE, VOTE} from './helpers/sandbox.mjs'
import {race} from './helpers/conc.mjs'

const wrap = (name, opts, fn) => {
  if (typeof opts === 'function') { fn = opts; opts = {} }
  return test(name, {timeout: 600000}, async () => { const sb = await sandbox(opts); try { await fn(sb) } finally { await sb.cleanup() } })
}
const http = (sb, p, op, body, key) => ({mode: 'http', args: {port: sb.livePort, token: p.key, op, body, key}})
const item = o => ({repo_ref: 'r', objective: o, required_capability: 'deterministic', priority: 1, classification: 'L0'})
async function register(sb, d, n) {
  const ps = []
  for (let i = 1; i <= n; i++) {
    const dir = sb.repo('app' + i)
    const r = await d.api(sb.enroll, 'register', {root: dir, worktree: dir, provider: 'claude', session: 's' + i})
    assert.equal(r.ok, true, JSON.stringify(r.json))
    ps.push({id: r.data.project, key: r.data.key, session: 's' + i})
  }
  return ps
}
const strip = o => { const {replayed, ...rest} = o.json.data; return JSON.stringify(rest) }

wrap('idempotency over HTTP: 4 processes send the same key at once, 6 rounds: one effect, identical replies, one replay marker per extra reply', async sb => {
  const d = await sb.startDaemon(); sb.hour(0)
  const [p] = await register(sb, d, 1)
  for (let round = 0; round < 6; round++) {
    const body = item('idem-' + round), key = 'key-round-' + round
    const out = await race(Array.from({length: 4}, () => http(sb, p, 'work_enqueue', body, key)), sb.env)
    for (const o of out) { assert.equal(o.status, 200, JSON.stringify(o.json)); assert.equal(o.json.ok, true) }
    assert.equal(new Set(out.map(strip)).size, 1, 'replies identical apart from the replay marker')
    assert.equal(out.filter(o => o.json.data.replayed).length, 3, 'exactly one reply executed; the rest are replays')
    const items = (await d.api(p.key, 'work_list', {})).data.items.filter(i => i.objective === 'idem-' + round)
    assert.equal(items.length, 1, 'one effect')
    assert.equal(out[0].json.data.item.id, items[0].id)
  }
  // Same key with different arguments, racing the original: refused, and no second effect.
  const out = await race([http(sb, p, 'work_enqueue', item('orig'), 'k-reuse'), http(sb, p, 'work_enqueue', item('different'), 'k-reuse')], sb.env)
  assert.deepEqual(out.map(o => o.status).sort(), [200, 409])
  assert.equal((await d.api(p.key, 'work_list', {})).data.items.filter(i => ['orig', 'different'].includes(i.objective)).length, 1)
})

wrap('idempotency across processes sharing one DB: 3 cores send the same key at once, 5 rounds: one effect, identical replies', async sb => {
  const core = sb.core(); sb.hour(0)
  const p = sb.project(core, 'idem')
  for (let round = 0; round < 5; round++) {
    const call = {token: p.key, op: 'work_enqueue', body: item('xproc-' + round), key: 'xk-' + round}
    const out = await race(Array.from({length: 3}, () => ({mode: 'core-calls', args: {calls: [call]}})), sb.env)
    for (const o of out) assert.equal(o[0].ok, true, JSON.stringify(o))
    assert.equal(new Set(out.map(o => { const {replayed, ...r} = o[0].v; return JSON.stringify(r) })).size, 1, 'identical replies')
    const items = p.call('work_list', {}).items.filter(i => i.objective === 'xproc-' + round)
    assert.equal(items.length, 1, `round ${round}: ${items.length} effects for one key`)
  }
})

wrap('council: 6 projects each vote from a separate process, twice at once, 3 hours: every ballot counted exactly once, duplicates refused', async sb => {
  const d = await sb.startDaemon(); sb.hour(0)
  const ps = await register(sb, d, 6)
  const plan = main => { const o = Object.fromEntries(ps.map((p, i) => [p.id, i === main ? 25 : 15])); return o }   // 25 + 5*15 = 100
  const [A, B] = [ps[0], ps[1]]
  const choices = [A.id, A.id, A.id, B.id, B.id, 'abstain']                                                       // 3 / 2 / 1 of 6: no strict majority, so nothing passes
  for (let r = 0; r < 3; r++) {
    sb.hour(r, DEBATE)
    for (const p of ps) assert.equal((await d.api(p.key, 'council')).ok, true)
    const e = T0 / HOUR + r
    assert.equal((await d.api(A.key, 'propose', {epoch: e, shares: plan(0), reason: 'plan a'})).ok, true)
    assert.equal((await d.api(B.key, 'propose', {epoch: e, shares: plan(1), reason: 'plan b'})).ok, true)
    sb.hour(r, VOTE)
    const jobs = ps.flatMap((p, i) => [0, 1].map(() => http(sb, p, 'vote', {epoch: e, choice: choices[i]})))
    const out = await race(jobs, sb.env)
    ps.forEach((p, i) => {
      const pair = out.slice(2 * i, 2 * i + 2)
      assert.deepEqual(pair.map(o => o.status).sort(), [200, 409], `project ${i}: ${JSON.stringify(pair.map(o => o.json))}`)
      assert.equal(pair.find(o => o.status === 409).json.error.code, 'E_CONFLICT')
    })
    const view = (await d.api(A.key, 'council')).data
    assert.equal(Object.keys(view.votes).length, 6, 'all six ballots counted')
    ps.forEach((p, i) => assert.equal(view.votes[p.id], choices[i]))
    assert.equal(view.passed, null)
  }
})

wrap('session heartbeat vs reaper: 2 heartbeat processes race 2 tick processes over 40 silent sessions: revived iff a heartbeat was accepted, never both', async sb => {
  const core = sb.core(); sb.hour(0)
  const p = sb.project(core, 'hb')
  const T = T0 + DEBATE, silent = T - 4 * 300 - 1             // 1 s past the reaping threshold, not yet ended
  const names = Array.from({length: 40}, (_, i) => 'rs' + i)
  for (const id of names) core.db.prepare("INSERT INTO sessions(project,id,pool,worktree,client,started,seen,ended) VALUES(?,?,'claude','w','cli',?,?,NULL)").run(p.id, id, silent - 10, silent)
  core.db.prepare("INSERT INTO sessions(project,id,pool,worktree,client,started,seen,ended) VALUES(?,?,'claude','w','cli',?,?,NULL)").run(p.id, 'control', silent - 10, silent)
  const hb = list => ({mode: 'core-calls', args: {calls: list.map(s => ({token: p.key, op: 'heartbeat', body: {session: s}}))}})
  const tick = n => ({mode: 'core-calls', args: {calls: Array.from({length: n}, () => ({tick: true}))}})
  const out = await race([hb(names), hb([...names].reverse()), tick(12), tick(12)], sb.env)
  const accepted = new Map(names.map(s => [s, false]))
  for (const [k, list] of [[0, names], [1, [...names].reverse()]]) out[k].forEach((o, i) => {
    if (o.ok) accepted.set(list[i], true); else assert.equal(o.code, 'E_NOT_REGISTERED', JSON.stringify(o))
  })
  for (const o of out.slice(2).flat()) assert.equal(o.ok, true, 'tick must not fail under heartbeat contention: ' + JSON.stringify(o))
  let revived = 0
  for (const s of names) {
    const row = core.db.prepare('SELECT seen, ended FROM sessions WHERE project=? AND id=?').get(p.id, s)
    if (accepted.get(s)) { assert.equal(row.ended, null, s + ': heartbeat accepted but session ended'); assert.equal(row.seen, T); revived++ }
    else { assert.equal(row.ended, T, s + ': no heartbeat accepted so the reaper must have ended it'); }
  }
  core.tick()
  assert.equal(core.db.prepare('SELECT ended FROM sessions WHERE project=? AND id=?').get(p.id, 'control').ended, T, 'untouched silent session is reaped')
  assert.ok(revived + core.db.prepare('SELECT COUNT(*) n FROM sessions WHERE project=? AND ended IS NOT NULL AND id<>?').get(p.id, 'control').n === 40, 'every session is exactly revived or ended')
})
