// Usage-forecast persistence, accuracy scoring and pace views. Everything here is an ESTIMATE derived from usage samples MrManager
// recorded itself; it is never provider-reported. Pure functions take time and data as arguments (injected clock). The few db helpers
// take an open db handle and only touch the additive table forecast_snapshots (CREATE TABLE IF NOT EXISTS, no schema bump).
// No compartment data is involved: rows are keyed by pool and window only, never by project.
const num = v => typeof v === 'number' && Number.isFinite(v)
const round = (v, d = 2) => num(v) ? Math.round(v * 10 ** d) / 10 ** d : v

export const SNAPSHOT_EVERY_S = 900
export const RETAIN_S = 30 * 86400
export const RESET_TOLERANCE_S = 120
export const PRUNE_BATCH = 500
export const DEFAULT_WEEKLY_TARGET_PCT = 95
export const BUCKETS = [
  {id: '0-1h', max_s: 3600}, {id: '1-6h', max_s: 6 * 3600}, {id: '6-24h', max_s: 86400}, {id: '1-3d', max_s: 3 * 86400}, {id: '3-7d', max_s: 7 * 86400},
]
const LABEL = {estimate: true, provider_reported: false, source: 'recorded_samples', note: 'Estimate derived from usage samples recorded by MrManager; not provider-reported.'}

export const TABLE_SQL = `CREATE TABLE IF NOT EXISTS forecast_snapshots(pool TEXT NOT NULL, win TEXT NOT NULL, window_reset INTEGER NOT NULL, at INTEGER NOT NULL,
  used_pct REAL NOT NULL, rate_pct_h REAL NOT NULL, projected_at_reset REAL NOT NULL, basis_samples INTEGER NOT NULL, PRIMARY KEY(pool, win, at))`
export const ensureTable = db => db.exec(TABLE_SQL)

export const bucketOf = lead_s => num(lead_s) && lead_s >= 0 ? (BUCKETS.find(b => lead_s <= b.max_s)?.id ?? null) : null

// Row for one pool+window from a burnForecast() result, or null when there is no usable forecast.
export function snapshotRow({pool, win, burn, now, reset: given} = {}) {
  const f = burn?.forecast
  if (!f || !num(now) || !num(f.projected_at_reset) || !num(f.used) || !num(f.rate_per_hour)) return null
  const reset = num(given) ? given : num(f.hours_to_reset) ? Math.round(now + f.hours_to_reset * 3600) : null
  if (reset === null) return null
  return {pool, win, window_reset: reset, at: now, used_pct: f.used, rate_pct_h: f.rate_per_hour, projected_at_reset: f.projected_at_reset, basis_samples: burn.basis?.samples ?? 0}
}

// At most one snapshot per pool+window per SNAPSHOT_EVERY_S. Prunes at most PRUNE_BATCH expired rows per insert. Returns true when a row was written.
export function recordSnapshot(db, row, {every_s = SNAPSHOT_EVERY_S, retain_s = RETAIN_S} = {}) {
  if (!row || !num(row.at)) return false
  const last = db.prepare('SELECT max(at) m FROM forecast_snapshots WHERE pool=? AND win=?').get(row.pool, row.win).m
  if (last != null && row.at - last < every_s) return false
  db.prepare('INSERT OR IGNORE INTO forecast_snapshots(pool,win,window_reset,at,used_pct,rate_pct_h,projected_at_reset,basis_samples) VALUES(?,?,?,?,?,?,?,?)')
    .run(row.pool, row.win, row.window_reset, row.at, row.used_pct, row.rate_pct_h, row.projected_at_reset, row.basis_samples)
  db.prepare('DELETE FROM forecast_snapshots WHERE rowid IN (SELECT rowid FROM forecast_snapshots WHERE at<? LIMIT ?)').run(row.at - retain_s, PRUNE_BATCH)
  return true
}

// Actual final used_pct of a settled window: last sample of that window instance at or before its reset, and only once a sample of a
// later window instance exists (so the final value is not still moving). Returns null when it cannot be established.
export function settledActual(db, {pool, win, reset, now, tolerance_s = RESET_TOLERANCE_S}) {
  if (!num(reset) || !num(now) || reset > now) return null
  const last = db.prepare('SELECT used FROM telemetry WHERE pool=? AND win=? AND resets BETWEEN ? AND ? AND captured<=? ORDER BY captured DESC LIMIT 1')
    .get(pool, win, reset - tolerance_s, reset + tolerance_s, reset)
  if (!last || !num(last.used)) return null
  const next = db.prepare('SELECT 1 x FROM telemetry WHERE pool=? AND win=? AND captured>? AND resets>? LIMIT 1').get(pool, win, reset, reset + tolerance_s)
  return next ? last.used : null
}

// Pure scoring. snapshots: [{pool,win,window_reset,at,projected_at_reset}]; actuals: {'pool|win|reset': used_pct}.
export function scoreSnapshots(snapshots, actuals) {
  const out = []
  for (const s of snapshots ?? []) {
    const actual = actuals?.[`${s.pool}|${s.win}|${s.window_reset}`]
    if (!num(actual) || !num(s.projected_at_reset)) continue
    const bucket = bucketOf(s.window_reset - s.at)
    if (!bucket) continue
    const error = s.projected_at_reset - actual
    out.push({pool: s.pool, win: s.win, window_reset: s.window_reset, bucket, lead_s: s.window_reset - s.at, projected: s.projected_at_reset, actual, error, abs_error: Math.abs(error)})
  }
  return out
}

const stat = rows => rows.length
  ? {count: rows.length, mae: round(rows.reduce((a, r) => a + r.abs_error, 0) / rows.length, 3), bias: round(rows.reduce((a, r) => a + r.error, 0) / rows.length, 3), state: 'measured'}
  : {count: 0, mae: null, bias: null, state: 'unavailable'}

// {pool: {win: {count, mae, bias, by_bucket: {'0-1h': {...}, ...}}}}. Empty buckets are 'unavailable' (never zero). bias > 0 means projected too high.
export function summarizeAccuracy(scored, {pools = [], windows = ['five_hour', 'seven_day']} = {}) {
  const res = {}
  const names = [...new Set([...pools, ...(scored ?? []).map(r => r.pool)])].sort()
  for (const pool of names) {
    res[pool] = {}
    for (const win of windows) {
      const mine = (scored ?? []).filter(r => r.pool === pool && r.win === win)
      res[pool][win] = {...stat(mine), by_bucket: Object.fromEntries(BUCKETS.map(b => [b.id, stat(mine.filter(r => r.bucket === b.id))]))}
    }
  }
  return res
}

// Read side: scores every stored snapshot of a window that has reset, against the actual final sample.
export function forecastAccuracy(db, {now, pool = null, windows = ['five_hour', 'seven_day'], retain_s = RETAIN_S} = {}) {
  const pools = pool ? [pool] : db.prepare('SELECT DISTINCT pool FROM forecast_snapshots').all().map(r => r.pool)
  const snaps = db.prepare(`SELECT pool,win,window_reset,at,projected_at_reset FROM forecast_snapshots WHERE at>=? AND window_reset<=? ${pool ? 'AND pool=?' : ''}`)
    .all(...[now - retain_s, now, ...(pool ? [pool] : [])])
  const actuals = {}
  for (const k of new Set(snaps.map(s => `${s.pool}|${s.win}|${s.window_reset}`))) {
    const [p, w, r] = k.split('|'), a = settledActual(db, {pool: p, win: w, reset: Number(r), now})
    if (a !== null) actuals[k] = a
  }
  return {...LABEL, retention_days: retain_s / 86400, buckets: BUCKETS.map(b => b.id), unit: 'percent_points', error_definition: 'projected_at_reset minus actual final used_pct',
    pools: summarizeAccuracy(scoreSnapshots(snaps, actuals), {pools, windows})}
}

// Weekly pace view: the average rate needed to end the window at `target`, against the current rate.
export function paceView({used, reset, now, rate_per_hour, target = DEFAULT_WEEKLY_TARGET_PCT} = {}) {
  const base = {...LABEL, kind: 'weekly_pace', target_pct: target}
  if (![used, reset, now, rate_per_hour, target].every(num)) return {...base, state: 'unavailable', reason: 'inputs_invalid'}
  if (reset <= now) return {...base, state: 'unavailable', reason: 'window_elapsed'}
  const hours = (reset - now) / 3600
  const required = Math.max(0, (target - used) / hours), delta = required - rate_per_hour
  const status = used >= target ? 'at_or_over_target' : Math.abs(delta) < 0.01 ? 'on_pace' : delta > 0 ? 'under_pace' : 'over_pace'
  return {...base, state: 'estimated', hours_to_reset: round(hours, 3), required_rate_per_hour: round(required, 3), current_rate_per_hour: round(rate_per_hour, 3),
    delta_per_hour: round(delta, 3), delta_per_day: round(delta * 24, 3), status,
    meaning: status === 'under_pace' ? 'this much more usage per hour would land on target' : status === 'over_pace' ? 'this much less usage per hour would land on target' : status === 'on_pace' ? 'current rate lands on target' : 'target already reached'}
}

// Session (five_hour) view: projected end-of-window utilization and remaining headroom.
export function sessionView({used, projected_at_reset, hours_to_reset} = {}) {
  const base = {...LABEL, kind: 'session_utilization'}
  if (![used, projected_at_reset].every(num)) return {...base, state: 'unavailable', reason: 'inputs_invalid'}
  return {...base, state: 'estimated', projected_end_pct: round(projected_at_reset), projected_end_capped_pct: round(Math.min(100, projected_at_reset)),
    headroom_now_pct: round(Math.max(0, 100 - used)), headroom_at_reset_pct: round(100 - projected_at_reset),
    ...(num(hours_to_reset) ? {hours_to_reset} : {}), exceeds_limit_before_reset: projected_at_reset > 100}
}

// Attach the pace (seven_day) or session (five_hour) view to a burnForecast() result without touching the original.
export function enrichBurn(win, burn, {now, reset, weekly_target_pct} = {}) {
  const f = burn?.forecast
  if (!f) return burn
  if (win === 'seven_day') {
    const target = num(weekly_target_pct) && weekly_target_pct > 0 && weekly_target_pct <= 100 ? weekly_target_pct : DEFAULT_WEEKLY_TARGET_PCT
    return {...burn, forecast: {...f, pace: paceView({used: f.used, reset: num(reset) ? reset : num(f.hours_to_reset) && num(now) ? now + f.hours_to_reset * 3600 : NaN, now, rate_per_hour: f.rate_per_hour, target})}}
  }
  if (win === 'five_hour') return {...burn, forecast: {...f, session: sessionView({used: f.used, projected_at_reset: f.projected_at_reset, hours_to_reset: f.hours_to_reset})}}
  return burn
}

export function accuracyLines(r) {
  const lines = []
  for (const [pool, wins] of Object.entries(r?.pools ?? {})) for (const [win, s] of Object.entries(wins)) {
    lines.push(s.count ? `${pool} ${win}: n=${s.count} MAE ${s.mae} pts, bias ${s.bias} pts [estimate]` : `${pool} ${win}: no settled forecasts yet [estimate]`)
    for (const [b, x] of Object.entries(s.by_bucket)) if (x.count) lines.push(`  lead ${b}: n=${x.count} MAE ${x.mae}, bias ${x.bias}`)
  }
  return lines.length ? lines : ['no stored forecasts yet [estimate]']
}
