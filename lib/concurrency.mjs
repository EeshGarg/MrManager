// Concurrency advice: how many productive AI agents the measured allowance pace calls for. PURE (time passed in; no I/O). ADVISORY ONLY:
// nothing here starts, stops or throttles an agent. Unknown telemetry is never zero: it forces 'hold' (AGENTS.md sections 2 and 5).
// Inputs come from lib/utilization.mjs plan() (target pace), lib/forecast.mjs windowForecast() (projection) and lib/productivity.mjs
// buildSamples() (measured points per agent-hour). The band upper bound is never exceeded, whatever a promotion target says.
const num = v => typeof v === 'number' && Number.isFinite(v)
const round = (v, d = 2) => num(v) ? Math.round(v * 10 ** d) / 10 ** d : v
const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.trunc(v)))
const WINDOWS = ['five_hour', 'seven_day']

export const defaultConcurrencyPolicy = () => ({
  min_agents: 1, max_agents: 12, band: [90, 95], step_max: 3, deadband: 0.1,
  min_hours: 3,        // hours of paired usage and worker data before points per agent-hour counts as measured
  stale_states: ['stale', 'unavailable', 'unknown'],
})

// Points per agent-hour from productivity samples (pool-level; provider-measured points over measured worker-hours). Hours are counted
// once even when several role/model samples share them. Fewer than min_hours of data is 'unknown', never a guess.
export function observedPphPerAgent(samples, {min_hours = defaultConcurrencyPolicy().min_hours} = {}) {
  const by = new Map()
  for (const s of samples ?? []) {
    if (!num(s?.hour) || !num(s.usage_points) || !(s.workers > 0) || !(s.minutes > 0)) continue
    const h = by.get(s.hour) ?? {points: 0, agent_hours: s.workers * s.minutes / 60}
    h.points += s.usage_points
    by.set(s.hour, h)
  }
  const hs = [...by.values()], agent_hours = hs.reduce((a, h) => a + h.agent_hours, 0), points = hs.reduce((a, h) => a + h.points, 0)
  if (hs.length < min_hours || !(agent_hours > 0)) return {pph_per_agent: null, state: 'unknown', hours: hs.length, source: 'provider-measured usage / measured worker-hours'}
  return {pph_per_agent: round(points / agent_hours, 4), state: 'measured', hours: hs.length, source: 'provider-measured usage / measured worker-hours'}
}

const readyCount = r => num(r) ? r : num(r?.count) ? r.count : num(r?.ready) ? r.ready : null
const usableFc = (f, stale) => f && num(f.projected_at_reset?.value) && !stale.includes(f.projected_at_reset.state) ? f.projected_at_reset.value : null

// Largest pace (points/hour) that still ends the five-hour window at or below the band's upper bound.
function bandPaceCap(f, now, hi) {
  if (!f || !num(f.used_pct)) return null
  const hours = num(f.reset) && f.reset > now ? (f.reset - now) / 3600 : null
  return hours ? Math.max(0, (hi - f.used_pct) / hours) : null
}

export function concurrencyAdvice({util, forecast = {}, readyWork, now, pool = null, current_agents = null, observed = null, policy} = {}) {
  const p = {...defaultConcurrencyPolicy(), ...policy}
  const [, hi] = p.band
  const max = Math.max(p.min_agents, Math.trunc(p.max_agents)), min = Math.max(1, Math.trunc(p.min_agents))
  const reasons = ['advisory_only'], ready = readyCount(readyWork)
  const cur = Number.isInteger(current_agents) && current_agents >= 0 ? current_agents : null
  const per = observed && observed.state === 'measured' && num(observed.pph_per_agent) && observed.pph_per_agent > 0 ? observed.pph_per_agent : null
  const target = util && num(util.target_pph) && util.binding !== 'unknown' ? util.target_pph : null
  const pace = util && num(util.current_pph) ? util.current_pph : null
  const holdN = cur === null ? null : clampInt(cur, min, max)
  const base = {advisory: true, pool, current_agents: cur, bounds: {min: min, max, band: p.band},
    pace: {target_pph: target, current_pph: pace, pph_per_agent: per, per_agent_state: observed?.state ?? 'unknown',
      binding: util?.binding ?? 'unknown', phase: util?.phase ?? null, promo: util?.promo ?? null},
    ready_work: ready}
  const out = (direction, n, limited_by, extra = {}) => ({...base, direction, recommended_agents: n, limited_by, reasons, ...extra})

  // 1. telemetry gate: never act on unknown data
  const unknown = []
  if (target === null) unknown.push('target_pace_unknown')
  if (pace === null) unknown.push('current_pace_unknown')
  if (per === null) unknown.push('agent_rate_unknown')
  if (cur === null) unknown.push('current_agents_unknown')
  if (ready === null) unknown.push('ready_work_unknown')
  if (unknown.length) { reasons.push(...unknown, 'unknown_is_not_zero'); return out('hold', holdN, 'unknown_telemetry') }

  // 2. band guard: a projected overshoot of the upper bound means fewer agents, whatever else is true
  const over = WINDOWS.filter(w => { const v = usableFc(forecast[w], p.stale_states); return v !== null && v > hi })
  if (util.promo === 'active') reasons.push('promo_active_deadline_target')
  const deadlineBound = util.promo === 'active' && util.binding === 'seven_day'

  const clampTo = n => clampInt(n, min, max)
  if (over.length) {
    reasons.push(...over.map(w => `projected_over_band:${w}`))
    const n = clampTo(cur - Math.max(1, Math.ceil(Math.max(0, pace - target) / per)))
    return out(n < cur ? 'decrease' : 'hold', n < cur ? n : holdN, 'allowance', {band_guard: over})
  }

  // 3. direction from measured pace against the target pace
  const lo = target * (1 - p.deadband), hiB = target * (1 + p.deadband)
  if (pace > hiB) {
    const n = clampTo(cur - Math.min(p.step_max, Math.max(1, Math.ceil((pace - target) / per))))
    reasons.push('ahead_of_target')
    return n < cur ? out('decrease', n, deadlineBound ? 'deadline' : 'allowance') : out('hold', holdN, 'allowance', {})
  }
  if (pace >= lo) { reasons.push('on_target'); return out('hold', holdN, deadlineBound ? 'deadline' : 'allowance') }

  // behind target: want more agents, bounded by ready work, band cap, step and the configured maximum
  reasons.push('behind_target')
  let want = Math.max(1, Math.ceil((target - pace) / per)), limited = deadlineBound ? 'deadline' : 'allowance'
  const cap = bandPaceCap(forecast.five_hour, now, hi)
  if (cap !== null && pace + want * per > cap) {
    const fit = Math.max(0, Math.floor((cap - pace) / per))
    reasons.push('band_upper_bound_cap')
    want = Math.min(want, fit); limited = 'allowance'
  } else if (cap === null && forecast.five_hour) reasons.push('band_cap_unverified')
  if (want > p.step_max) { want = p.step_max; reasons.push('step_capped') }
  if (cur + want > max) { want = Math.max(0, max - cur); reasons.push('max_agents_cap') }
  if (ready < want || ready === 0) {
    reasons.push('ready_work_low')
    want = Math.min(want, ready); limited = 'ready_work'
  }
  if (want <= 0) {
    // starvation (or no capacity left): hold, and when the queue is the limit, ask for deeper engineering audits rather than filler
    return out('hold', holdN, ready === 0 ? 'ready_work' : limited, ready === 0 || limited === 'ready_work' ? {recommended_action: 'dispatch_deeper_audit'} : {})
  }
  return out('increase', cur + want, limited, limited === 'ready_work' ? {recommended_action: 'dispatch_deeper_audit'} : {})
}
