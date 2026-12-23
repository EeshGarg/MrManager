// node --test tests/forecast.test.mjs  (pure; in-memory sqlite only)
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {velocity, windowForecast, promotionsAt, controller, recordForecast, settleForecasts, accuracy, selfEvaluation, capabilityMatrix, MIGRATION_SQL} from '../lib/forecast.mjs'

const NOW = Date.parse('2026-12-23T12:00:00Z') / 1000
const H = 3600, L5 = 5 * H
// one row per minute for the last `mins`, rising `rate` points/hour from `start`
const rows = (rate, mins = 60, start = 20, resets = NOW + 2.5 * H) =>
  Array.from({length: mins + 1}, (_, i) => ({used: start + rate * (i / 60), captured: NOW - (mins - i) * 60, resets}))
const fc = (o = {}) => windowForecast({window: 'five_hour', length_s: L5, used: 50, reset: NOW + 2.5 * H, now: NOW, rows: rows(10, 60, 50 - 10), ...o})

test('velocity: simple rate, insufficient and missing data are not zero', () => {
  assert.equal(velocity(rows(12), NOW, 15).pph.toFixed(3), '12.000')
  const none = velocity([], NOW, 15)
  assert.equal(none.pph, null); assert.equal(none.reason, 'insufficient'); assert.equal(none.state, 'unavailable')
  assert.equal(velocity([rows(5)[0]], NOW, 15).pph, null)
})

test('velocity: segments across a reset are excluded', () => {
  const a = rows(10, 30, 90, NOW - 20 * 60).slice(0, 15) // old reset
  const b = rows(10, 30, 2, NOW + 3 * H).slice(15)      // new reset, used dropped
  const v = velocity([...a, ...b], NOW, 60)
  assert.ok(Math.abs(v.pph - 10) < 0.01)
  assert.equal(velocity([a.at(-1), b[0]], NOW, 60).pph, null) // only a cross-reset pair
})

test('velocity: stale newest sample is flagged', () => {
  const old = rows(10, 60).map(r => ({...r, captured: r.captured - 1800}))
  assert.equal(velocity(old, NOW, 60).state, 'stale')
})

test('required velocity maths and elapsed/projection', () => {
  const f = fc()
  assert.equal(f.elapsed_pct, 50)
  assert.ok(Math.abs(f.required_velocity.value - (92.5 - 50) / 2.5) < 1e-9) // 17 pph
  assert.ok(Math.abs(f.blend.value - 10) < 0.01)
  assert.ok(Math.abs(f.projected_at_reset.value - 75) < 0.1)
  assert.ok(Math.abs(f.acceleration_needed.delta - 7) < 0.1)
  assert.ok(Math.abs(f.acceleration_needed.ratio - 1.7) < 0.01)
})

test('trajectory classification below/on/above', () => {
  assert.equal(fc().trajectory, 'below')
  assert.equal(fc({rows: rows(17, 60, 50 - 17)}).trajectory, 'on')
  assert.equal(fc({rows: rows(30, 60, 50 - 30)}).trajectory, 'above')
})

test('missing usage is unavailable, never zero', () => {
  const f = fc({used: null, rows: []})
  assert.equal(f.state, 'unavailable'); assert.equal(f.required_velocity, null)
  assert.equal(f.projected_at_reset, null); assert.equal(f.trajectory, null); assert.equal(f.confidence, 0)
  const g = fc({rows: []}) // usage known, velocity not
  assert.equal(g.blend, null); assert.equal(g.trajectory_state, 'estimated'); assert.ok(g.reasons.includes('velocity_insufficient'))
})

test('confidence ordering', () => {
  const good = fc().confidence
  const sparse = fc({rows: rows(10, 60).filter((_, i) => i % 30 === 0)}).confidence
  const stale = fc({state: 'stale'}).confidence
  const oldRows = fc({rows: rows(10, 60).map(r => ({...r, captured: r.captured - 1500}))}).confidence
  const none = fc({used: null, rows: []}).confidence
  assert.ok(good > sparse && good > stale && good > oldRows)
  assert.ok(stale < 0.3)
  assert.equal(none, 0)
  assert.ok(good <= 1)
})

test('multiplier applies unless provider_adjusted', () => {
  const m = {id: 'x2', kind: 'multiplier', starts: '2026-12-22T00:00:00Z', ends: '2026-12-25T00:00:00Z', value: 2, provider_adjusted: false}
  const applied = fc({promotions: [m]})
  const adjusted = fc({promotions: [{...m, provider_adjusted: true}]})
  assert.ok(Math.abs(applied.blend.value - 5) < 0.01)
  assert.ok(Math.abs(adjusted.blend.value - 10) < 0.01)
  assert.ok(adjusted.reasons.some(r => r.includes('provider_adjusted:not_applied')))
  assert.deepEqual(applied.promotions.applied, ['x2'])
  const expired = fc({promotions: [{...m, ends: '2026-12-23T11:00:00Z'}]})
  assert.ok(Math.abs(expired.blend.value - 10) < 0.01)
})

test('reset alerts at T-24h, T-6h, T-1h; never auto-redeem', () => {
  const r = left => ({id: 'r1', kind: 'reset', starts: NOW - 10 * H, ends: NOW + left, value: 1, provider_adjusted: false})
  const a = left => promotionsAt([{...r(left), starts: NOW - 10 * H, ends: new Date((NOW + left) * 1000).toISOString()}], NOW).alerts
  assert.equal(a(48 * H).length, 0)
  assert.equal(a(20 * H)[0].threshold, 'T-24h')
  assert.equal(a(5 * H)[0].threshold, 'T-6h')
  assert.equal(a(0.5 * H)[0].threshold, 'T-1h')
  assert.equal(a(0.5 * H)[0].redeem, 'never automatic')
  assert.equal(promotionsAt([{...r(-5), ends: NOW - 5}], NOW).alerts.length, 0)
})

const below = fc()
const above = fc({rows: rows(30, 60, 20)})
const on = fc({rows: rows(17, 60, 33)})
const inp = (t, o = {}) => ({now: NOW + t, forecasts: {five_hour: below}, queue: 10, active: 8, ...o})
const P = {hysteresis_s: 10 ** 9, cooldown_s: 600}

test('controller: hysteresis needs N consecutive evaluations', () => {
  let s = null, r
  for (let i = 0; i < 2; i++) { r = controller(s, inp(i * 60), P); s = r.next_state; assert.equal(r.action, 'hold') }
  r = controller(s, inp(120), P)
  assert.equal(r.action, 'scale_up')
})

test('controller: alternating input never changes (no oscillation)', () => {
  let s = null
  for (let i = 0; i < 20; i++) {
    const r = controller(s, inp(i * 60, {forecasts: {five_hour: i % 2 ? below : above}}), P)
    assert.equal(r.action, 'hold'); s = r.next_state
  }
})

test('controller: time-based hysteresis (15 min) works with few evals', () => {
  let r = controller(null, inp(0))
  assert.equal(r.action, 'hold')
  r = controller(r.next_state, inp(901))
  assert.equal(r.action, 'scale_up')
})

test('controller: cooldown after a change', () => {
  let s = null
  for (let i = 0; i < 3; i++) s = controller(s, inp(i * 60), P).next_state
  assert.equal(s.last_action, 'scale_up')
  let cooled = false
  for (let i = 3; i < 8; i++) { const r = controller(s, inp(i * 60), P); s = r.next_state; assert.equal(r.action, 'hold'); cooled ||= r.reasons.includes('cooldown') }
  assert.ok(cooled) // once hysteresis is satisfied again, the cooldown is what holds
  const r = controller(s, inp(120 + 700), P)
  assert.equal(r.action, 'scale_up')
})

test('controller: no scale up with empty queue or negative marginal', () => {
  let s = null, r
  for (let i = 0; i < 4; i++) { r = controller(s, inp(i * 60, {queue: 0}), P); s = r.next_state; assert.equal(r.action, 'hold') }
  assert.ok(r.reasons.includes('no_outstanding_work'))
  for (let i = 0; i < 4; i++) { r = controller(s, inp(i * 60, {marginal: -0.1}), P); s = r.next_state; assert.equal(r.action, 'hold') }
  assert.ok(r.reasons.includes('negative_marginal_productivity'))
})

test('controller: step is bounded and not ratio-multiplied', () => {
  const huge = fc({rows: rows(0.5, 60, 49.5)}) // required/current ratio ~ 34x
  assert.ok(huge.acceleration_needed.ratio > 30)
  let s = null, r
  for (let i = 0; i < 3; i++) { r = controller(s, inp(i * 60, {forecasts: {five_hour: huge}, active: 8}), P); s = r.next_state }
  assert.equal(r.action, 'scale_up'); assert.equal(r.step, 2) // max(ceil(8*.25), 2)
  s = null
  for (let i = 0; i < 3; i++) { r = controller(s, inp(i * 60, {queue: 1}), P); s = r.next_state }
  assert.equal(r.step, 1) // queue-bound
  s = null
  for (let i = 0; i < 3; i++) { r = controller(s, inp(i * 60, {active: 0}), P); s = r.next_state }
  assert.equal(r.step, 2) // probe
})

test('controller: binding window is the tighter; above scales down, prefers efficient models', () => {
  let s = null, r
  for (let i = 0; i < 3; i++) { r = controller(s, inp(i * 60, {forecasts: {five_hour: below, seven_day: {...above, window: 'seven_day'}}, floor: 2}), P); s = r.next_state }
  assert.equal(r.binding, 'seven_day'); assert.equal(r.action, 'scale_down'); assert.equal(r.step, 2)
  assert.ok(r.prefer_efficient)
  assert.equal(controller(null, inp(0, {forecasts: {five_hour: on}}), P).action, 'hold')
})

test('controller: low confidence / no telemetry holds; state is serialisable', () => {
  const r = controller(null, inp(0, {forecasts: {five_hour: fc({used: null, rows: []})}}), P)
  assert.equal(r.action, 'hold'); assert.equal(r.binding, null)
  assert.deepEqual(JSON.parse(JSON.stringify(r.next_state)), r.next_state)
})

test('controller: reserve and hardware bound block scale up', () => {
  for (const o of [{reserve_ok: false}, {hardware_ok: false}]) {
    let s = null, r
    for (let i = 0; i < 3; i++) { r = controller(s, inp(i * 60, o), P); s = r.next_state }
    assert.equal(r.action, 'hold')
  }
})

test('accuracy: record, settle at/after reset, MAE and bias', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(MIGRATION_SQL)
  const R = NOW + H
  recordForecast(db, {pool: 'p', win: 'five_hour', made_at: NOW - 600, reset: R, projected: 80})
  recordForecast(db, {pool: 'p', win: 'five_hour', made_at: NOW - 300, reset: R, projected: 90})
  recordForecast(db, {pool: 'p', win: 'seven_day', made_at: NOW, reset: R + 99 * H, projected: 50})
  const data = {five_hour: [{used: 70, captured: R - 600, resets: R}, {used: 85, captured: R - 60, resets: R}, {used: 3, captured: R + 60, resets: R + L5}]}
  assert.deepEqual(settleForecasts(db, data, R - 1), {settled: 0, pending: 0})
  assert.deepEqual(settleForecasts(db, data, R + 120), {settled: 2, pending: 0})
  const a = accuracy(db, {pool: 'p', win: 'five_hour', since: 0})
  assert.equal(a.count, 2); assert.equal(a.mae, 5); assert.equal(a.bias, 0) // errors -5 and +5
  assert.equal(accuracy(db, {pool: 'p', win: 'seven_day'}).mae, null)
  assert.equal(accuracy(db, {pool: 'p', win: 'five_hour', since: NOW}).count, 0)
  db.close()
})

test('selfEvaluation: content, causes and sanitization', () => {
  const ev = selfEvaluation({
    pool: 'C:\\Users\\Someone\\pool', now: NOW, forecasts: {five_hour: below, seven_day: {...below, window: 'seven_day', state: 'stale'}},
    controller_state: {changes: [{t: NOW - 100, action: 'scale_up', step: 2}, {t: NOW - 99999, action: 'scale_down', step: 1}]},
    staffing: {mode: 'hold', total_recommended: 8, reasons: ['rapid_fire_inactive:1x', 'budget_binding:five_hour']},
    productivity: {configs: {'a|development': {model: 'haiku mail me@example.com', role: 'development', samples: 4, tasks_per_point: 0.5}}},
    hardware: {cpu_load: 0.95}, accuracy: {five_hour: {count: 5, mae: 3, bias: 6}}, idle: {queue: 0, reserve_bound: false},
  })
  const idleCauses = ev.report.idle.causes
  for (const c of ['no_queue', 'telemetry_stale', 'hardware_bound', 'reserve_bound', 'policy_inactive']) assert.ok(idleCauses.includes(c), c)
  assert.equal(ev.report.allocation.changes_last_hour, 1)
  assert.ok(ev.report.recommendations.some(r => r.includes('biased high')))
  assert.ok(!/@|C:\\|Users/.test(ev.markdown.replace('[path]', '')))
  assert.equal(ev.sanitizer.ok, true)
  assert.match(ev.markdown, /Recommendations for next council/)
})

test('determinism and capability matrix honesty', () => {
  assert.deepEqual(fc(), fc())
  assert.deepEqual(controller(null, inp(0), P), controller(null, inp(0), P))
  const m = Object.fromEntries(capabilityMatrix().map(c => [c.id, c.status]))
  assert.equal(m.model_specific_allowances, 'no-telemetry')
  assert.equal(m.promotional_credits, 'no-telemetry')
  assert.equal(m.remote_hardware, 'advisory')
  assert.equal(capabilityMatrix({modelAllowances: true}).find(c => c.id === 'model_specific_allowances').status, 'operational')
})

test('selfEvaluation: free text is allow-listed, estimates are not labelled measured, missing hardware is unknown', () => {
  const est = {...below, state: 'measured', projected_at_reset: {value: 55, state: 'estimated'}, trajectory_state: 'estimated'}
  const ev = selfEvaluation({pool: 'p', now: NOW, forecasts: {five_hour: est},
    productivity: {configs: {a: {model: 'evil@host.example.com', role: '10.0.0.1', samples: 1, tasks_per_point: 1}, b: {model: 'm', role: 'r', samples: 1}, c: {model: 'm2', role: 'r', samples: 0, tasks_per_point: null}}},
    hardware: {bottlenecks: ['cpu_high', 'C:\\Users\\x\\y']}})
  assert.match(ev.markdown, /projected 55\.0% \(estimated\)/)
  assert.ok(!/undefined/.test(ev.markdown))
  assert.ok(!/example\.com|10\.0\.0\.1|Users/.test(ev.markdown + JSON.stringify(ev.report)))
  assert.ok(ev.report.hardware_bottlenecks.includes('[redacted]'))
  assert.ok(!ev.report.model_efficiency.some(e => e.model === 'm'), 'missing tasks_per_point excluded')
  const none = selfEvaluation({pool: 'p', now: NOW, forecasts: {five_hour: below}})
  assert.match(none.markdown, /hardware telemetry unavailable/)
  assert.ok(none.report.idle.causes.includes('hardware_unknown'))
  assert.ok(!/- none\n/.test(none.markdown.split('## Hardware bottlenecks')[1].split('##')[0]))
  const ok = selfEvaluation({pool: 'p', now: NOW, forecasts: {five_hour: below}, hardware: {cpu_load: 0.1}})
  assert.ok(!ok.report.idle.causes.includes('hardware_unknown'))
})

test('selfEvaluation: markdown is null when the sanitizer rejects (oversize)', () => {
  const acc = Object.fromEntries(Array.from({length: 2000}, (_, i) => ['k' + 'x'.repeat(30) + i, {count: 1, mae: 1, bias: 1}]))
  const ev = selfEvaluation({pool: 'p', now: NOW, forecasts: {five_hour: below}, accuracy: acc})
  assert.equal(ev.sanitizer.ok, false); assert.equal(ev.markdown, null)
})
