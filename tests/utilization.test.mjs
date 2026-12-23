// node --disable-warning=ExperimentalWarning --test tests/utilization.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {plan, measureRatio, freshUtilizationState} from '../lib/utilization.mjs'

const NOW = 1_800_000_000, H = 3600
const w = (o = {}) => ({
  five_hour: {used: 6.5, reset: NOW + 4.27 * H, length_s: 5 * H, state: 'measured', pph: 13.2, ...o.five_hour},
  seven_day: {used: 6.8, reset: NOW + 145 * H, length_s: 168 * H, state: 'measured', pph: 1.2, ...o.seven_day},
})
const run = (n, input) => { let state, r; for (let i = 0; i < n; i++) { r = plan({now: NOW, state, ...input }); state = r.next_state } return r }

test('live scenario: weekly binds, never accelerates', () => {
  const r = run(5, {windows: w()})
  assert.equal(r.binding, 'seven_day')
  assert.notEqual(r.correction, 'accelerate')
  assert.ok(r.target_pph < r.current_pph)
  assert.ok(r.target_pph < r.candidates.five_hour)
  assert.equal(r.paid_overage, false)
})

test('unknown / stale / expired windows hold, never zero', () => {
  for (const bad of [{state: 'unavailable'}, {state: 'stale'}, {used: undefined}, {reset: NOW - 1}]) {
    const r = plan({now: NOW, windows: w({five_hour: bad})})
    assert.equal(r.correction, 'hold'); assert.equal(r.binding, 'unknown'); assert.equal(r.target_pph, null)
    assert.ok(r.reasons.includes('unknown_is_not_zero'))
  }
  assert.equal(plan({now: NOW, windows: {five_hour: w().five_hour}}).correction, 'hold')
})

test('near-reset 5h boost when weekly has slack', () => {
  const win = w({five_hour: {used: 60, reset: NOW + 0.5 * H, pph: 8}, seven_day: {used: 5, reset: NOW + 60 * H, pph: 0.7}})
  const r = run(3, {windows: win, ratio_hint: 11})
  assert.equal(r.correction, 'accelerate')
  assert.ok(r.target_pph > 8)
})

test('hysteresis: needs 3 consistent evals', () => {
  const win = w({five_hour: {used: 10, pph: 4}, seven_day: {used: 2, pph: 0.3}})
  let r = plan({now: NOW, windows: win, ratio_hint: 11})
  assert.equal(r.correction, 'hold'); assert.ok(r.reasons.includes('hysteresis:1/3'))
  r = plan({now: NOW, windows: win, ratio_hint: 11, state: r.next_state}); assert.equal(r.correction, 'hold')
  r = plan({now: NOW, windows: win, ratio_hint: 11, state: r.next_state}); assert.equal(r.correction, 'accelerate')
  // direction flip resets streak
  const flip = plan({now: NOW, windows: w(), ratio_hint: 11, state: r.next_state})
  assert.equal(flip.correction, 'hold')
})

test('step capped at 25% per evaluation', () => {
  const win = w({five_hour: {used: 10, pph: 4}, seven_day: {used: 2, pph: 0.3}})
  const r = run(3, {windows: win, ratio_hint: 11})
  assert.equal(r.correction, 'accelerate')
  assert.equal(r.step.next_pph, 5); assert.equal(r.step.pct, 0.25)
  assert.ok(r.reasons.includes('step_capped'))
  const d = run(3, {windows: w(), ratio_hint: 11})
  assert.ok(d.step.pct >= -0.25 - 1e-9 && d.step.pct < 0)
})

test('unknown ratio is conservative and never accelerates', () => {
  const win = w({five_hour: {used: 10, pph: 4}, seven_day: {used: 2, pph: 0}})
  const r = run(4, {windows: win})
  assert.ok(r.reasons.includes('ratio_unknown_conservative'))
  assert.notEqual(r.correction, 'accelerate')
})

test('ratio derived from paired velocity; measureRatio median', () => {
  assert.equal(plan({now: NOW, windows: w()}).ratio_source, 'paired_velocity')
  assert.equal(measureRatio([{five_pph: 11, seven_pph: 1}, {five_pph: 22, seven_pph: 2}, {five_pph: 9, seven_pph: 1}]), 11)
  assert.equal(measureRatio([{five_pph: 11, seven_pph: 1}]), null)
})

test('reserve binds and decelerates immediately', () => {
  const win = w({five_hour: {used: 88, reset: NOW + 4 * H, pph: 10}, seven_day: {used: 10, pph: 1}})
  const r = plan({now: NOW, windows: win, ratio_hint: 11, policy: {five_target: 99.9}})
  assert.equal(r.binding, 'reserve'); assert.equal(r.correction, 'decelerate')
})

test('duty_cycle raises per-active-hour weekly allowance', () => {
  const a = plan({now: NOW, windows: w(), ratio_hint: 11}).candidates.seven_day
  const b = plan({now: NOW, windows: w(), ratio_hint: 11, duty_cycle: 0.5}).candidates.seven_day
  assert.ok(Math.abs(b - 2 * a) < 0.01)
})

// ---- phases + promo sprint ----
const at = (rem_h, extra = {}) => w({five_hour: {reset: NOW + rem_h * H, ...extra}})
test('phases: expansion/reconciliation/precision/final10 with deadbands and flags', () => {
  const e = plan({now: NOW, windows: at(4.5), ratio_hint: 11})
  assert.equal(e.phase, 'expansion'); assert.equal(e.avoid_large_new_work, false); assert.equal(e.reference_pph, 20)
  assert.equal(plan({now: NOW, windows: at(1.5), ratio_hint: 11}).phase, 'reconciliation')
  const pr = plan({now: NOW, windows: at(0.5), ratio_hint: 11})
  assert.equal(pr.phase, 'precision'); assert.equal(pr.avoid_large_new_work, true); assert.equal(pr.checkpoint, false)
  const f = run(5, {windows: at(0.1), ratio_hint: 11})
  assert.equal(f.phase, 'final10'); assert.equal(f.correction, 'hold'); assert.equal(f.checkpoint, true)
})
test('deadband widens in expansion (20%) vs precision (5%)', () => {
  // target ~ 15% above current: accelerate-eligible in precision, hold in expansion
  const probe = (rem, cur) => plan({now: NOW, windows: at(rem, {used: 0, pph: cur}), ratio_hint: 1000, policy: {five_target: 90}})
  const T = probe(0.5, 1).target_pph // large; use direct comparison instead
  assert.ok(T > 0)
  const mk = rem => { const t = probe(rem, 1).target_pph; return plan({now: NOW, windows: at(rem, {used: 0, pph: t / 1.15}), ratio_hint: 1000, policy: {five_target: 90, hysteresis_n: 1}}) }
  assert.equal(mk(0.5).correction, 'accelerate'); assert.equal(mk(4.5).correction, 'hold')
})
const promoPol = (o = {}) => ({promo: {deadline_epoch: NOW + 59 * H, ...o}})
test('promo active: weekly uses hours to deadline; live scenario may accelerate, bounded by weekly-to-deadline pace', () => {
  const r = run(3, {windows: w(), ratio_hint: 11, policy: promoPol()})
  assert.equal(r.promo, 'active'); assert.ok(r.reasons.includes('promo_active'))
  assert.equal(r.binding, 'seven_day'); assert.equal(r.correction, 'accelerate')
  assert.ok(Math.abs(r.target_pph - (95 - 6.8) / 59 * 11) < 0.01)
  assert.ok(r.step.next_pph <= 13.2 * 1.25 + 1e-6); assert.equal(r.reset_redemption, false)
})
test('promo redeemed (flag or telemetry) reverts to sustainable', () => {
  assert.equal(plan({now: NOW, windows: w(), ratio_hint: 11, policy: promoPol({redeemed: true})}).promo, 'redeemed')
  let r = plan({now: NOW, windows: w({seven_day: {used: 60}}), ratio_hint: 11, policy: promoPol()})
  r = plan({now: NOW, windows: w({seven_day: {used: 5}}), ratio_hint: 11, policy: promoPol(), state: r.next_state})
  assert.equal(r.promo, 'redeemed'); assert.ok(r.reasons.includes('promo_redeemed'))
  assert.ok(Math.abs(r.target_pph - (90 - 5) / 145 * 11) < 0.01 || r.binding === 'five_hour')
  assert.equal(r.reset_redemption, false)
})
test('promo missed after deadline: sustainable scheduling', () => {
  const r = plan({now: NOW, windows: w(), ratio_hint: 11, policy: {promo: {deadline_epoch: NOW - 1}}})
  assert.equal(r.promo, 'missed'); assert.ok(r.reasons.includes('promo_missed'))
  assert.equal(r.binding, 'seven_day'); assert.ok(r.target_pph < 13.2)
})
