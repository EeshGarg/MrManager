import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {MIGRATIONS} from '../lib/store.mjs'
import {admit, productivity} from '../lib/staffing.mjs'
import {buildSamples, summarize, parseConfig, WEIGHTS} from '../lib/productivity.mjs'

const H = 3600, H0 = 500000 * 0 + 480000 // hour index
const T0 = H0 * H, NOW = T0 + 2 * H - 1 // end of hour H0+1

function mk() {
  const db = new DatabaseSync(':memory:')
  db.exec(MIGRATIONS[1]); db.exec(MIGRATIONS[2])
  db.prepare("INSERT INTO memberships VALUES('p1','claude',0)").run()
  return db
}
const ev = (db, id, t, kind, tasks, pool = 'claude') => db.prepare('INSERT INTO events(project,id,t,pool,kind,tasks) VALUES(?,?,?,?,?,?)').run('p1', id, t, pool, kind, tasks)
const tel = (db, captured, used, resets = 1) => db.prepare("INSERT INTO telemetry VALUES('claude','five_hour',?,?,?)").run(used, captured, resets)
const sess = (db, id, started, seen, ended = null, kind = null) => db.prepare("INSERT INTO sessions VALUES('p1',?,'claude','w','c',?,?,?,?)").run(id, started, seen, ended, kind)

test('weights: verified 1, work half, rework negative', () => {
  assert.deepEqual(WEIGHTS, {verified: 1, work: 0.5, rework: -1})
  const db = mk()
  ev(db, 'a', T0 + 10, 'verified', 4); ev(db, 'b', T0 + 20, 'work', 2); ev(db, 'c', T0 + 30, 'rework', 1)
  tel(db, T0 + 1, 10); tel(db, T0 + 3000, 16); sess(db, 's1', T0, T0 + 100)
  const [s] = buildSamples(db, {pool: 'claude', now: NOW, hours: 2})
  assert.equal(s.verified_tasks, 4 + 1 - 1)
  assert.equal(s.usage_points, 6)
  assert.equal(s.attribution, 'pool')
  assert.deepEqual(s.source, {tasks: 'self-reported', usage: 'provider-measured'})
  assert.deepEqual(s.config, {role: 'development', model: 'unknown'})
})

test('window reset inside the hour sums segments, ignores cross-reset pair', () => {
  const db = mk()
  ev(db, 'a', T0 + 10, 'verified', 1); sess(db, 's1', T0, T0 + 100)
  tel(db, T0 + 100, 50, 1); tel(db, T0 + 1000, 60, 1); tel(db, T0 + 2000, 2, 2); tel(db, T0 + 3000, 5, 2)
  const [s] = buildSamples(db, {pool: 'claude', now: NOW, hours: 2})
  assert.equal(s.usage_points, 10 + 3)
})

test('missing telemetry skips the sample', () => {
  const db = mk()
  ev(db, 'a', T0 + 10, 'verified', 1); sess(db, 's1', T0, T0 + 100)
  assert.deepEqual(buildSamples(db, {pool: 'claude', now: NOW, hours: 2}), [])
  tel(db, T0 + 100, 5) // a single point is not enough
  assert.deepEqual(buildSamples(db, {pool: 'claude', now: NOW, hours: 2}), [])
})

test('workers: seen in hour, or open session started earlier; ended sessions excluded', () => {
  const db = mk()
  ev(db, 'a', T0 + H + 10, 'verified', 1); tel(db, T0 + H + 1, 1); tel(db, T0 + H + 100, 2)
  sess(db, 'seen', T0 - 5 * H, T0 + H + 50)
  sess(db, 'old-ended', T0 - 5 * H, T0 - 4 * H, T0 - 4 * H)
  sess(db, 'seen-other-hour', T0 - 5 * H, T0 - 2 * H)
  sess(db, 'ended-in-hour', T0, T0 + H + 20, T0 + H + 30)
  const [s] = buildSamples(db, {pool: 'claude', now: NOW, hours: 2})
  assert.equal(s.workers, 2)
})

test('role.model id convention, bogus role rejected, usage split by task share', () => {
  assert.deepEqual(parseConfig('testing.sonnet-5.abc'), {role: 'testing', model: 'sonnet-5'})
  assert.deepEqual(parseConfig('hacker.sonnet.abc'), {role: 'development', model: 'unknown'})
  assert.deepEqual(parseConfig(null), {role: 'development', model: 'unknown'})
  assert.deepEqual(parseConfig('plain'), {role: 'development', model: 'unknown'})
  const db = mk()
  ev(db, 'testing.opus.1', T0 + 1, 'verified', 3); ev(db, 'bogus.opus.2', T0 + 2, 'verified', 1)
  tel(db, T0 + 1, 0); tel(db, T0 + 100, 8); sess(db, 's', T0, T0 + 10)
  const ss = buildSamples(db, {pool: 'claude', now: NOW, hours: 2})
  assert.equal(ss.length, 2)
  const t = ss.find(s => s.config.role === 'testing'), d = ss.find(s => s.config.model === 'unknown')
  assert.equal(t.config.model, 'opus'); assert.equal(d.config.role, 'development')
  assert.equal(t.usage_points, 6); assert.equal(d.usage_points, 2)
})

test('other pools ignored and output is deterministic', () => {
  const db = mk()
  ev(db, 'a', T0 + 5, 'verified', 2); ev(db, 'z', T0 + 6, 'verified', 9, 'other')
  tel(db, T0 + 1, 1); tel(db, T0 + 10, 3); sess(db, 's', T0, T0 + 10)
  const a = buildSamples(db, {pool: 'claude', now: NOW, hours: 2}), b = buildSamples(db, {pool: 'claude', now: NOW, hours: 2})
  assert.deepEqual(a, b); assert.equal(a[0].verified_tasks, 2)
  const sm = summarize(a)
  assert.equal(sm.total.tasks_per_point, 1); assert.equal(sm.hours.length, 1)
  assert.equal(summarize([]).total.tasks_per_point, null)
})

test('samples feed staffing.productivity() and admit()', () => {
  const db = mk()
  ev(db, 'a', T0 + 5, 'verified', 2); tel(db, T0 + 1, 1); tel(db, T0 + 10, 3); sess(db, 's', T0, T0 + 10)
  const samples = buildSamples(db, {pool: 'claude', now: NOW, hours: 2})
  assert.equal(productivity(samples).configs['unknown|development'].tasks_per_point, 1)
  const r = admit({samples, active: {development: 2}, now: Math.floor(Date.parse('2026-12-23T00:00:00Z') / 1000),
    telemetry: {windows: {five_hour: {used: 10, reset: Math.floor(Date.parse('2026-12-23T03:00:00Z') / 1000), at: 0, pointsPerHour: 2},
      seven_day: {used: 10, reset: Math.floor(Date.parse('2026-12-28T00:00:00Z') / 1000), at: 0, pointsPerHour: 0.5}}}})
  assert.ok(r.per_role.development)
})

test('keeper sessions are never counted as workers', () => {
  const db = mk()
  ev(db, 'a', T0 + 10, 'verified', 2)
  tel(db, T0 + 1, 10); tel(db, T0 + 3000, 14)
  sess(db, 'keeper-p1', T0, T0 + 3000, null, 'keeper')
  const only = buildSamples(db, {pool: 'claude', now: NOW, hours: 2})
  assert.ok(only.every(s => !s.workers), 'keeper-only hour has no workers')
  sess(db, 's1', T0, T0 + 100)
  const [s] = buildSamples(db, {pool: 'claude', now: NOW, hours: 2})
  assert.equal(s.workers, 1)
})
