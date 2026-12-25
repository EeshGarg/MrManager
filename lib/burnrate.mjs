// Burn-rate forecast for one usage window. PURE: samples and the clock are passed in; no I/O, no model calls, no network.
// Everything here is an ESTIMATE derived from usage samples MrManager recorded itself. It is never provider-reported.
// Missing or unusable data yields forecast: null with a reason; it is never zero.
const num = v => typeof v === 'number' && Number.isFinite(v)
const round = (v, d = 2) => num(v) ? Math.round(v * 10 ** d) / 10 ** d : v

export const BURN_DEFAULTS = {recent_minutes: 60, min_span_s: 300, stale_s: 900, limit: 100}

const NOTE = 'Estimate derived from usage samples recorded by MrManager; not provider-reported.'

// samples: [{used, captured, resets}] (epoch seconds, percent); window: {used, reset, length_s}.
export function burnForecast({samples, now, window = {}, opts} = {}) {
  const o = {...BURN_DEFAULTS, ...opts}
  const out = {estimate: true, provider_reported: false, source: 'recorded_samples', unit: 'percent_points_per_hour', note: NOTE}
  const none = (reason, basis) => ({...out, forecast: null, reason, basis})
  if (!num(now)) return none('now_invalid', {samples: 0, span_s: 0})
  const reset = window.reset
  // Only samples of the current window instance (same reset) and not from the future count.
  const rows = (Array.isArray(samples) ? samples : []).filter(r => num(r?.used) && num(r?.captured) && r.captured <= now && (!num(reset) || r.resets === reset))
    .sort((a, b) => a.captured - b.captured)
  const span = rows.length > 1 ? rows.at(-1).captured - rows[0].captured : 0
  const basis = {samples: rows.length, span_s: span, ...(rows.length ? {first: rows[0].captured, last: rows.at(-1).captured, age_s: now - rows.at(-1).captured} : {})}
  if (rows.length < 2) return none('insufficient_samples', basis)
  if (span < o.min_span_s) return none('span_too_short', basis)
  if (basis.age_s > o.stale_s) return none('stale_samples', basis)
  if (!num(reset) || reset <= now) return none('window_elapsed_or_unknown', basis)

  const last = rows.at(-1), used = num(window.used) ? window.used : last.used
  const gain = (a, b) => Math.max(0, b.used - a.used)   // within one reset, usage only grows; a dip is noise, not negative burn
  // Recent rate: samples inside the last recent_minutes.
  const cut = now - o.recent_minutes * 60, rec = rows.filter(r => r.captured >= cut)
  const recSpan = rec.length > 1 ? rec.at(-1).captured - rec[0].captured : 0
  const recent = rec.length > 1 && recSpan >= o.min_span_s
    ? {minutes: o.recent_minutes, per_hour: round(gain(rec[0], rec.at(-1)) / (recSpan / 3600), 3), samples: rec.length, span_s: recSpan} : null
  // Since window start: assumes the window began at 0 used; only meaningful when the window length is known.
  const start = num(window.length_s) ? reset - window.length_s : null
  const elapsed = start === null ? 0 : now - start
  const sinceStart = start !== null && elapsed >= o.min_span_s && elapsed <= window.length_s
    ? {per_hour: round(Math.max(0, used) / (elapsed / 3600), 3), elapsed_s: elapsed, assumes: 'zero usage at window start'} : null
  const pick = recent ? 'recent' : sinceStart ? 'since_window_start' : null
  if (!pick) return none('no_usable_rate', basis)
  const rate = pick === 'recent' ? recent.per_hour : sinceStart.per_hour
  const hoursLeft = (reset - now) / 3600
  const projected = round(used + rate * hoursLeft)
  let ttl = null
  if (used >= o.limit) ttl = {seconds: 0, at: now, before_reset: true}
  else if (rate > 0) {
    const s = Math.round((o.limit - used) / rate * 3600)
    ttl = {seconds: s, at: now + s, before_reset: now + s < reset}
  }
  return {...out, forecast: {
    used, rate_basis: pick, rate_per_hour: rate, burn_rate: {recent, since_window_start: sinceStart},
    hours_to_reset: round(hoursLeft, 3), projected_at_reset: projected, limit: o.limit, time_to_limit: ttl,
    ...(ttl === null ? {time_to_limit_reason: 'no_consumption_measured'} : {}),
  }, reason: null, basis}
}

// One short human line, always labelled as an estimate.
export function burnLine(win, r) {
  if (!r?.forecast) return `${win}: forecast unavailable (${r?.reason ?? 'unknown'}) [estimate]`
  const f = r.forecast, h = s => s < 5400 ? `${Math.round(s / 60)}m` : `${round(s / 3600, 1)}h`
  const ttl = f.time_to_limit ? (f.time_to_limit.before_reset ? `limit in ~${h(f.time_to_limit.seconds)}` : 'limit not reached before reset') : 'no burn measured'
  return `${win}: ~${f.rate_per_hour}%/h (${f.rate_basis === 'recent' ? 'last ' + f.burn_rate.recent.minutes + 'm' : 'since window start'}), projected ~${f.projected_at_reset}% at reset, ${ttl} [estimate from ${r.basis.samples} recorded samples over ${h(r.basis.span_s)}; not provider-reported]`
}
