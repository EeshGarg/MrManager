// Allowance pacing controller ("Rapid Fire sweet spot"). PURE: time and samples are passed in; no I/O, no model calls, no network.
// ADVISORY: deterministic scheduling may consume the result; nothing here starts or stops an agent. Reuses lib/forecast.mjs velocity()
// (rolling consumption) and lib/concurrency.mjs advice semantics (increase|hold|decrease). Projections are ESTIMATES derived from
// provider-reported usage; they are never labeled provider-reported. Missing or stale data => state 'unknown', action 'hold'.
import {velocity} from './forecast.mjs'

const num = v => typeof v === 'number' && Number.isFinite(v)
const round = (v, d = 2) => num(v) ? Math.round(v * 10 ** d) / 10 ** d : v
const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.trunc(v)))
export const CLASSES = ['dragging', 'sweet_spot', 'pushing', 'overheating']
export const BOUNDS = [90, 100, 110]          // projected % at reset: <90 dragging, 90-100 sweet_spot, 100-110 pushing, >110 overheating
const ROLLING = {
  five_hour: {minutes: [5, 15, 30, 60], weights: {5: 0.4, 15: 0.3, 30: 0.2, 60: 0.1}, len: 5 * 3600},
  seven_day: {minutes: [60, 360, 1440], weights: {60: 0.2, 360: 0.3, 1440: 0.5}, len: 7 * 86400},
}

export const defaultPacingPolicy = () => ({
  target: 96.5, band: [95, 98],
  margin: 2,              // pct points a projection must clear a class boundary by before a class change is even considered
  hysteresis_n: 3,        // consecutive evaluations beyond the margin ...
  dwell_s: 900,           // ... or this long since the candidate class first appeared
  rel_floor: 0.05,        // minimum half-width of the rate band, as a fraction of the rate
  lean: 0.5,              // classify at point + lean * (high - point): leans toward the hotter class (conservative for decelerating)
  step_max: 3, reserve_pts: 0, provider_limits: {}, promo: null, // promo: {deadline_epoch, target?}
  seven_day_mode: 'pace',  // 'pace': the weekly projection binds like any constraint. 'lead': five_hour steers; weekly is reported but never decelerates by projection alone
  seven_day_hard_stop: 97, // percent ACTUAL used of the weekly window at which new work pauses in every mode; hard_stop-5 .. hard_stop allows no acceleration
  stale_s: 600, min_samples_note: 'a rate needs two samples in a rolling window',
})

export const freshPacingState = () => ({cls: null, cand: null, n: 0, cand_since: null, evals: 0, changes: 0})
export const classOf = (v, shift = 0) => { const x = v - shift; return x < BOUNDS[0] ? 'dragging' : x <= BOUNDS[1] ? 'sweet_spot' : x <= BOUNDS[2] ? 'pushing' : 'overheating' }
const idx = c => CLASSES.indexOf(c)

// Rate band for one window: blended rolling rate, low/high across the usable rolling rates (plus an optional measured workload rate).
function rateBand(rows, now, win, p, workload_pph) {
  const cfg = ROLLING[win], vs = {}
  for (const m of cfg.minutes) { const v = velocity(rows, now, m, {stale_s: p.stale_s}); if (v.pph !== null && v.state === 'measured') vs[m] = v.pph }
  const ms = Object.keys(vs).map(Number)
  if (!ms.length) return null
  let wsum = ms.reduce((s, m) => s + cfg.weights[m], 0), blend = ms.reduce((s, m) => s + vs[m] * cfg.weights[m], 0)
  const rates = ms.map(m => vs[m])
  if (win === 'five_hour' && num(workload_pph) && workload_pph >= 0) { blend += workload_pph * 0.2; wsum += 0.2; rates.push(workload_pph) }
  const rate = blend / wsum
  const half = Math.max(rate * p.rel_floor, (Math.max(...rates) - Math.min(...rates)) / 2)
  return {rate, lo: Math.max(0, Math.min(rate - half, ...rates)), hi: Math.max(rate + half, ...rates), samples: ms, workload_used: win === 'five_hour' && num(workload_pph)}
}

// One constraint: projection of `used` at `end` with uncertainty, normalized by the constraint's own limit shift.
function constraint(name, win, used, end, now, rows, p, shift, workload_pph) {
  const h = (end - now) / 3600
  if (!(h > 0)) return {name, window: win, state: 'unknown', reason: 'window_elapsed'}
  const rb = rateBand(rows, now, win, p, workload_pph)
  if (!rb) return {name, window: win, state: 'unknown', reason: 'rate_unavailable'}
  const proj = used + rb.rate * h, lo = used + rb.lo * h, hi = used + rb.hi * h
  const eff = proj + p.lean * (hi - proj)
  return {name, window: win, state: 'estimated', used_pct: used, hours_left: round(h, 3), rate_pph: round(rb.rate, 3), rate_samples: rb.samples,
    workload_included: rb.workload_used, projected: round(proj), low: round(lo), high: round(hi), effective: round(eff), shift,
    class: classOf(eff, shift), margin_value: round(eff - shift), uncertainty_pts: round(hi - lo)}
}

export function pacing({now, windows = {}, rows = {}, workload = null, advice = null, policy, state} = {}) {
  const p = {...defaultPacingPolicy(), ...policy}
  const st = {...freshPacingState(), ...JSON.parse(JSON.stringify(state ?? {}))}
  st.evals++
  const lead = p.seven_day_mode === 'lead'
  const hardStop = num(p.seven_day_hard_stop) ? p.seven_day_hard_stop : 97
  const out = {advisory: true, read_only: true, target: p.target, band: p.band, policy: {margin: p.margin, hysteresis_n: p.hysteresis_n, dwell_s: p.dwell_s, lean: p.lean, seven_day_mode: lead ? 'lead' : 'pace', seven_day_hard_stop: hardStop},
    data_state: 'estimated', note: 'Projections are estimates computed from provider-reported usage samples; they are not provider-reported numbers.'}
  const wkOk = () => { const w = windows.seven_day; return w && num(w.used) && num(w.reset) && w.reset > now && w.used >= 0 && w.used <= 100 && ['measured', 'current'].includes(w.state) }
  const hold = (reasons, extra = {}) => {
    st.cand = null; st.n = 0
    const stop = wkOk() && windows.seven_day.used >= hardStop
    return {...out, state: 'unknown', class: 'unknown', action: stop ? 'pause_new_work' : 'hold', concurrency_delta: 0, launch_new_work: !stop, binding: 'unknown', constraints: extra.constraints ?? [],
      reasons: [...reasons, ...(stop ? ['seven_day_hard_stop'] : []), 'unknown_is_not_zero'], next_state: st}
  }
  if (!num(now)) return hold(['now_invalid'])
  const f = windows.five_hour, s = windows.seven_day
  const ok = w => w && num(w.used) && num(w.reset) && w.reset > now && w.used >= 0 && w.used <= 100 && ['measured', 'current'].includes(w.state)
  if (!ok(f)) return hold(['five_hour_unknown:' + (f?.state ?? 'missing')])

  const lim = {}, why = {}
  for (const w of ['five_hour', 'seven_day']) {
    let l = 100, r = null
    if (num(p.provider_limits?.[w]) && p.provider_limits[w] < l) { l = p.provider_limits[w]; r = 'provider_limit:' + w }
    if (num(p.reserve_pts) && p.reserve_pts > 0 && 100 - p.reserve_pts < l) { l = 100 - p.reserve_pts; r = 'reserve' }
    lim[w] = l; why[w] = r
  }
  const wl = num(workload?.agents) && num(workload?.pph_per_agent) ? workload.agents * workload.pph_per_agent : null
  const cs = []
  cs.push(constraint(why.five_hour ?? 'five_hour', 'five_hour', f.used, f.reset, now, rows.five_hour, p, lim.five_hour - 100, wl))
  const reasons = []
  if (ok(s)) {
    cs.push(constraint(why.seven_day ?? 'seven_day', 'seven_day', s.used, s.reset, now, rows.seven_day, p, lim.seven_day - 100, null))
    const pr = p.promo
    if (pr && num(pr.deadline_epoch) && pr.deadline_epoch > now && pr.deadline_epoch < s.reset)
      cs.push(constraint('promo', 'seven_day', s.used, pr.deadline_epoch, now, rows.seven_day, p, (num(pr.target) ? pr.target : p.target) - p.target + lim.seven_day - 100, null))
  } else reasons.push('seven_day_unverified:' + (s?.state ?? 'missing'))
  const known = cs.filter(c => c.state === 'estimated')
  if (known.length < cs.length) reasons.push(...cs.filter(c => c.state !== 'estimated').map(c => `${c.name}_unknown:${c.reason}`))
  if (!known.some(c => c.window === 'five_hour')) return hold(reasons, {constraints: cs})

  // lead mode: weekly projections are reported but do not steer; five_hour (and promo, if configured) bind
  const steer = lead ? known.filter(c => c.window === 'five_hour' || c.name === 'promo') : known
  if (lead && steer.length < known.length) reasons.push('seven_day_lead_mode')
  // binding = most restrictive constraint (hottest normalized value; ties prefer the tighter, non-five-hour constraint)
  const bind = steer.reduce((m, c) => c.margin_value > m.margin_value || (c.margin_value === m.margin_value && c.window === 'seven_day') ? c : m)
  const raw = bind.class, mv = bind.margin_value
  // hysteresis: class changes only when the value clears the current class's interval by `margin`, and persists N evals or dwell_s
  if (st.cls === null) { st.cls = raw; st.cand = null; st.n = 0; reasons.push('initial_class') }
  else if (raw !== st.cls) {
    const i = idx(st.cls), lo = i === 0 ? -Infinity : BOUNDS[i - 1], hi = i === 3 ? Infinity : BOUNDS[i]
    if (mv >= lo - p.margin && mv <= hi + p.margin) { st.cand = null; st.n = 0; st.cand_since = null; reasons.push('within_hysteresis_margin') }
    else {
      if (st.cand === raw) st.n++; else { st.cand = raw; st.n = 1; st.cand_since = now }
      if (st.n >= p.hysteresis_n || now - st.cand_since >= p.dwell_s) { st.cls = raw; st.cand = null; st.n = 0; st.cand_since = null; st.changes++; reasons.push('class_changed') }
      else reasons.push(`hysteresis:${st.n}/${p.hysteresis_n}`)
    }
  } else { st.cand = null; st.n = 0; st.cand_since = null }

  const cls = st.cls
  let action = {dragging: 'accelerate', sweet_spot: 'hold', pushing: 'decelerate', overheating: 'decelerate'}[cls]
  const total_lo = Math.max(...steer.map(c => c.low - c.shift))
  if (cls === 'overheating' && (total_lo >= BOUNDS[2] || steer.some(c => c.used_pct - c.shift >= 100 - 1))) { action = 'pause_new_work'; reasons.push('overheating_low_band_over_limit') }
  if (action === 'accelerate') {
    if (steer.some(c => c.high - c.shift > BOUNDS[1])) { action = 'hold'; reasons.push('uncertainty_blocks_acceleration') }
    else if (!ok(s)) { action = 'hold'; reasons.push('no_acceleration_with_weekly_unverified') }  }
  if (ok(s) && s.used >= hardStop) { action = 'pause_new_work'; reasons.push('seven_day_hard_stop') }
  else if (ok(s) && s.used >= hardStop - 5 && action === 'accelerate') { action = 'hold'; reasons.push('seven_day_near_hard_stop_no_acceleration') }
  // concurrency delta: reuse concurrency_advice semantics (increase|hold|decrease; recommended vs current agents), bounded by step_max
  const adv = advice && num(advice.recommended_agents) && num(advice.current_agents) ? advice.recommended_agents - advice.current_agents : null
  let delta = 0
  if (action === 'accelerate') { delta = adv === null ? 0 : clampInt(adv, 0, p.step_max); if (adv === null) reasons.push('advice_unknown_no_increase'); else if (delta === 0) reasons.push('concurrency_advice_limits_increase') }
  else if (action === 'decelerate') delta = -Math.max(1, adv === null ? 1 : Math.min(p.step_max, Math.max(1, -adv)))
  reasons.push('binding:' + bind.name)
  return {...out, state: 'estimated', class: cls, raw_class: raw, action, concurrency_delta: delta, launch_new_work: action !== 'pause_new_work', binding: bind.name,
    projected_at_reset: {value: bind.projected, low: bind.low, high: bind.high, effective: bind.effective, state: 'estimated'},
    constraints: cs, hysteresis: {candidate: st.cand, n: st.n, evals: st.evals, changes: st.changes}, reasons, next_state: st}
}
