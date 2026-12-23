// node --test tests/ops-metrics.test.mjs  (in-memory database; injected rows)
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {MIGRATIONS} from '../lib/store.mjs'
import {opsMetrics} from '../lib/opsmetrics.mjs'
import {zonedToDate} from '../lib/briefing.mjs'
import {report} from '../lib/briefing.mjs'

// Fixed Detroit-time day so the 08:00-22:00 precision window is deterministic (EST, no DST edge).
const day = zonedToDate('2026-12-10T00:00').getTime() / 1000
const at = (h, m = 0) => day + h * 3600 + m * 60
const NOW = at(24), WIN = 86400

function mk() {
  const db = new DatabaseSync(':memory:')
  for (const m of MIGRATIONS) if (m) db.exec(Array.isArray(m) ? m.join('\n') : m)
  return db
}
const sess = (db, project, id, started, seen, ended = null, kind = null) => db.prepare("INSERT INTO sessions(project,id,pool,worktree,client,started,seen,ended,kind) VALUES(?,?,'claude','w','c',?,?,?,?)").run(project, id, started, seen, ended, kind)
const ev = (db, project, id, t, kind = 'work', extra = {}) => db.prepare('INSERT INTO events(project,id,t,pool,kind,tokens,tasks,input_tokens,output_tokens) VALUES(?,?,?,?,?,?,?,?,?)').run(project, id, t, 'claude', kind, extra.tokens ?? null, extra.tasks ?? null, extra.in ?? null, extra.out ?? null)
const item = (db, project, state, created, updated, evidence = '[]') => db.prepare("INSERT INTO work_items(project,repo_ref,objective,required_capability,priority,state,created,updated,evidence) VALUES(?,'r','o','model:any',2,?,?,?,?)").run(project, state, created, updated, evidence)
const job = (db, worker, started, finished) => db.prepare("INSERT INTO compute_jobs(worker,job_kind,started,finished,exec_s) VALUES(?, 'test', ?, ?, ?)").run(worker, started, finished, finished - started)
const tel = (db, win, captured, used, resets = 1) => db.prepare("INSERT INTO telemetry VALUES('claude',?,?,?,?)").run(win, used, captured, resets)

test('agent idle: gaps over 5 minutes between activity are summed; short gaps are not', () => {
  const db = mk()
  sess(db, 'pa', 's1', at(1), at(3), at(3))
  ev(db, 'pa', 'e1', at(1, 2)); ev(db, 'pa', 'e2', at(1, 4)); ev(db, 'pa', 'e3', at(1, 30)); ev(db, 'pa', 'e4', at(2, 58))
  const m = opsMetrics(db, NOW, WIN)
  // points: start 1:00, 1:02, 1:04, 1:30, 2:58, end 3:00 -> gaps: 2,2 (short), 26 min, 88 min, 2 (short)
  assert.equal(m.agent_idle_s.value, (26 + 88) * 60)
  assert.equal(m.agent_idle_s.state, 'estimated')
  assert.equal(m.active_session_s.value, 2 * 3600)
})

test('keeper sessions are excluded from idle and from active time', () => {
  const db = mk()
  sess(db, 'pa', 'keeper-1', at(0), at(23), null, 'keeper')
  sess(db, 'pa', 'keeper-x', at(0), at(23))                  // keeper by id
  const m = opsMetrics(db, NOW, WIN)
  assert.equal(m.agent_idle_s.value, null); assert.equal(m.agent_idle_s.state, 'unknown')
  assert.equal(m.active_session_s.state, 'unknown')
  assert.equal(m.queue_starvation.state, 'unknown')
  sess(db, 'pa', 's1', at(1), at(2), at(2)); ev(db, 'pa', 'e1', at(1, 1)); ev(db, 'pa', 'e2', at(1, 59))
  const m2 = opsMetrics(db, NOW, WIN)
  assert.equal(m2.agent_idle_s.value, 58 * 60); assert.equal(m2.active_session_s.value, 3600)
})

test('no session data or sessions without reported activity: unknown, never 0', () => {
  const db = mk()
  let m = opsMetrics(db, NOW, WIN)
  assert.equal(m.agent_idle_s.value, null); assert.equal(m.agent_idle_s.state, 'unknown')
  sess(db, 'pa', 's1', at(1), at(2), at(2))                 // open session but it never reported an event
  m = opsMetrics(db, NOW, WIN)
  assert.equal(m.agent_idle_s.value, null); assert.equal(m.agent_idle_s.state, 'unknown')
  assert.equal(m.agent_idle_s.projects_without_activity_data, 1)
})

test('queue starvation: minutes with an open AI session and no work item', () => {
  const db = mk()
  sess(db, 'pa', 's1', at(1), at(2), at(2))                 // 61 minute marks inclusive
  item(db, 'pa', 'done', at(1), at(1, 30))                  // work exists 1:00-1:30 only
  const m = opsMetrics(db, NOW, WIN)
  assert.equal(m.queue_starvation.state, 'estimated')
  assert.equal(m.queue_starvation.active_session_minutes, 61)
  assert.equal(m.queue_starvation.value, 31)                // 1:30..2:00 inclusive
  const db2 = mk(); sess(db2, 'pa', 's1', at(1), at(2), at(2)); item(db2, 'pa', 'queued', at(0), at(0))
  assert.equal(opsMetrics(db2, NOW, WIN).queue_starvation.value, 0)   // a queued item covers the whole session
  const db3 = mk(); item(db3, 'pa', 'queued', at(0), at(0))
  assert.equal(opsMetrics(db3, NOW, WIN).queue_starvation.value, null) // no AI session at all: unknown, not 0
})

test('compute utilization is busy time over scheduled availability; precision downtime is not idle capacity', () => {
  const db = mk()
  job(db, 'precision', at(8), at(15))                       // 7 h busy inside the 08:00-22:00 window
  job(db, 'precision', at(23), at(23, 30))                  // busy in downtime: not counted as availability
  job(db, 'bessie', at(0), at(12))
  const cu = opsMetrics(db, NOW, WIN).compute_utilization
  assert.equal(cu.by_worker.precision.available_s, 14 * 3600)
  assert.equal(cu.by_worker.precision.value, 0.5)           // 7/14, not 7/24
  assert.equal(cu.by_worker.precision.downtime_excluded_s, 10 * 3600)
  assert.equal(cu.by_worker.bessie.available_s, 24 * 3600)
  assert.equal(cu.by_worker.bessie.value, 0.5)
  assert.equal(cu.by_worker.precision.state, 'measured')
  assert.equal(cu.value, 0.5)                             // (7 h + 12 h) / (14 h + 24 h)
  assert.deepEqual(cu.target, [80, 95])
})

test('compute utilization: exceptions remove availability; overlapping jobs are not double counted; unknown without telemetry', () => {
  const db = mk()
  job(db, 'bessie', at(0), at(6)); job(db, 'bessie', at(3), at(9))   // union 9 h
  const cu = opsMetrics(db, NOW, WIN, {exceptions: [{worker: 'bessie', from: at(12), to: at(24)}]}).compute_utilization
  assert.equal(cu.by_worker.bessie.available_s, 12 * 3600)
  assert.equal(cu.by_worker.bessie.busy_s, 9 * 3600)
  assert.equal(cu.by_worker.bessie.value, 0.75)
  const cfg = {mrlan: {workers: {bessie: {}, newbox: {}}}}
  const db2 = mk()
  const none = opsMetrics(db2, NOW, WIN, {mrlan: cfg}).compute_utilization
  assert.equal(none.value, null); assert.equal(none.state, 'unknown'); assert.equal(none.by_worker.newbox.value, null)
  assert.equal(none.by_worker.newbox.state, 'unknown')
  job(db2, 'bessie', at(0), at(1))
  const part = opsMetrics(db2, NOW, WIN, {mrlan: cfg}).compute_utilization
  assert.equal(part.by_worker.newbox.state, 'unknown')      // a worker with no ledger rows is unknown, not 0%
  assert.equal(part.by_worker.bessie.state, 'measured')
})

test('tokens: provider-reported and self-reported are separate and labeled; missing is unknown', () => {
  const db = mk()
  let t = opsMetrics(db, NOW, WIN).tokens
  assert.equal(t.self_reported.value, null); assert.equal(t.self_reported.state, 'unknown')
  assert.equal(t.self_reported.source, 'self_reported')
  tel(db, 'five_hour', at(10), 10); tel(db, 'five_hour', at(11), 25); tel(db, 'five_hour', at(12), 3, 2)
  ev(db, 'pa', 'e1', at(10), 'work', {tokens: 1000, in: 600, out: 400}); ev(db, 'pa', 'e2', at(11), 'work', {tokens: 500})
  t = opsMetrics(db, NOW, WIN).tokens
  assert.equal(t.provider_reported.claude_five_hour.source, 'provider_reported')
  assert.equal(t.provider_reported.claude_five_hour.consumed_points_in_window.value, 15)   // cross-reset pair ignored
  assert.equal(t.provider_reported.claude_five_hour.used_pct.value, 3)
  assert.equal(t.provider_reported.claude_five_hour.used_pct.state, 'stale')               // last sample 12 h old
  assert.equal(t.self_reported.value, 1500); assert.equal(t.self_reported.source, 'self_reported'); assert.equal(t.self_reported.state, 'estimated')
  assert.equal(t.provider_reported.claude_seven_day.used_pct.state, 'unknown')
})

test('verified output counts verified events and work items completed with evidence', () => {
  const db = mk()
  ev(db, 'pa', 'v1', at(2), 'verified', {tasks: 3}); ev(db, 'pa', 'v2', at(3), 'verified'); ev(db, 'pa', 'w1', at(3), 'work', {tasks: 9})
  item(db, 'pa', 'done', at(1), at(5), '["tests pass"]'); item(db, 'pa', 'done', at(1), at(5)); item(db, 'pb', 'done', at(1), at(6), '["e"]')
  const o = opsMetrics(db, NOW, WIN).verified_output
  assert.equal(o.verified_events, 2); assert.equal(o.verified_tasks_self_reported, 3)
  assert.equal(o.work_items_completed_with_evidence, 2); assert.equal(o.value, 4); assert.equal(o.state, 'measured')
})

test('scope: owner lists projects; a project sees its own row and a count of others, never their names', () => {
  const db = mk()
  for (const p of ['alpha-secret', 'beta-secret']) { sess(db, p, 's', at(1), at(2), at(2)); ev(db, p, 'e1', at(1, 1)); ev(db, p, 'v1', at(1, 59), 'verified') }
  const own = opsMetrics(db, NOW, WIN)
  assert.deepEqual(own.projects.map(r => r.project), ['alpha-secret', 'beta-secret'])
  const sc = opsMetrics(db, NOW, WIN, {viewer_project: 'alpha-secret'})
  assert.equal(sc.projects.own.project, 'alpha-secret'); assert.equal(sc.projects.other_projects, 1)
  assert.ok(!JSON.stringify(sc).includes('beta-secret'))
  const pub = opsMetrics(db, NOW, WIN, {viewer_project: ''})
  assert.equal(pub.projects.own, null); assert.equal(pub.projects.other_projects, 2)
  assert.ok(!JSON.stringify(pub).includes('-secret'))
  assert.throws(() => opsMetrics(db, NOW, -1), {code: 'E_INVALID'})
})

test('briefing Utilization section renders states and shows unavailable, never 0', () => {
  const db = mk()
  const m = opsMetrics(db, NOW, WIN)
  const r = report({now: new Date(NOW * 1000), utilization: {advice: {direction: 'hold', recommended_agents: null, current_agents: 3, limited_by: 'unknown_telemetry', reasons: ['agent_rate_unknown']}, metrics: m}})
  assert.match(r.markdown, /## Utilization/)
  assert.match(r.markdown, /Concurrency advice \(advisory\): hold; recommended unavailable, current 3, limited by unknown_telemetry/)
  assert.match(r.markdown, /Agent idle: unavailable; queue starvation: unavailable/)
  assert.equal(r.json.utilization.concurrency.limited_by, 'unknown_telemetry')
  assert.equal(r.json.utilization.agent_idle_s.value, null)
  assert.match(report({now: new Date(NOW * 1000)}).markdown, /## Utilization[\s\S]*not reported/)
})
