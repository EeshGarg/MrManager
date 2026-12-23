// Progressive utilization correction. PURE: time (epoch seconds) is passed in; no I/O.
// Target 5h pace = MIN(pace to hit five-hour target, sustainable weekly pace converted to 5h points, reserve floors).
// Unknown/stale telemetry is never zero usage: it forces 'hold'. Never recommends paid overage or reset redemption.
const num = v => typeof v === 'number' && Number.isFinite(v)
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const round = (v, d = 2) => num(v) ? Math.round(v * 10 ** d) / 10 ** d : v
const OK_STATES = ['measured', 'estimated']

export function defaultUtilizationPolicy() {
  return {
    five_target: 92.5, weekly_target: 90, reserve_pts: 10,
    conservative_ratio: 5,      // 5h pts per 7d pt when nothing measured (low = assumes weekly burns fast)
    ratio_min_samples: 3,
    step_pct: 0.25, hysteresis_n: 3, deadband: 0.1, probe_pph: 1, min_hours: 0.05,
    reference_pph: 20, promo_drop_pts: 20, promo_reset_drop_pts: 5,
    deadband_by_phase: {expansion: 0.2, reconciliation: 0.1, precision: 0.05, final10: 0.1}, final_s: 600,
  }
}

export const freshUtilizationState = () => ({streak: {dir: null, n: 0}, evals: 0, last7: null, promo_redeemed: false})
export const defaultPromo = () => ({deadline_epoch: null, five_target: 96.5, weekly_target_by_deadline: 95, redeemed: false})

// 5h window phase from elapsed time: expansion (first 3h), reconciliation (4th hour), precision (final hour), final10 (last 10 min).
export function phaseOf(length_s, remaining_s, final_s = 600) {
  const el = length_s - remaining_s
  if (remaining_s <= final_s) return 'final10'
  if (el < 3 * 3600 * length_s / 18000) return 'expansion'
  if (el < 4 * 3600 * length_s / 18000) return 'reconciliation'
  return 'precision'
}

// Median of five_pph/seven_pph over paired velocity samples; null until enough usable pairs.
export function measureRatio(pairs, {min_samples = 3, min_seven = 0.05} = {}) {
  const r = (pairs ?? []).filter(p => num(p?.five_pph) && num(p?.seven_pph) && p.seven_pph >= min_seven && p.five_pph >= 0)
    .map(p => p.five_pph / p.seven_pph).sort((a, b) => a - b)
  if (r.length < min_samples) return null
  const m = r.length >> 1
  return r.length % 2 ? r[m] : (r[m - 1] + r[m]) / 2
}

const winOk = (w, now) => w && OK_STATES.includes(w.state) && num(w.used) && num(w.reset) && w.reset > now && w.used >= 0 && w.used <= 100

export function plan({now, windows = {}, ratio_hint, duty_cycle = 1, policy, state} = {}) {
  const p = {...defaultUtilizationPolicy(), ...policy}
  const st = JSON.parse(JSON.stringify(state ?? freshUtilizationState()))
  st.evals++
  const out = {paid_overage: false, reset_redemption: false, reference_pph: p.reference_pph}
  const f = windows.five_hour, s = windows.seven_day
  const reasons = []
  if (!num(now)) reasons.push('now_invalid')
  if (!winOk(f, now)) reasons.push('five_hour_unknown:' + (f?.state ?? 'missing'))
  if (!winOk(s, now)) reasons.push('seven_day_unknown:' + (s?.state ?? 'missing'))
  if (reasons.length) {
    st.streak = {dir: null, n: 0}
    return {...out, binding: 'unknown', target_pph: null, current_pph: num(f?.pph) ? f.pph : null, correction: 'hold',
      step: {pct: 0, pph: 0, next_pph: null}, reasons: [...reasons, 'unknown_is_not_zero'], next_state: st}
  }
  // promo sprint: latch redemption only from telemetry (7d used drops sharply / reset changes); never redeem anything
  const promo = policy?.promo ? {...defaultPromo(), ...policy.promo} : null
  const l7 = st.last7
  if (l7 && (l7.used - s.used >= p.promo_drop_pts || (l7.reset !== s.reset && l7.used - s.used >= p.promo_reset_drop_pts))) st.promo_redeemed = true
  st.last7 = {used: s.used, reset: s.reset}
  const redeemed = !!(promo && (promo.redeemed || st.promo_redeemed))
  let promoActive = false, five_target = p.five_target, weekly_target = p.weekly_target, h7_end = s.reset
  if (promo && num(promo.deadline_epoch)) {
    if (redeemed) reasons.push('promo_redeemed')
    else if (now < promo.deadline_epoch) {
      promoActive = true; five_target = promo.five_target; weekly_target = promo.weekly_target_by_deadline; h7_end = promo.deadline_epoch
      reasons.push('promo_active')
    } else reasons.push('promo_missed')
  }
  const reserve5 = promoActive ? Math.max(100 - p.reserve_pts, five_target) : 100 - p.reserve_pts
  const reserve7 = promoActive ? Math.max(100 - p.reserve_pts, weekly_target) : 100 - p.reserve_pts
  const h5 = Math.max((f.reset - now) / 3600, p.min_hours)
  const h7 = Math.max((h7_end - now) / 3600, p.min_hours)
  const length_s = num(f.length_s) && f.length_s > 0 ? f.length_s : 5 * 3600
  const phase = phaseOf(length_s, f.reset - now, p.final_s)
  const deadband = p.deadband_by_phase[phase] ?? p.deadband
  const duty = clamp(num(duty_cycle) ? duty_cycle : 1, 0.05, 1)
  let ratio = null, ratio_source = 'conservative_default'
  if (num(ratio_hint) && ratio_hint > 0) { ratio = ratio_hint; ratio_source = 'hint' }
  else if (num(f.pph) && num(s.pph) && s.pph >= 0.05) { ratio = f.pph / s.pph; ratio_source = 'paired_velocity' }
  const ratio_unknown = ratio === null || ratio <= 0
  if (ratio_unknown) { ratio = p.conservative_ratio; reasons.push('ratio_unknown_conservative') }

  const five_pace = Math.max(0, (five_target - f.used) / h5)
  const weekly_pace = Math.max(0, (weekly_target - s.used) / (h7 * duty)) * ratio
  const reserve_pace = Math.min(Math.max(0, (reserve5 - f.used) / h5),
    Math.max(0, (reserve7 - s.used) / (h7 * duty)) * ratio)
  const cands = [['five_hour', five_pace], ['seven_day', weekly_pace], ['reserve', reserve_pace]]
  const [binding, target] = cands.reduce((m, c) => c[1] < m[1] ? c : m)

  const cur = num(f.pph) && f.pph >= 0 ? f.pph : null
  let dir = 'hold', next_pph = cur
  if (cur === null) reasons.push('current_pace_unknown')
  else {
    if (target > cur * (1 + deadband) && target - cur > 1e-9) dir = 'accelerate'
    else if (target < cur * (1 - deadband)) dir = 'decelerate'
  }
  if (phase === 'final10') { dir = 'hold'; reasons.push('final10_checkpoint') }
  if (dir === 'accelerate' && ratio_unknown) { dir = 'hold'; reasons.push('no_acceleration_with_unknown_ratio') }
  reasons.push('binding:' + binding, 'ratio:' + round(ratio) + ':' + ratio_source)

  // hysteresis: same direction must persist hysteresis_n evals; deceleration forced by reserve is immediate
  let correction = 'hold'
  if (dir === 'hold') st.streak = {dir: null, n: 0}
  else {
    st.streak = st.streak.dir === dir ? {dir, n: st.streak.n + 1} : {dir, n: 1}
    if (st.streak.n >= p.hysteresis_n || (dir === 'decelerate' && binding === 'reserve')) correction = dir
    else reasons.push(`hysteresis:${st.streak.n}/${p.hysteresis_n}`)
  }
  let step = {pct: 0, pph: 0, next_pph: cur}
  if (correction !== 'hold') {
    const lo = cur * (1 - p.step_pct), hi = cur > 0 ? cur * (1 + p.step_pct) : Math.min(target, p.probe_pph)
    next_pph = clamp(target, lo, hi)
    step = {pct: cur > 0 ? round((next_pph - cur) / cur, 4) : null, pph: round(next_pph - cur, 3), next_pph: round(next_pph, 3)}
    if (next_pph !== target) reasons.push('step_capped')
  }
  return {...out, binding, target_pph: round(target, 3), current_pph: cur, correction, step, reasons,
    candidates: {five_hour: round(five_pace, 3), seven_day: round(weekly_pace, 3), reserve: round(reserve_pace, 3)},
    ratio: round(ratio, 3), ratio_source, phase, avoid_large_new_work: phase === 'precision' || phase === 'final10', checkpoint: phase === 'final10',
    promo: promoActive ? 'active' : redeemed ? 'redeemed' : promo && num(promo.deadline_epoch) ? 'missed' : null, next_state: st}
}
