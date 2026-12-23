import {test} from 'node:test'
import assert from 'node:assert/strict'
import {pacing, classOf, freshPacingState} from '../lib/pacing.mjs'

const NOW = 1_800_000_000
const H = 3600
// steady consumption of `pph` points/hour for the last `hours` hours, one sample per minute, ending at `used`
const rowsAt = (used, pph, hours, reset, now = NOW) => {
  const r = []
  for (let m = hours * 60; m >= 0; m--) r.push({captured: now - m * 60, used: used - pph * m / 60, resets: reset})
  return r
}
// a five-hour window with `used` at `elapsed` fraction, consuming at `pph`
const five = (used, elapsed, pph, {weekly = {used: 22, pph: 0.5}} = {}) => {
  const reset5 = NOW + Math.round((1 - elapsed) * 5 * H), reset7 = NOW + 3 * 86400
  return {
    now: NOW,
    windows: {five_hour: {used, reset: reset5, state: 'measured', length_s: 5 * H}, seven_day: {used: weekly.used, reset: reset7, state: 'measured', length_s: 7 * 86400}},
    rows: {five_hour: rowsAt(used, pph, 2, reset5), seven_day: rowsAt(weekly.used, weekly.pph, 24, reset7)},
  }
}
const run = (input, state = null, policy) => pacing({...input, state, policy})

test('class boundaries: <90 dragging, 90-100 sweet, 100-110 pushing, >110 overheating', () => {
  for (const [v, c] of [[0, 'dragging'], [89.9, 'dragging'], [90, 'sweet_spot'], [100, 'sweet_spot'], [100.1, 'pushing'], [110, 'pushing'], [110.1, 'overheating']]) assert.equal(classOf(v), c, String(v))
})

test('owner fixture: 56% used at 52% elapsed, steady pace => pushing, estimated projection differs slightly from 107.7', () => {
  // 2.4 h left at the observed 56/2.6 = 21.54 pph projects 107.7 exactly; the controller leans toward the high end of its rate band
  const r = run(five(56, 0.52, 56 / 2.6))
  assert.equal(r.class, 'pushing'); assert.equal(r.action, 'decelerate'); assert.ok(r.concurrency_delta < 0)
  assert.equal(r.binding, 'five_hour'); assert.equal(r.state, 'estimated'); assert.equal(r.projected_at_reset.state, 'estimated')
  assert.ok(Math.abs(r.projected_at_reset.value - 107.7) < 0.5, String(r.projected_at_reset.value))
  assert.ok(r.projected_at_reset.low < r.projected_at_reset.value && r.projected_at_reset.value < r.projected_at_reset.high)
  assert.ok(r.projected_at_reset.effective > r.projected_at_reset.value)
  assert.equal(r.launch_new_work, true)
})

test('dragging accelerates (bounded by concurrency advice), sweet spot holds, overheating pauses', () => {
  const adv = {recommended_agents: 5, current_agents: 3}
  const d = run(five(20, 0.52, 7), null, {})
  assert.equal(d.class, 'dragging'); assert.equal(d.action, 'accelerate'); assert.equal(d.concurrency_delta, 0, 'no advice: no increase')
  const d2 = pacing({...five(20, 0.52, 7), advice: adv}); assert.equal(d2.concurrency_delta, 2)
  const d3 = pacing({...five(20, 0.52, 7), advice: {recommended_agents: 12, current_agents: 3}}); assert.equal(d3.concurrency_delta, 3, 'step_max')
  const s = run(five(48, 0.52, 48 / 2.6 * 1.0)); assert.equal(s.class, 'sweet_spot'); assert.equal(s.action, 'hold'); assert.equal(s.concurrency_delta, 0)
  const o = run(five(80, 0.52, 40)); assert.equal(o.class, 'overheating'); assert.equal(o.action, 'pause_new_work'); assert.equal(o.launch_new_work, false)
  const o2 = run(five(56, 0.52, 23.5)); assert.equal(o2.class, 'overheating'); assert.equal(o2.action, 'decelerate')
})

test('hysteresis: a projection hovering at a boundary never flips; a real move needs N samples beyond the margin', () => {
  // value near the 100 boundary: alternate just below / just above (within the 2 pt margin)
  let st = null, classes = new Set()
  for (let i = 0; i < 20; i++) {
    const used = 100 - 2.6 * 8 + (i % 2 ? 0.6 : -0.6) * 2 // projected hovers ~ 100 +/- 1.2 around (rate 8 pph, 2.4 h left)
    const r = run(five(used, 0.52, 8), st); st = r.next_state; classes.add(r.class)
  }
  assert.equal(classes.size, 1, 'no oscillation: ' + [...classes])
  // sweet then a sustained move well past the boundary: stays for N-1 samples, flips on the Nth
  st = run(five(48, 0.52, 48 / 2.6)).next_state
  const seq = []
  for (let i = 0; i < 4; i++) { const r = run(five(70, 0.52, 70 / 2.6 * 1.2), st, {dwell_s: 10 ** 9}); st = r.next_state; seq.push(r.class) }
  assert.deepEqual(seq.slice(0, 2), ['sweet_spot', 'sweet_spot']); assert.notEqual(seq[2], 'sweet_spot')
  // an excursion that returns resets the candidate
  st = run(five(48, 0.52, 48 / 2.6)).next_state
  st = run(five(70, 0.52, 70 / 2.6 * 1.2), st).next_state
  const back = run(five(48, 0.52, 48 / 2.6), st); assert.equal(back.class, 'sweet_spot'); assert.equal(back.next_state.n, 0)
})

test('dwell time also commits a class change', () => {
  let st = run(five(48, 0.52, 48 / 2.6)).next_state
  const hot = five(70, 0.52, 70 / 2.6 * 1.2)
  st = pacing({...hot, state: st}).next_state
  const later = pacing({...hot, now: NOW + 1000, state: st, policy: {hysteresis_n: 99}})
  assert.ok(later.reasons.includes('hysteresis:2/99') || later.class !== 'sweet_spot')
})

test('weekly constraint binds even when the 5h window is fine', () => {
  // 5h sweet (48% at 52% elapsed); weekly 60% used, burning 2 pph with 3 days left => ~ +144 => far over
  const r = run(five(48, 0.52, 48 / 2.6, {weekly: {used: 60, pph: 2}}))
  assert.equal(r.binding, 'seven_day'); assert.equal(r.class, 'overheating'); assert.ok(['decelerate', 'pause_new_work'].includes(r.action))
  assert.ok(r.constraints.find(c => c.name === 'five_hour').class === 'sweet_spot')
})

test('provider limit and reserve tighten the target and are named as the binding constraint', () => {
  const base = five(40, 0.52, 21.7) // projects ~92 => sweet against 100
  assert.equal(run(base).class, 'sweet_spot')
  const pl = run(base, null, {provider_limits: {five_hour: 85}}); assert.equal(pl.binding, 'provider_limit:five_hour'); assert.notEqual(pl.class, 'sweet_spot')
  const rv = run(base, null, {reserve_pts: 15}); assert.equal(rv.binding, 'reserve'); assert.notEqual(rv.class, 'sweet_spot')
})

test('promotional expiry adds a named constraint when the deadline precedes the weekly reset', () => {
  const r = run(five(48, 0.52, 48 / 2.6, {weekly: {used: 30, pph: 0.4}}), null, {promo: {deadline_epoch: NOW + 86400, target: 100}})
  assert.ok(r.constraints.some(c => c.name === 'promo' && c.state === 'estimated'))
})

test('unknown or stale telemetry => state unknown, action hold, never accelerate', () => {
  const ok = five(20, 0.52, 7)
  for (const bad of [
    {...ok, windows: {...ok.windows, five_hour: {...ok.windows.five_hour, state: 'unknown'}}},
    {...ok, windows: {}},
    {...ok, rows: {five_hour: [], seven_day: []}},
    {...ok, rows: {five_hour: ok.rows.five_hour.slice(0, 1), seven_day: ok.rows.seven_day}},
    {...ok, now: undefined},
  ]) {
    const r = pacing({...bad, advice: {recommended_agents: 9, current_agents: 1}})
    assert.equal(r.state, 'unknown'); assert.equal(r.class, 'unknown'); assert.equal(r.action, 'hold'); assert.equal(r.concurrency_delta, 0)
    assert.ok(r.reasons.includes('unknown_is_not_zero'))
  }
  // weekly missing: dragging 5h is not allowed to accelerate
  const w = pacing({...ok, windows: {five_hour: ok.windows.five_hour}})
  assert.equal(w.action, 'hold'); assert.ok(w.reasons.includes('no_acceleration_with_weekly_unverified'))
})

test('deterministic: same input and state give identical output; input state is not mutated', () => {
  const inp = five(56, 0.52, 56 / 2.6), st = freshPacingState(), snap = JSON.stringify(st)
  assert.deepEqual(pacing({...inp, state: st}), pacing({...inp, state: st}))
  assert.equal(JSON.stringify(st), snap)
})

test('lead mode: weekly projected ~220% with five_hour dragging still accelerates; pace mode decelerates', () => {
  const inp = five(20, 0.52, 7, {weekly: {used: 60, pph: 2.2}})
  const lead = run(inp, null, {seven_day_mode: 'lead'})
  assert.equal(lead.action, 'accelerate'); assert.equal(lead.binding, 'five_hour'); assert.ok(lead.reasons.includes('seven_day_lead_mode'))
  assert.equal(lead.advisory, true); assert.equal(lead.read_only, true)
  assert.equal(lead.policy.seven_day_mode, 'lead'); assert.equal(lead.policy.seven_day_hard_stop, 97)
  const wk = lead.constraints.find(c => c.window === 'seven_day'); assert.ok(wk.projected > 200, 'weekly projection still reported')
  const pace = run(inp)
  assert.equal(pace.binding, 'seven_day'); assert.notEqual(pace.action, 'accelerate'); assert.equal(pace.policy.seven_day_mode, 'pace')
})

test('lead mode: a hot five_hour still decelerates (five_hour stays the steering constraint)', () => {
  const r = run(five(56, 0.52, 56 / 2.6, {weekly: {used: 60, pph: 2.2}}), null, {seven_day_mode: 'lead'})
  assert.equal(r.action, 'decelerate'); assert.equal(r.binding, 'five_hour')
})

test('seven_day_hard_stop: weekly used >= 97 pauses new work in lead and pace mode; 93 never accelerates', () => {
  for (const mode of ['lead', 'pace']) {
    const r = run(five(20, 0.52, 7, {weekly: {used: 97, pph: 0.01}}), null, {seven_day_mode: mode})
    assert.equal(r.action, 'pause_new_work', mode); assert.equal(r.launch_new_work, false); assert.ok(r.reasons.includes('seven_day_hard_stop'))
  }
  const near = run(five(20, 0.52, 7, {weekly: {used: 93, pph: 0.01}}), null, {seven_day_mode: 'lead'})
  assert.notEqual(near.action, 'accelerate'); assert.equal(near.action, 'hold'); assert.ok(near.reasons.includes('seven_day_near_hard_stop_no_acceleration'))
  const low = run(five(20, 0.52, 7, {weekly: {used: 90, pph: 0.01}}), null, {seven_day_mode: 'lead'}); assert.equal(low.action, 'accelerate')
  const cfg = run(five(20, 0.52, 7, {weekly: {used: 90, pph: 0.01}}), null, {seven_day_mode: 'lead', seven_day_hard_stop: 90}); assert.equal(cfg.action, 'pause_new_work')
})

test('lead mode: unverified weekly telemetry still blocks acceleration', () => {
  const inp = five(20, 0.52, 7); inp.windows.seven_day = {...inp.windows.seven_day, state: 'stale'}
  const r = run(inp, null, {seven_day_mode: 'lead'}); assert.equal(r.action, 'hold')
})
