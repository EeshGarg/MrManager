// Rapid Fire staffing/admission policy. PURE: no I/O, time (epoch seconds) is always passed in.
// Authorized ceilings are maximums, never an assumption that capacity exists:
// admission = min(ceiling, telemetry/reserve budget, hardware, productivity evidence, queue).
import {check} from './schema.mjs'

export const ROLES = ['development', 'testing', 'sharpening', 'mrsk_historian', 'git_historian']
export const LEVELS = [1, 3, 4]
const WINDOWS = ['five_hour', 'seven_day']
const num = v => typeof v === 'number' && Number.isFinite(v)

export function defaultPolicy() {
  return {
    enabled: true,
    start: '2026-12-22T00:00:00Z',
    end: '2026-12-25T07:59:00Z', // 02:59 America/New_York
    base: {development: 10, testing: 10, sharpening: 10, mrsk_historian: 2, git_historian: 2},
    floors: {development: 2, testing: 2, sharpening: 1, mrsk_historian: 1, git_historian: 1},
    holiday_multiplier: 1, // informational ONLY: provider percentages already include it
    step_pct: 0.25, step_min: 2, expiry_step_factor: 2, expiry_min_points: 5,
    probe: 2, checkpoint_minutes: 20, min_samples: 3, expiring_capacity: true,
    hw: {cpu_max: 0.85, mem_free_min: 0.15, battery_min: 25},
  }
}

const merge = (d, p) => ({...d, ...p, base: {...d.base, ...p?.base}, floors: {...d.floors, ...p?.floors}, hw: {...d.hw, ...p?.hw}})
const secs = iso => Math.floor(Date.parse(iso) / 1000)
const policyActive = (p, now) => !!p.enabled && now >= secs(p.start) && now < secs(p.end)
const groupCount = g => Array.isArray(g) ? g.filter(x => !Array.isArray(x) || x.length).length : g ?? 1

// groups: number of independent groups, or array of groups (an array of repos = one shared product group)
export function ceilings(policy, level, groups = 1) {
  const p = merge(defaultPolicy(), policy)
  check(LEVELS.includes(level), 'level must be one of ' + LEVELS.join(', '))
  const n = groupCount(groups)
  check(Number.isInteger(n) && n >= 1, 'groups must be a positive count or a non-empty list')
  const per_role = Object.fromEntries(ROLES.map(r => [r, p.base[r] * level * n]))
  return {groups: n, level, per_role, total: Object.values(per_role).reduce((a, b) => a + b, 0)}
}

const reserveFor = (reserve, key) => num(reserve) ? reserve : num(reserve?.[key]) ? reserve[key] : 0

// Per-window projection. reserve: points (number) or {five_hour, seven_day}. end: epoch seconds of policy end.
export function forecast(windows, now, {reserve = 0, end = null} = {}) {
  check(num(now), 'now must be a number')
  const out = {}
  for (const key of WINDOWS) {
    const w = windows?.[key]
    if (!w || w.state === 'unknown' || !num(w.used) || !num(w.reset)) { out[key] = {state: 'unknown'}; continue }
    const res = reserveFor(reserve, key)
    const rate = num(w.pointsPerHour) && w.pointsPerHour >= 0 ? w.pointsPerHour : null
    const usedNow = Math.min(100, w.used + (rate ?? 0) * Math.max(0, now - (w.at ?? now)) / 3600)
    const horizon = num(end) ? Math.min(w.reset, end) : w.reset
    const hours = Math.max(0, (horizon - now) / 3600)
    const headroom = 100 - res - usedNow
    const toExhaust = rate > 0 ? Math.max(0, headroom) / rate : null
    const exhausts = headroom <= 0 || (toExhaust !== null && toExhaust < hours)
    const projected = Math.min(100, usedNow + (rate ?? 0) * hours)
    out[key] = {
      state: w.state ?? 'current', used_now: usedNow, reserve: res, headroom, burn_rate: rate,
      minutes_to_reset: Math.max(0, (w.reset - now) / 60), minutes_to_horizon: hours * 60,
      minutes_to_exhaust: toExhaust === null ? (headroom <= 0 ? 0 : null) : toExhaust * 60,
      exhausts_before_horizon: exhausts,
      sustainable_rate: hours > 0 ? Math.max(0, headroom) / hours : null, // points/hour that lands exactly on the reserve
      expected_unused_points: rate === null || exhausts ? 0 : Math.max(0, 100 - res - projected),
      horizon_is_policy_end: num(end) && end < w.reset,
    }
  }
  return out
}

const sum = (a, f) => a.reduce((s, x) => s + f(x), 0)
function validSample(s) {
  check(s && s.config?.model && s.config?.role, 'sample needs config.model and config.role')
  check(num(s.workers) && s.workers > 0 && num(s.minutes) && s.minutes > 0, 'sample workers and minutes must be positive')
  check(num(s.verified_tasks) && s.verified_tasks >= 0 && num(s.usage_points) && s.usage_points >= 0, 'sample tasks and points must be >= 0')
}

function levelsOf(rows) {
  const by = new Map()
  for (const s of rows) by.set(s.workers, [...(by.get(s.workers) ?? []), s])
  return [...by].sort((a, b) => a[0] - b[0]).map(([workers, g]) => ({workers, throughput: (m => m > 0 ? sum(g, x => x.verified_tasks) / m : null)(sum(g, x => x.minutes))}))
}

function marginal(rows) {
  const lv = levelsOf(rows)
  if (lv.length < 2) return {levels: lv, last_marginal: null, step_back_to: null, regression: false}
  const [lo, hi] = lv.slice(-2)
  if (hi.throughput === null || lo.throughput === null) return {levels: lv, last_marginal: null, step_back_to: null, regression: false}
  const m = (hi.throughput - lo.throughput) / (hi.workers - lo.workers)
  return {levels: lv, last_marginal: m, step_back_to: m < 0 ? lo.workers : null, regression: m < 0}
}

export function productivity(samples = [], {minSamples = 3} = {}) {
  samples.forEach(validSample)
  const groups = new Map()
  for (const s of samples) {
    const k = s.config.model + '|' + s.config.role
    groups.set(k, [...(groups.get(k) ?? []), s])
  }
  const configs = {}
  for (const [k, rows] of [...groups].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
    const tasks = sum(rows, s => s.verified_tasks), points = sum(rows, s => s.usage_points)
    configs[k] = {
      model: rows[0].config.model, role: rows[0].config.role, samples: rows.length,
      tasks_per_point: points > 0 ? tasks / points : null,
      tasks_per_worker_minute: (m => m > 0 ? tasks / m : null)(sum(rows, s => s.workers * s.minutes)),
      ...marginal(rows),
    }
  }
  const by_role = {}, best_by_role = {}
  for (const role of ROLES) {
    const rows = samples.filter(s => s.config.role === role)
    if (rows.length) by_role[role] = {samples: rows.length, ...marginal(rows)}
    const ranked = Object.values(configs).filter(c => c.role === role && c.tasks_per_point !== null)
      .sort((a, b) => b.tasks_per_point - a.tasks_per_point || (a.model < b.model ? -1 : 1))
    if (!ranked.length) continue
    const [best, next] = ranked
    best_by_role[role] = {
      model: best.model, tasks_per_point: best.tasks_per_point,
      margin: next ? best.tasks_per_point / next.tasks_per_point - 1 : null,
      confident: !!next && best.samples >= minSamples && next.samples >= minSamples,
    }
  }
  return {configs, by_role, best_by_role}
}

function hardware(hw, p) {
  const out = {shrink: [], severe: false, no_growth: []}
  if (!hw) return out
  if (num(hw.cpu_load) && hw.cpu_load > p.hw.cpu_max) out.shrink.push('cpu_high')
  if (num(hw.mem_free_ratio) && hw.mem_free_ratio < p.hw.mem_free_min) out.shrink.push('mem_low')
  if (hw.on_battery === true) {
    if (num(hw.battery_pct) && hw.battery_pct < p.hw.battery_min) { out.shrink.push('battery_low'); out.severe = true }
    else out.no_growth.push('on_battery')
  }
  return out
}

const shrinkTo = (act, floor, severe) => Math.min(act, Math.max(floor, Math.min(act - 1, Math.ceil(act * (severe ? 0.5 : 0.75)))))

export function admit({policy, level = 1, groups, telemetry, hardware: hw, reserves = {}, queue = {}, active = {}, samples = [], now} = {}) {
  check(num(now), 'now must be a number')
  const p = merge(defaultPolicy(), policy)
  const reasons = []
  const live = policyActive(p, now)
  const lvl = live ? level : 1
  if (!live) reasons.push('rapid_fire_inactive:1x')
  const ceil = ceilings(p, lvl, groups ?? p.groups ?? 1)
  const resPts = Object.fromEntries(WINDOWS.map(k => [k, Math.max(0, ...Object.values(reserves).map(r => reserveFor(r, k)))]))
  const fc = forecast(telemetry?.windows, now, {reserve: resPts, end: live && p.expiring_capacity ? secs(p.end) : null})
  const states = WINDOWS.map(k => fc[k].state)
  const unknown = states.includes('unknown'), stale = !unknown && states.includes('stale')
  const known = WINDOWS.map(k => fc[k]).filter(f => f.state !== 'unknown')

  // global budget factor: <1 means burn must shrink to stay above reserve until the horizon; binding = tightest window
  let factor = Infinity, binding = null, noRate = false
  if (!unknown) for (const k of WINDOWS) {
    const f = fc[k]
    const fk = f.headroom <= 0 ? 0 : f.burn_rate === null ? Infinity : f.burn_rate === 0 || f.sustainable_rate === null ? Infinity : f.sustainable_rate / f.burn_rate
    if (f.burn_rate === null) noRate = true
    if (fk < factor) { factor = fk; binding = k }
  }
  const unused = unknown || !known.length ? 0 : Math.min(...known.map(f => f.expected_unused_points))
  const expiring = unused > p.expiry_min_points
  const hwState = hardware(hw, p)
  const prod = Object.fromEntries(ROLES.map(r => [r, marginal(samples.filter(s => s.config?.role === r))]))
  const exhaustMin = Math.min(Infinity, ...known.filter(f => f.exhausts_before_horizon).map(f => f.minutes_to_exhaust ?? Infinity))
  const checkpoint_required = exhaustMin <= p.checkpoint_minutes
  if (checkpoint_required) reasons.push('checkpoint:exhaustion_within_' + p.checkpoint_minutes + 'm')
  if (unknown) reasons.push('telemetry_unknown')
  else if (stale) reasons.push('telemetry_stale')
  if (expiring) reasons.push('expiring_capacity:' + Math.round(unused) + 'pts')
  if (factor < 1) reasons.push('budget_binding:' + binding)

  const per_role = {}
  for (const role of ROLES) {
    const authorized = ceil.per_role[role], act = active[role] ?? 0, floor = p.floors[role] ?? 0
    const why = []
    let rec = act
    if (unknown) { rec = Math.min(act, floor); why.push('telemetry_unknown:floor') }
    else if (stale) why.push('telemetry_stale:hold')
    else if (factor < 1) { rec = Math.min(act, Math.max(floor, Math.floor(act * factor))); why.push('forecast_exhaustion:scale_down') }
    else if (hwState.shrink.length) { rec = shrinkTo(act, floor, hwState.severe); why.push('hardware:' + hwState.shrink.join('+')) }
    else if (prod[role].regression && act >= prod[role].step_back_to) {
      rec = Math.min(act, prod[role].step_back_to); why.push('throughput_regression:step_back')
    } else if (hwState.no_growth.length) why.push('hold:' + hwState.no_growth.join('+'))
    else {
      const m = prod[role].last_marginal
      const probe = act === 0
      if (noRate && act > 0) why.push('hold:no_burn_rate')
      else if (m !== null && m <= 0) why.push('hold:no_marginal_gain')
      else if (m === null && !probe) why.push('hold:no_productivity_data')
      else {
        const k = expiring ? p.expiry_step_factor : 1
        let step = Math.max(Math.ceil(act * p.step_pct), p.step_min) * k
        if (act === 0) step = Math.max(p.probe, step > p.step_min * k ? step : p.probe)
        const cap = act === 0 || !Number.isFinite(factor) ? Infinity : Math.max(act, Math.floor(act * factor))
        rec = Math.min(act + step, cap)
        why.push(act === 0 ? 'probe' : 'growth:+' + (rec - act))
      }
    }
    if (rec > authorized) { rec = authorized; why.push('authorized_ceiling') }
    if (num(queue[role]) && rec > queue[role]) { rec = Math.max(0, queue[role]); why.push('queue_limited') }
    per_role[role] = {authorized, recommended: rec, reasons: why}
  }
  const total_recommended = sum(Object.values(per_role), r => r.recommended)
  const totalActive = sum(ROLES, r => active[r] ?? 0)
  const mode = total_recommended > totalActive ? 'growth' : total_recommended < totalActive ? 'degrade' : 'hold'
  return {per_role, total_recommended, checkpoint_required, expected_unused_points: unused, mode, reasons, forecast: fc}
}
