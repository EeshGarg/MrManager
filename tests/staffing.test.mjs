// node --test tests/staffing.test.mjs  (pure; no I/O)
import test from 'node:test'
import assert from 'node:assert/strict'
import {defaultPolicy, ceilings, forecast, productivity, admit, ROLES} from '../lib/staffing.mjs'

const NOW = Date.parse('2026-12-23T12:00:00Z') / 1000
const H = 3600
const win = (used, rate, resetH, state = 'current') => ({used, at: NOW, reset: NOW + resetH * H, pointsPerHour: rate, state})
const tel = (five, seven) => ({windows: {five_hour: five, seven_day: seven}})
const good = tel(win(20, 4, 4), win(30, 1, 100)) // plenty of headroom
const active = {development: 4, testing: 4, sharpening: 2, mrsk_historian: 1, git_historian: 1}
const mk = (workers, tasks, minutes = 60, model = 'sonnet', role = 'development', points = 10) => ({config: {model, role}, workers, verified_tasks: tasks, usage_points: points, minutes})
const run = (o = {}) => admit({policy: defaultPolicy(), level: 4, telemetry: good, active, now: NOW, ...o})

test('ceilings 1x/3x/4x', () => {
  const p = defaultPolicy()
  assert.equal(ceilings(p, 1).total, 34)
  assert.equal(ceilings(p, 3).total, 102)
  assert.equal(ceilings(p, 4).total, 136)
  assert.equal(ceilings(p, 3).per_role.development, 30)
  assert.throws(() => ceilings(p, 2))
})

test('shared groups count once, independent groups multiply', () => {
  const p = defaultPolicy()
  assert.equal(ceilings(p, 1, [['a', 'b', 'c']]).total, 34)
  assert.equal(ceilings(p, 1, [['a', 'b'], ['c']]).total, 68)
  assert.equal(ceilings(p, 3, 2).total, 204)
})

test('inactive/expired policy falls back to 1x', () => {
  const r = run({now: Date.parse('2026-12-26T00:00:00Z') / 1000, telemetry: tel(win(20, 4, 4), win(30, 1, 100))})
  assert.equal(r.per_role.development.authorized, 10)
  assert.ok(r.reasons.includes('rapid_fire_inactive:1x'))
})

test('healthy telemetry grows in increments, never past ceiling', () => {
  const r = run({samples: [mk(2, 4), mk(4, 8)]})
  assert.equal(r.mode, 'growth')
  assert.equal(r.per_role.development.recommended, 6) // +2 (25% of 4 = 1 -> min step 2)
  const big = run({active: {development: 130}, samples: [mk(100, 100), mk(130, 140)]})
  assert.ok(big.per_role.development.recommended <= 40)
})

test('growth needs positive marginal throughput', () => {
  const flat = run({samples: [mk(2, 4), mk(4, 4)]})
  assert.equal(flat.per_role.development.recommended, 4)
  assert.ok(flat.per_role.development.reasons.includes('hold:no_marginal_gain'))
  const nodata = run()
  assert.equal(nodata.per_role.development.recommended, 4)
  assert.ok(nodata.per_role.development.reasons.includes('hold:no_productivity_data'))
})

test('cold start probes from zero', () => {
  const r = run({active: {}})
  assert.equal(r.per_role.development.recommended, 2)
  assert.ok(r.per_role.development.reasons.includes('probe'))
})

test('stale telemetry holds: no growth, no shrink', () => {
  const r = run({telemetry: tel(win(20, 4, 4, 'stale'), win(30, 1, 100)), samples: [mk(2, 4), mk(4, 8)]})
  assert.equal(r.mode, 'hold')
  for (const role of ROLES) assert.equal(r.per_role[role].recommended, active[role])
  assert.ok(r.reasons.includes('telemetry_stale'))
})

test('unknown telemetry degrades to floors', () => {
  const r = run({telemetry: tel({state: 'unknown'}, win(30, 1, 100))})
  assert.equal(r.mode, 'degrade')
  assert.equal(r.per_role.development.recommended, 2)
  assert.equal(r.per_role.testing.recommended, 2)
  assert.equal(r.per_role.git_historian.recommended, 1)
  assert.equal(run({telemetry: undefined}).mode, 'degrade')
})

test('windows are independent: weekly binds while 5h is fine', () => {
  // 5h fine; weekly 70% used burning 1.0/h with 30h to reset, 10-pt reserve => sustainable 0.667/h
  const r = run({telemetry: tel(win(10, 2, 4), win(70, 1, 30)), reserves: {a: {seven_day: 10}}})
  assert.ok(r.reasons.includes('budget_binding:seven_day'))
  assert.equal(r.mode, 'degrade')
  assert.equal(r.per_role.development.recommended, 2) // floor(4*0.667)=2, floor is 2
  const f = forecast(tel(win(10, 2, 4), win(70, 1, 30)).windows, NOW, {reserve: {seven_day: 10}})
  assert.equal(f.five_hour.exhausts_before_horizon, false)
  assert.equal(f.seven_day.exhausts_before_horizon, true)
})

test('holiday multiplier is informational: never changes output', () => {
  const a = run({samples: [mk(2, 4), mk(4, 8)]})
  const b = run({policy: {...defaultPolicy(), holiday_multiplier: 2}, samples: [mk(2, 4), mk(4, 8)]})
  assert.deepEqual(a, b)
})

test('reserve protection removes headroom', () => {
  // 85% used, 4h to reset, burn 3/h: with no reserve ok-ish, with 10 reserve exhausts
  const t = tel(win(80, 3, 4), win(30, 1, 100))
  assert.notEqual(run({telemetry: t}).mode, 'degrade')
  const r = run({telemetry: t, reserves: {proj: 10, other: {five_hour: 15}}})
  assert.equal(r.mode, 'degrade')
  assert.ok(r.per_role.development.reasons.includes('forecast_exhaustion:scale_down'))
  const full = run({telemetry: tel(win(95, 1, 4), win(30, 1, 100)), reserves: {p: 10}})
  assert.equal(full.per_role.development.recommended, 2) // headroom <= 0 -> floor
})

test('hardware shrink on cpu, memory; null fields ignored', () => {
  const cpu = run({hardware: {cpu_load: 0.9, mem_free_ratio: 0.5, on_battery: false, battery_pct: null}})
  assert.equal(cpu.per_role.development.recommended, 3)
  assert.equal(cpu.mode, 'degrade')
  const mem = run({hardware: {cpu_load: 0.2, mem_free_ratio: 0.1}})
  assert.ok(mem.per_role.testing.reasons[0].includes('mem_low'))
  const nulls = run({hardware: {cpu_load: null, mem_free_ratio: null, on_battery: null, battery_pct: null}, samples: [mk(2, 4), mk(4, 8)]})
  assert.equal(nulls.mode, 'growth')
})

test('battery: low shrinks hard, ordinary battery blocks growth', () => {
  const low = run({hardware: {on_battery: true, battery_pct: 10}})
  assert.equal(low.per_role.development.recommended, 2) // ceil(4*0.5)
  const ok = run({hardware: {on_battery: true, battery_pct: 80}, samples: [mk(2, 4), mk(4, 8)]})
  assert.equal(ok.per_role.development.recommended, 4)
  assert.ok(ok.per_role.development.reasons[0].includes('on_battery'))
  const plugged = run({hardware: {on_battery: false, battery_pct: 5}, samples: [mk(2, 4), mk(4, 8)]})
  assert.equal(plugged.mode, 'growth')
})

test('expiring capacity: reports unused points and takes larger steps', () => {
  const t = tel(win(20, 1, 4), win(30, 0.1, 10)) // projected use is tiny: lots expires
  const r = run({telemetry: t, samples: [mk(2, 4), mk(4, 8)]})
  assert.ok(r.expected_unused_points > 5)
  assert.equal(r.per_role.development.recommended, 8) // step 2*2
  assert.ok(r.reasons.some(x => x.startsWith('expiring_capacity')))
  const f = forecast(t.windows, NOW, {reserve: 10})
  assert.ok(Math.abs(f.five_hour.expected_unused_points - (90 - 20 - 4 * 1)) < 1e-9)
})

test('policy end acts as the horizon for expiry', () => {
  const end = NOW + 2 * H
  const f = forecast(tel(win(20, 5, 100), win(30, 1, 100)).windows, NOW, {end})
  assert.equal(f.five_hour.horizon_is_policy_end, true)
  assert.ok(f.five_hour.expected_unused_points > 60)
})

test('productivity regression steps back to the lower worker level', () => {
  const r = run({active: {development: 8}, samples: [mk(4, 8), mk(8, 6)]})
  assert.equal(r.per_role.development.recommended, 4)
  assert.ok(r.per_role.development.reasons.includes('throughput_regression:step_back'))
  assert.equal(productivity([mk(4, 8), mk(8, 6)]).by_role.development.regression, true)
})

test('productivity metrics per config', () => {
  const p = productivity([mk(2, 6, 30, 'haiku', 'testing', 3), mk(2, 6, 30, 'haiku', 'testing', 3)])
  const c = p.configs['haiku|testing']
  assert.equal(c.tasks_per_point, 2)
  assert.equal(c.tasks_per_worker_minute, 12 / 120)
})

test('model comparison with confidence flag', () => {
  const rows = (model, n, tasks) => Array.from({length: n}, () => mk(2, tasks, 60, model, 'testing', 10))
  const confident = productivity([...rows('haiku', 3, 8), ...rows('sonnet', 3, 4)])
  assert.equal(confident.best_by_role.testing.model, 'haiku')
  assert.equal(confident.best_by_role.testing.confident, true)
  assert.ok(confident.best_by_role.testing.margin > 0.9)
  const thin = productivity([...rows('haiku', 1, 8), ...rows('sonnet', 3, 4)])
  assert.equal(thin.best_by_role.testing.confident, false)
  assert.equal(productivity([...rows('haiku', 5, 8)]).best_by_role.testing.confident, false)
})

test('checkpoint triggers near exhaustion, not otherwise', () => {
  // 70% used, 60/h burn headroom 30-10=20 -> 20 min
  const near = run({telemetry: tel(win(70, 60, 4), win(30, 1, 100)), reserves: {a: 10}})
  assert.equal(near.checkpoint_required, true)
  assert.equal(run().checkpoint_required, false)
  const far = run({telemetry: tel(win(70, 30, 4), win(30, 1, 100)), reserves: {a: 10}})
  assert.equal(far.checkpoint_required, false) // 40 min away
  const tight = run({telemetry: tel(win(70, 30, 4), win(30, 1, 100)), reserves: {a: 10}, policy: {...defaultPolicy(), checkpoint_minutes: 45}})
  assert.equal(tight.checkpoint_required, true)
})

test('queue length limits recommendations', () => {
  const r = run({queue: {development: 3, testing: 0}, samples: [mk(2, 4), mk(4, 8)]})
  assert.equal(r.per_role.development.recommended, 3)
  assert.equal(r.per_role.testing.recommended, 0)
  assert.ok(r.per_role.testing.reasons.includes('queue_limited'))
})

test('malformed inputs rejected', () => {
  assert.throws(() => admit({policy: defaultPolicy(), now: undefined}))
  assert.throws(() => productivity([{config: {model: 'x', role: 'testing'}, workers: 0, minutes: 1, verified_tasks: 1, usage_points: 1}]))
})

test('deterministic: same inputs, same output, inputs unmutated', () => {
  const input = {policy: defaultPolicy(), level: 3, telemetry: good, hardware: {cpu_load: 0.5}, reserves: {a: 5}, queue: {development: 9}, active, samples: [mk(2, 4), mk(4, 8)], now: NOW}
  const frozen = JSON.stringify(input)
  const a = admit(input), b = admit(structuredClone(input))
  assert.deepEqual(a, b)
  assert.equal(JSON.stringify(input), frozen)
  for (const role of ROLES) assert.ok(Array.isArray(a.per_role[role].reasons))
})
