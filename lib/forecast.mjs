// Continuous forecasting + adaptive scaling (doctrine). PURE: no I/O except the explicit db helpers; time (epoch seconds) is always passed in.
// Extends staffing.mjs: same growth-step semantics (step_pct/step_min/probe), never a ratio multiply of agent counts.
// Every measurement carries a state: 'measured' | 'estimated' | 'stale' | 'unavailable'. Missing data is never zero.
import {check} from './schema.mjs'
import {defaultPolicy} from './staffing.mjs'
import {sanitize, scrub as chScrub} from './channel.mjs'

export const ROLLING = [5, 15, 30, 60]
export const BLEND = {5: 0.4, 15: 0.3, 30: 0.2, 60: 0.1}
export const STATES = ['measured', 'estimated', 'stale', 'unavailable']
const num = v => typeof v === 'number' && Number.isFinite(v)
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const round = (v, d = 2) => num(v) ? Math.round(v * 10 ** d) / 10 ** d : v

export const MIGRATION_SQL = `CREATE TABLE forecasts(pool TEXT, win TEXT, made_at INTEGER, reset INTEGER, projected REAL, actual REAL, horizon_s INTEGER, PRIMARY KEY(pool,win,made_at));`

export function defaultForecastPolicy() {
  const s = defaultPolicy()
  return {
    target: 92.5, band: [90, 95], stale_s: 600, min_confidence: 0.3,
    step_pct: s.step_pct, step_min: s.step_min, probe: s.probe,
    hysteresis_n: 3, hysteresis_s: 900, cooldown_s: 600, history: 24,
    promotions: [],
  }
}
const fpolicy = p => ({...defaultForecastPolicy(), ...p})

// points/hour over the last `minutes`, summing only segments whose two samples share the same reset.
export function velocity(samples, now, minutes, {stale_s = 600} = {}) {
  check(num(now) && num(minutes) && minutes > 0, 'now and minutes must be numbers')
  const rows = (samples ?? []).filter(r => num(r?.used) && num(r?.captured) && r.captured <= now && r.captured >= now - minutes * 60)
    .sort((a, b) => a.captured - b.captured)
  const base = {minutes, pph: null, state: 'unavailable', reason: 'insufficient', points: rows.length, span_s: 0, age_s: rows.length ? now - rows.at(-1).captured : null}
  if (rows.length < 2) return base
  let gain = 0, span = 0
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i]
    if (a.resets !== b.resets || b.captured <= a.captured) continue
    gain += Math.max(0, b.used - a.used); span += b.captured - a.captured
  }
  if (span <= 0) return base
  return {...base, pph: gain / (span / 3600), state: base.age_s > stale_s ? 'stale' : 'measured', reason: null, span_s: span}
}

// Promotions: multipliers (unless provider_adjusted), credits (configured points), manual resets (alerts, never redeemed).
export const RESET_ALERTS = [[3600, 'T-1h'], [6 * 3600, 'T-6h'], [24 * 3600, 'T-24h']]
export function promotionsAt(promotions, now) {
  const out = {multiplier: 1, applied: [], credit_points: 0, alerts: [], reasons: [], active: []}
  const at = iso => typeof iso === 'number' ? iso : Math.floor(Date.parse(iso) / 1000)
  for (const p of promotions ?? []) {
    const s = at(p.starts), e = at(p.ends)
    if (!(now >= s && now < e)) continue
    out.active.push(p.id)
    if (p.kind === 'multiplier') {
      if (p.provider_adjusted) out.reasons.push(`promo:${p.id}:provider_adjusted:not_applied`)
      else if (num(p.value) && p.value > 0) { out.multiplier *= p.value; out.applied.push(p.id); out.reasons.push(`promo:${p.id}:x${p.value}`) }
    } else if (p.kind === 'credit') {
      if (num(p.value) && p.value > 0) { out.credit_points += p.value; out.reasons.push(`promo:${p.id}:credit:${p.value}pts:configured`) }
    } else if (p.kind === 'reset') {
      const left = e - now
      const hit = RESET_ALERTS.find(([t]) => left <= t)
      if (hit) out.alerts.push({id: p.id, threshold: hit[1], seconds_left: left, redeem: 'never automatic'})
    }
  }
  return out
}

const stateOf = (used, wstate) => !num(used) || wstate === 'unknown' ? 'unavailable' : wstate === 'stale' ? 'stale' : 'measured'

export function windowForecast({window: win, length_s, used, reset, now, rows = [], state, policy, promotions} = {}) {
  check(win === 'five_hour' || win === 'seven_day', 'window must be five_hour or seven_day')
  check(num(now), 'now must be a number')
  const p = fpolicy(policy)
  const promo = promotionsAt(promotions ?? p.promotions, now)
  const st = stateOf(used, state)
  const out = {window: win, state: st, elapsed_pct: null, used_pct: num(used) ? used : null, target: p.target, band: p.band,
    required_velocity: null, current_velocity: {}, blend: null, projected_at_reset: null,
    acceleration_needed: null, trajectory: null, trajectory_state: 'unavailable', confidence: 0, promotions: promo, reasons: [...promo.reasons]}
  const known = num(length_s) && length_s > 0 && num(reset)
  if (known) out.elapsed_pct = round(clamp((now - (reset - length_s)) / length_s * 100, 0, 100))
  const hoursLeft = num(reset) ? Math.max(0, (reset - now) / 3600) : null
  if (st !== 'unavailable' && hoursLeft > 0) {
    out.required_velocity = {value: Math.max(0, p.target - used) / hoursLeft, state: st}
  } else out.reasons.push(st === 'unavailable' ? 'usage_unavailable' : 'window_elapsed')

  const vs = {}
  for (const m of ROLLING) {
    const v = velocity(rows, now, m, {stale_s: p.stale_s})
    vs[m] = v.pph === null ? v : {...v, pph: v.pph / promo.multiplier}
  }
  out.current_velocity = vs
  const usable = ROLLING.filter(m => vs[m].pph !== null)
  const wsum = usable.reduce((s, m) => s + BLEND[m], 0)
  if (usable.length) {
    const val = usable.reduce((s, m) => s + vs[m].pph * BLEND[m], 0) / wsum
    const bstate = usable.some(m => vs[m].state === 'stale') ? 'stale' : usable.length < ROLLING.length ? 'estimated' : 'measured'
    out.blend = {value: val, state: st === 'stale' ? 'stale' : bstate, from: usable}
  } else out.reasons.push('velocity_insufficient')

  if (out.blend && st !== 'unavailable' && hoursLeft !== null) {
    out.projected_at_reset = {value: Math.min(100, used + out.blend.value * hoursLeft), state: out.blend.state === 'measured' ? st : out.blend.state === 'stale' || st === 'stale' ? 'stale' : 'estimated'}
  }
  if (out.required_velocity && out.blend) {
    const d = out.required_velocity.value - out.blend.value
    out.acceleration_needed = {delta: d, ratio: out.blend.value > 0 ? out.required_velocity.value / out.blend.value : null,
      state: out.required_velocity.state === 'measured' && out.blend.state === 'measured' ? 'measured' : 'estimated'}
  }
  const [lo, hi] = p.band
  if (out.projected_at_reset) {
    const pr = out.projected_at_reset.value
    out.trajectory = pr < lo ? 'below' : pr > hi ? 'above' : 'on'
    out.trajectory_state = out.projected_at_reset.state
  } else if (st !== 'unavailable' && out.elapsed_pct !== null) {
    // no velocity: compare pace to the target pace (estimate only)
    const pace = p.target * out.elapsed_pct / 100, tol = (hi - lo) / 2
    out.trajectory = used < pace - tol ? 'below' : used > pace + tol ? 'above' : 'on'
    out.trajectory_state = 'estimated'
    out.reasons.push('trajectory_from_pace')
  }
  // confidence: state ceiling x (sample count, agreement across rolling windows, data freshness)
  const n = vs[60].points ?? 0
  const count = clamp(n / 12, 0, 1)
  const ps = usable.map(m => vs[m].pph)
  const mean = ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 0
  const spread = ps.length > 1 ? (Math.max(...ps) - Math.min(...ps)) / Math.max(mean, 1) : ps.length ? 0.5 : 1
  const ages = ROLLING.map(m => vs[m].age_s).filter(num)
  const age = ages.length ? clamp(1 - Math.min(...ages) / 1800, 0, 1) : 0
  const ceil = {measured: 1, estimated: 0.5, stale: 0.25, unavailable: 0}[out.trajectory_state]
  out.confidence = round(ceil * (0.4 * count + 0.3 * (1 / (1 + spread)) + 0.3 * age), 3)
  return out
}

const freshState = () => ({v: 1, streak: {dir: null, n: 0, since: null}, last_change_at: null, last_action: 'hold', evals: 0, changes: []})
const pickBinding = fcs => {
  const known = Object.values(fcs ?? {}).filter(f => f?.trajectory && num(f.projected_at_reset?.value ?? f.used_pct))
  if (!known.length) return null
  const key = f => f.projected_at_reset?.value ?? f.used_pct
  return known.sort((a, b) => key(b) - key(a) || (a.window < b.window ? -1 : 1))[0]
}

// input: {now, forecasts:{five_hour,seven_day}, queue, active, ceiling?, floor?, marginal?, reserve_ok?, hardware_ok?}
export function controller(state, input, policy) {
  const p = fpolicy(policy)
  const s = JSON.parse(JSON.stringify(state ?? freshState()))
  const {now, queue = 0, active = 0, marginal = null, reserve_ok = true, hardware_ok = true, ceiling = Infinity, floor = 0} = input
  check(num(now), 'now must be a number')
  const reasons = []
  const b = pickBinding(input.forecasts)
  s.evals++
  let dir = null
  if (!b) reasons.push('no_binding_window:telemetry_unavailable')
  else {
    reasons.push('binding:' + b.window)
    if (b.confidence < p.min_confidence) reasons.push('low_confidence:' + b.confidence)
    else dir = b.trajectory === 'below' ? 'up' : b.trajectory === 'above' ? 'down' : null
  }
  if (dir && s.streak.dir === dir) s.streak.n++
  else s.streak = dir ? {dir, n: 1, since: now} : {dir: null, n: 0, since: null}
  const prefer_efficient = b?.trajectory === 'above' && dir !== null
  if (prefer_efficient) reasons.push('prefer_efficient_models')
  const held = dir && !(s.streak.n >= p.hysteresis_n || now - s.streak.since >= p.hysteresis_s)
  const cooling = s.last_change_at !== null && now - s.last_change_at < p.cooldown_s
  let action = 'hold', step = 0
  if (!dir) reasons.push('on_trajectory_or_no_signal')
  else if (held) reasons.push(`hysteresis:${s.streak.n}/${p.hysteresis_n}`)
  else if (cooling) reasons.push('cooldown')
  else {
    const grow = active === 0 ? p.probe : Math.max(Math.ceil(active * p.step_pct), p.step_min)
    if (dir === 'up') {
      if (!(queue > 0)) reasons.push('no_outstanding_work')
      else if (num(marginal) && marginal < 0) reasons.push('negative_marginal_productivity')
      else if (!reserve_ok) reasons.push('reserve_bound')
      else if (!hardware_ok) reasons.push('hardware_bound')
      else {
        step = Math.max(0, Math.min(grow, queue, ceiling - active))
        if (step > 0) action = 'scale_up'; else reasons.push('ceiling_or_queue_bound')
      }
    } else {
      step = Math.max(0, Math.min(grow, active - floor))
      if (step > 0) action = 'scale_down'; else reasons.push('at_floor')
    }
  }
  if (action !== 'hold') {
    s.last_change_at = now; s.streak = {dir: null, n: 0, since: null}
    s.changes = [...s.changes, {t: now, action, step}].slice(-p.history)
  }
  s.last_action = action
  return {action, step, reasons, prefer_efficient, binding: b?.window ?? null, next_state: s}
}

// ---- forecast accuracy ----
export function recordForecast(db, {pool, win, made_at, reset, projected, horizon_s}) {
  check(num(made_at) && num(reset) && num(projected), 'forecast row needs made_at, reset, projected')
  db.prepare('INSERT OR REPLACE INTO forecasts(pool,win,made_at,reset,projected,actual,horizon_s) VALUES(?,?,?,?,?,NULL,?)')
    .run(pool, win, made_at, reset, projected, horizon_s ?? Math.max(0, reset - made_at))
}

// rows_by_window: {five_hour: rows[], ...} or keyed 'pool|win'; actual = last used seen under the forecast's reset.
export function settleForecasts(db, rows_by_window, now, {tolerance_s = 120} = {}) {
  const pending = db.prepare('SELECT pool,win,made_at,reset FROM forecasts WHERE actual IS NULL AND reset<=?').all(now)
  const set = db.prepare('UPDATE forecasts SET actual=? WHERE pool=? AND win=? AND made_at=?')
  let settled = 0
  for (const f of pending) {
    const rows = rows_by_window?.[`${f.pool}|${f.win}`] ?? rows_by_window?.[f.win] ?? []
    const mine = rows.filter(r => num(r.used) && num(r.resets) && Math.abs(r.resets - f.reset) <= tolerance_s && r.captured <= f.reset + tolerance_s)
      .sort((a, b) => a.captured - b.captured)
    if (!mine.length) continue
    set.run(mine.at(-1).used, f.pool, f.win, f.made_at); settled++
  }
  return {settled, pending: pending.length - settled}
}

export function accuracy(db, {pool, win, since = 0} = {}) {
  const rows = db.prepare('SELECT projected,actual FROM forecasts WHERE pool=? AND win=? AND actual IS NOT NULL AND made_at>=?').all(pool, win, since)
  if (!rows.length) return {count: 0, mae: null, bias: null, state: 'unavailable'}
  const errs = rows.map(r => r.projected - r.actual)
  return {count: rows.length, mae: errs.reduce((a, e) => a + Math.abs(e), 0) / rows.length, bias: errs.reduce((a, e) => a + e, 0) / rows.length, state: 'measured'}
}

// ---- hourly self-evaluation ----
const scrub = t => chScrub(String(t ?? '')
  .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
  .replace(/[A-Za-z]:[\\/][^\s|)]*/g, '[path]')
  .replace(/(?:^|\s)\/(?:home|Users|etc|var)\/[^\s|)]*/g, ' [path]')
  .replace(/\b(?:sk|ghp|gho|xox[a-z]|AKIA)[-_A-Za-z0-9]{12,}\b/g, '[token]')
  .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[token]'))
// Free text that reaches the report must match a strict identifier shape; anything else is replaced, never interpolated.
const ident = v => typeof v === 'string' && /^[a-z0-9_.-]{1,40}$/.test(v) ? v : '[redacted]'
const key = v => typeof v === 'string' && /^[a-z0-9_.|-]{1,60}$/.test(v) ? v : '[redacted]'
const BOTTLENECKS = new Set(['cpu_high', 'mem_low', 'on_battery', 'battery_low', 'disk_low', 'disk_slow', 'network', 'gpu_high'])
const deepScrub = v => typeof v === 'string' ? scrub(v) : Array.isArray(v) ? v.map(deepScrub)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [/^[a-z0-9_.|-]{1,60}$/.test(k) ? k : '[redacted]', deepScrub(x)])) : v
const f1 = v => num(v) ? round(v, 1).toFixed(1) : 'n/a'

export function selfEvaluation({pool = 'default', now, forecasts = {}, controller_state, staffing, productivity, hardware, accuracy: acc = {}, idle = {}} = {}) {
  check(num(now), 'now must be a number')
  const wins = Object.entries(forecasts).map(([k, f]) => ({window: ident(k), used_pct: f?.used_pct ?? null, elapsed_pct: f?.elapsed_pct ?? null,
    target: f?.target ?? null, projected: f?.projected_at_reset?.value ?? null, projected_state: f?.projected_at_reset?.state ?? f?.trajectory_state ?? 'unavailable', trajectory_state: f?.trajectory_state ?? 'unavailable', trajectory: f?.trajectory ?? null, confidence: f?.confidence ?? 0, state: f?.state ?? 'unavailable'}))
  const changes = (controller_state?.changes ?? []).filter(c => c.t > now - 3600)
  const hw = []
  if (Array.isArray(hardware?.bottlenecks)) hw.push(...hardware.bottlenecks.map(b => BOTTLENECKS.has(b) ? b : '[redacted]'))
  else if (hardware) {
    if (num(hardware.cpu_load) && hardware.cpu_load > 0.85) hw.push('cpu_high')
    if (num(hardware.mem_free_ratio) && hardware.mem_free_ratio < 0.15) hw.push('mem_low')
    if (hardware.on_battery === true) hw.push('on_battery')
  }
  const causes = []
  const below = wins.some(w => w.trajectory === 'below')
  const staleTel = wins.length === 0 || wins.some(w => w.state === 'stale' || w.state === 'unavailable')
  if (idle.queue === 0) causes.push('no_queue')
  if (staleTel) causes.push('telemetry_stale')
  if (hw.length) causes.push('hardware_bound')
  if (hardware == null) causes.push('hardware_unknown')
  if (idle.reserve_bound || (staffing?.reasons ?? []).some(r => String(r).startsWith('budget_binding'))) causes.push('reserve_bound')
  if ((staffing?.reasons ?? []).some(r => String(r).startsWith('rapid_fire_inactive'))) causes.push('policy_inactive')
  const idleWins = wins.filter(w => w.trajectory === 'below' && num(w.projected)).map(w => ({window: w.window, idle_points: round(Math.max(0, w.target - w.projected), 1)}))
  const eff = Object.values(productivity?.configs ?? {}).filter(c => Number.isFinite(c.tasks_per_point))
    .map(c => ({model: ident(c.model), role: ident(c.role), tasks_per_point: round(c.tasks_per_point, 4), samples: c.samples}))
    .sort((a, b) => b.tasks_per_point - a.tasks_per_point || (a.model < b.model ? -1 : 1))
  const rec = []
  if (staleTel) rec.push('restore or verify usage telemetry before raising allocation')
  if (below && !causes.includes('no_queue') && !causes.includes('hardware_bound') && !causes.includes('reserve_bound')) rec.push('release additional approved work to close the utilization gap')
  if (below && causes.includes('no_queue')) rec.push('queue is empty: council should approve more independent work')
  if (hw.length) rec.push('hardware bound (' + hw.join(', ') + '): move work to remote capacity or wait')
  if (wins.some(w => w.trajectory === 'above')) rec.push('above trajectory: reduce admissions and prefer efficient models')
  for (const [k, a] of Object.entries(acc)) if (a?.count >= 3 && Math.abs(a.bias) > 5) rec.push(`${key(k)} forecasts are biased ${a.bias > 0 ? 'high' : 'low'} by ${f1(Math.abs(a.bias))} points: recalibrate`)
  if (controller_state?.changes && changes.length >= 4) rec.push('frequent allocation changes: consider widening hysteresis')
  if (!rec.length) rec.push('no change recommended')
  const report = deepScrub({pool: ident(pool), at: now, utilization: wins, accuracy: acc, allocation: {changes_last_hour: changes.length, last: changes.at(-1) ?? null, mode: staffing?.mode ?? null, total_recommended: staffing?.total_recommended ?? null},
    idle: {causes, idle_points: idleWins, queue: idle.queue ?? null}, model_efficiency: eff, hardware_bottlenecks: hw, recommendations: rec})
  const md = [
    `# Hourly utilization self-evaluation (${new Date(now * 1000).toISOString()})`, '',
    '## Utilization (actual vs target)', ...(wins.length ? wins.map(w => `- ${w.window}: used ${f1(w.used_pct)}% / elapsed ${f1(w.elapsed_pct)}% / projected ${f1(w.projected)}% (${w.projected_state}) vs target ${f1(w.target)}%, ${w.trajectory ?? 'unknown'} (trajectory ${w.trajectory_state}; confidence ${w.confidence}; usage data ${w.state})`) : ['- no window data']), '',
    '## Forecast accuracy', ...(Object.keys(acc).length ? Object.entries(acc).map(([k, a]) => `- ${key(k)}: n=${a?.count ?? 0}, MAE ${f1(a?.mae)}, bias ${f1(a?.bias)}`) : ['- no settled forecasts']), '',
    '## Allocation changes', `- last hour: ${changes.length}${changes.length ? ' (' + changes.map(c => `${ident(c.action)} ${num(c.step) ? c.step : ident(c.step)}`).join(', ') + ')' : ''}`, `- staffing mode: ${staffing?.mode == null ? 'n/a' : ident(staffing.mode)}`, '',
    '## Idle capacity', `- likely causes: ${causes.length ? causes.join(', ') : 'none'}`, ...idleWins.map(i => `- ${i.window}: ~${i.idle_points} points below target`), '',
    '## Model efficiency', ...(eff.length ? eff.map(e => `- ${e.model}/${e.role}: ${e.tasks_per_point} tasks/point (${e.samples} samples)`) : ['- no productivity data']), '',
    '## Hardware bottlenecks', `- ${hw.length ? hw.join(', ') : hardware == null ? 'hardware telemetry unavailable' : 'none'}`, '',
    '## Recommendations for next council', ...rec.map(r => '- ' + r), '',
  ].join('\n')
  const markdown = scrub(md)
  const sanitizer = sanitize(markdown)
  return {report, markdown: sanitizer.ok ? markdown : null, sanitizer}
}

export function capabilityMatrix({modelAllowances = false, providerCredits = false} = {}) {
  const c = (id, status, note) => ({id, status, note})
  return [
    c('five_hour_allowance', 'operational', 'provider telemetry via monitor snapshot'),
    c('weekly_allowance', 'operational', 'provider telemetry via monitor snapshot'),
    c('model_specific_allowances', modelAllowances ? 'operational' : 'no-telemetry', modelAllowances ? 'provided by telemetry adapter' : 'no provider source; never assumed'),
    c('promotional_multipliers', 'advisory', 'configured via policy.promotions; skipped when provider_adjusted'),
    c('promotional_credits', providerCredits ? 'operational' : 'no-telemetry', 'configured only; provider does not expose credits'),
    c('reset_availability_expiry', 'advisory', 'configured resets alert at T-24h/T-6h/T-1h; never redeemed automatically'),
    c('consumption_velocity', 'operational', 'rolling 5/15/30/60 min, same-reset segments only'),
    c('forecasting', 'operational', 'projection, required velocity, trajectory and confidence per window'),
    c('progressive_scaling', 'advisory', 'controller recommends bounded steps; hysteresis and cooldown'),
    c('adaptive_token_economics', 'advisory', 'tasks per point from productivity samples; rework and hardware cost not measured'),
    c('forecast_accuracy', 'operational', 'forecasts table, settled at reset'),
    c('hourly_self_evaluation', 'operational', 'sanitized report for the channel'),
    c('remote_hardware', 'advisory', 'via MrLAN; not scheduled by this module'),
    c('paid_spending', 'unimplemented', 'by design: no spending or reset redemption actions'),
  ]
}
