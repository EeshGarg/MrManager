// node --test tests/concurrency-advice.test.mjs  (pure; injected data)
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {concurrencyAdvice, observedPphPerAgent, defaultConcurrencyPolicy} from '../lib/concurrency.mjs'
import {plan} from '../lib/utilization.mjs'

const NOW = 1_800_000_000
const OBS = {pph_per_agent: 2, state: 'measured', hours: 12}
const fc = (used, projected, reset = NOW + 3600 * 2.5) => ({used_pct: used, reset, projected_at_reset: {value: projected, state: 'measured'}})
// util stub: target 20 pph
const util = (target, cur, extra = {}) => ({target_pph: target, current_pph: cur, binding: 'five_hour', phase: 'expansion', ...extra})
const run = (o = {}) => concurrencyAdvice({util: util(20, 10), forecast: {five_hour: fc(40, 60), seven_day: fc(30, 70)}, readyWork: 20, now: NOW, pool: 'claude', current_agents: 5, observed: OBS, ...o})

test('behind target with ample ready work: increase, bounded by step', () => {
  const a = run()
  assert.equal(a.direction, 'increase')
  assert.equal(a.recommended_agents, 8)            // want 5, step_max 3
  assert.ok(a.reasons.includes('behind_target') && a.reasons.includes('step_capped'))
  assert.equal(a.current_agents, 5); assert.equal(a.advisory, true)
  assert.ok(Number.isInteger(a.recommended_agents))
})

test('never exceeds the configured maximum (default 12)', () => {
  assert.equal(defaultConcurrencyPolicy().max_agents, 12)
  const a = run({current_agents: 11, util: util(40, 10)})
  assert.equal(a.recommended_agents, 12); assert.ok(a.reasons.includes('max_agents_cap'))
  assert.equal(run({current_agents: 12, util: util(40, 10)}).direction, 'hold')
  assert.equal(run({current_agents: 4, util: util(40, 10), policy: {max_agents: 6, step_max: 9}}).recommended_agents, 6)
})

test('ahead of target: decrease, never below 1', () => {
  const a = run({util: util(10, 20)})
  assert.equal(a.direction, 'decrease'); assert.equal(a.recommended_agents, 2)   // 5 - min(step 3, ceil(10/2)=5)
  assert.equal(run({util: util(10, 40), current_agents: 1}).recommended_agents, 1)
  assert.equal(run({util: util(10, 40), current_agents: 1}).direction, 'hold')
})

test('on target within deadband: hold', () => {
  const a = run({util: util(20, 19)})
  assert.equal(a.direction, 'hold'); assert.equal(a.recommended_agents, 5); assert.ok(a.reasons.includes('on_target'))
})

test('ready work 0: hold with ready_work_low and a deeper audit recommendation', () => {
  const a = run({readyWork: 0})
  assert.equal(a.direction, 'hold'); assert.equal(a.limited_by, 'ready_work')
  assert.ok(a.reasons.includes('ready_work_low')); assert.equal(a.recommended_action, 'dispatch_deeper_audit')
  assert.equal(a.recommended_agents, 5)
})

test('never recommends more new agents than ready work items', () => {
  const a = run({readyWork: 2})
  assert.equal(a.direction, 'increase'); assert.equal(a.recommended_agents, 7); assert.equal(a.limited_by, 'ready_work')
  assert.ok(a.reasons.includes('ready_work_low'))
})

test('unknown telemetry holds and says so; unknown is never zero', () => {
  for (const o of [{util: {target_pph: null, current_pph: null, binding: 'unknown'}}, {observed: {pph_per_agent: null, state: 'unknown'}}, {observed: null},
    {readyWork: undefined}, {current_agents: null}, {util: util(20, null)}]) {
    const a = run(o)
    assert.equal(a.direction, 'hold'); assert.equal(a.limited_by, 'unknown_telemetry', JSON.stringify(o))
    assert.ok(a.reasons.includes('unknown_is_not_zero'))
  }
  assert.equal(run({current_agents: null}).recommended_agents, null)
  assert.equal(run({observed: null}).recommended_agents, 5)
  assert.ok(run({observed: null}).reasons.includes('agent_rate_unknown'))
})

test('upper band bound 95 is never exceeded: increase is cut to fit, projected overshoot decreases', () => {
  // 4 h... one hour left: used 90, cap pace = (95-90)/1 = 5 pph; current 4, per agent 2 -> at most 0 more agents
  const tight = run({util: util(20, 4), forecast: {five_hour: fc(90, 94, NOW + 3600)}})
  assert.equal(tight.direction, 'hold'); assert.ok(tight.reasons.includes('band_upper_bound_cap'))
  const room = run({util: util(20, 4), forecast: {five_hour: fc(90, 94, NOW + 3600 * 2)}})   // cap 2.5 pph -> 0 more
  assert.equal(room.direction, 'hold')
  const some = run({util: util(20, 4), forecast: {five_hour: fc(80, 90, NOW + 3600)}})        // cap 15 pph -> floor(11/2)=5 -> step 3
  assert.equal(some.recommended_agents, 8)
  const over = run({util: util(20, 10), forecast: {five_hour: fc(80, 97)}})
  assert.equal(over.direction, 'decrease'); assert.ok(over.reasons.includes('projected_over_band:five_hour'))
  const over7 = run({forecast: {five_hour: fc(40, 60), seven_day: fc(80, 99)}})
  assert.equal(over7.direction, 'decrease'); assert.ok(over7.reasons.includes('projected_over_band:seven_day'))
  assert.deepEqual(run().bounds.band, [90, 95])
})

test('stale or estimated-unavailable projections never trigger the band guard', () => {
  const f = {five_hour: {...fc(40, 99), projected_at_reset: {value: 99, state: 'stale'}}}
  assert.equal(run({forecast: f}).direction, 'increase')
})

test('promo deadline near: deadline-aware target from the utilization controller drives advice', () => {
  const nowS = 1_800_000_000, reset5 = nowS + 3 * 3600, reset7 = nowS + 3 * 86400
  const windows = {five_hour: {used: 30, reset: reset5, pph: 8, state: 'measured'}, seven_day: {used: 60, reset: reset7, pph: 1.6, state: 'measured'}}
  const base = plan({now: nowS, windows, ratio_hint: 5})
  const promo = plan({now: nowS, windows, ratio_hint: 5, policy: {promo: {deadline_epoch: nowS + 4 * 3600, five_target: 96.5, weekly_target_by_deadline: 95}}})
  assert.equal(promo.promo, 'active')
  assert.notEqual(promo.target_pph, base.target_pph)          // the deadline changes the target pace
  const a = concurrencyAdvice({util: promo, forecast: {five_hour: fc(30, 50, reset5)}, readyWork: 30, now: nowS, current_agents: 4, observed: OBS})
  assert.ok(a.reasons.includes('promo_active_deadline_target'))
  assert.equal(a.pace.promo, 'active'); assert.equal(a.pace.target_pph, promo.target_pph)
  assert.ok(a.recommended_agents >= 1 && a.recommended_agents <= 12)
  // even with a 96.5 promo target the advice never plans past the 95 band bound
  const capped = concurrencyAdvice({util: promo, forecast: {five_hour: fc(94, 94.5, nowS + 3600)}, readyWork: 30, now: nowS, current_agents: 4, observed: OBS})
  assert.notEqual(capped.direction, 'increase')
})

test('unknown utilization plan holds (real controller output)', () => {
  const u = plan({now: NOW, windows: {five_hour: {state: 'unknown'}, seven_day: {state: 'unknown'}}})
  const a = concurrencyAdvice({util: u, forecast: {}, readyWork: 9, now: NOW, current_agents: 3, observed: OBS})
  assert.equal(a.direction, 'hold'); assert.equal(a.limited_by, 'unknown_telemetry')
})

test('observedPphPerAgent: measured from samples, unknown when thin, hours not double counted', () => {
  const s = h => ({hour: h, workers: 2, minutes: 60, usage_points: 6})
  const thin = observedPphPerAgent([s(1), s(2)])
  assert.equal(thin.state, 'unknown'); assert.equal(thin.pph_per_agent, null)
  const ok = observedPphPerAgent([s(1), s(2), s(3), {...s(3), usage_points: 6}])   // two configs in hour 3: 12 points over 2 agent-hours
  assert.equal(ok.state, 'measured'); assert.equal(ok.hours, 3)
  assert.equal(ok.pph_per_agent, round4((6 + 6 + 12) / 6))
  assert.equal(observedPphPerAgent([]).state, 'unknown')
  assert.equal(observedPphPerAgent([{hour: 1, workers: 0, minutes: 60, usage_points: 5}]).pph_per_agent, null)
})
const round4 = v => Math.round(v * 1e4) / 1e4

test('advice is pure: inputs are not mutated and no action fields exist', () => {
  const o = {util: util(20, 10), forecast: {five_hour: fc(40, 60)}, readyWork: 20, now: NOW, current_agents: 5, observed: OBS}
  const before = JSON.stringify(o)
  const a = concurrencyAdvice(o)
  assert.equal(JSON.stringify(o), before)
  assert.equal(a.advisory, true); assert.ok(a.reasons.includes('advisory_only'))
})
