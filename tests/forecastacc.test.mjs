// Forecast persistence, accuracy scoring, pace and session views (lib/forecastacc.mjs). Deterministic: injected clock, in-memory db.
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {burnForecast} from '../lib/burnrate.mjs'
import {sandbox, T0} from './helpers/sandbox.mjs'
import {BUCKETS, bucketOf, ensureTable, snapshotRow, recordSnapshot, settledActual, scoreSnapshots, summarizeAccuracy, forecastAccuracy,
  paceView, sessionView, enrichBurn, accuracyLines, SNAPSHOT_EVERY_S, RETAIN_S} from '../lib/forecastacc.mjs'

const NOW = 1_800_000_000, H = 3600
const mkdb = () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE telemetry(pool TEXT, win TEXT, used REAL, captured INTEGER, resets INTEGER, PRIMARY KEY(pool,win,captured))')
  ensureTable(db); ensureTable(db)   // idempotent
  return db
}
const tel = (db, pool, win, used, captured, resets) => db.prepare('INSERT INTO telemetry VALUES(?,?,?,?,?)').run(pool, win, used, captured, resets)
const burn = (used, rate, hoursLeft, samples = 10) => ({forecast: {used, rate_per_hour: rate, hours_to_reset: hoursLeft, projected_at_reset: used + rate * hoursLeft}, basis: {samples}})
const row = (o = {}) => ({pool: 'claude', win: 'seven_day', window_reset: NOW + 100 * H, at: NOW, used_pct: 10, rate_pct_h: 0.5, projected_at_reset: 60, basis_samples: 5, ...o})

test('bucketOf covers the lead-time boundaries and rejects invalid leads', () => {
  assert.deepEqual(BUCKETS.map(b => b.id), ['0-1h', '1-6h', '6-24h', '1-3d', '3-7d'])
  for (const [lead, b] of [[0, '0-1h'], [3600, '0-1h'], [3601, '1-6h'], [6 * H, '1-6h'], [6 * H + 1, '6-24h'], [86400, '6-24h'], [86401, '1-3d'], [3 * 86400, '1-3d'], [3 * 86400 + 1, '3-7d'], [7 * 86400, '3-7d']])
    assert.equal(bucketOf(lead), b, String(lead))
  assert.equal(bucketOf(7 * 86400 + 1), null); assert.equal(bucketOf(-1), null); assert.equal(bucketOf(NaN), null); assert.equal(bucketOf('x'), null)
})

test('snapshotRow takes a usable forecast only and labels nothing as zero', () => {
  const r = snapshotRow({pool: 'claude', win: 'five_hour', burn: burn(20, 5, 2, 7), now: NOW, reset: NOW + 7200})
  assert.deepEqual(r, {pool: 'claude', win: 'five_hour', window_reset: NOW + 7200, at: NOW, used_pct: 20, rate_pct_h: 5, projected_at_reset: 30, basis_samples: 7})
  assert.equal(snapshotRow({pool: 'p', win: 'w', burn: burn(20, 5, 2), now: NOW}).window_reset, NOW + 7200)   // derived from hours_to_reset
  assert.equal(snapshotRow({pool: 'p', win: 'w', burn: {forecast: null, reason: 'insufficient_samples'}, now: NOW}), null)
  assert.equal(snapshotRow({pool: 'p', win: 'w', burn: burn(20, 5, 2), now: 'x'}), null)
})

test('recordSnapshot writes at most one per pool+window per 15 minutes', () => {
  const db = mkdb()
  assert.equal(recordSnapshot(db, row()), true)
  assert.equal(recordSnapshot(db, row({at: NOW + SNAPSHOT_EVERY_S - 1})), false)
  assert.equal(recordSnapshot(db, row({at: NOW + SNAPSHOT_EVERY_S})), true)
  assert.equal(recordSnapshot(db, row({win: 'five_hour', at: NOW + 5})), true)      // other window is independent
  assert.equal(recordSnapshot(db, row({pool: 'codex', at: NOW + 5})), true)         // other pool is independent
  assert.equal(recordSnapshot(db, null), false)
  assert.equal(db.prepare('SELECT count(*) n FROM forecast_snapshots').get().n, 4)
})

test('retention: 30 days, pruned on insert and bounded per insert', () => {
  const db = mkdb()
  for (let i = 0; i < 700; i++) db.prepare('INSERT INTO forecast_snapshots VALUES(?,?,?,?,?,?,?,?)').run('claude', 'seven_day', NOW, NOW - RETAIN_S - 1000 - i, 1, 1, 1, 1)
  db.prepare('INSERT INTO forecast_snapshots VALUES(?,?,?,?,?,?,?,?)').run('claude', 'seven_day', NOW, NOW - RETAIN_S + 10, 1, 1, 1, 1)   // inside retention
  assert.equal(recordSnapshot(db, row()), true)
  assert.equal(db.prepare('SELECT count(*) n FROM forecast_snapshots').get().n, 700 + 2 - 500)        // at most 500 expired rows removed per insert
  assert.equal(recordSnapshot(db, row({at: NOW + SNAPSHOT_EVERY_S})), true)
  assert.equal(db.prepare('SELECT count(*) n FROM forecast_snapshots WHERE at<?').get(NOW + SNAPSHOT_EVERY_S - RETAIN_S).n, 0)   // the remaining 201 expired rows go on the next insert
  assert.equal(db.prepare('SELECT count(*) n FROM forecast_snapshots').get().n, 2)
})

test('settledActual needs the final sample before reset AND a sample of the next window', () => {
  const db = mkdb(), reset = NOW - 2 * H
  tel(db, 'claude', 'five_hour', 40, reset - 3600, reset); tel(db, 'claude', 'five_hour', 55, reset - 60, reset + 1)   // reset jitter within tolerance
  assert.equal(settledActual(db, {pool: 'claude', win: 'five_hour', reset, now: NOW}), null)       // no next-window sample yet
  tel(db, 'claude', 'five_hour', 2, reset + 600, reset + 5 * H)
  assert.equal(settledActual(db, {pool: 'claude', win: 'five_hour', reset, now: NOW}), 55)
  assert.equal(settledActual(db, {pool: 'claude', win: 'five_hour', reset: NOW + H, now: NOW}), null)   // not reset yet
  assert.equal(settledActual(db, {pool: 'claude', win: 'seven_day', reset, now: NOW}), null)            // other window
  assert.equal(settledActual(db, {pool: 'claude', win: 'five_hour', reset: NaN, now: NOW}), null)
})

test('scoreSnapshots: absolute error and bias by lead bucket; snapshots without an actual are skipped', () => {
  const reset = NOW
  const snaps = [
    {pool: 'claude', win: 'five_hour', window_reset: reset, at: reset - 1800, projected_at_reset: 52},      // 0-1h, +2
    {pool: 'claude', win: 'five_hour', window_reset: reset, at: reset - 3 * H, projected_at_reset: 40},     // 1-6h, -10
    {pool: 'claude', win: 'five_hour', window_reset: reset, at: reset - 4 * H, projected_at_reset: 56},     // 1-6h, +6
    {pool: 'claude', win: 'five_hour', window_reset: reset + 5 * H, at: reset, projected_at_reset: 99},     // no actual yet
    {pool: 'claude', win: 'five_hour', window_reset: reset, at: reset - 8 * 86400, projected_at_reset: 99}, // lead out of range
  ]
  const scored = scoreSnapshots(snaps, {[`claude|five_hour|${reset}`]: 50})
  assert.equal(scored.length, 3)
  const s = summarizeAccuracy(scored, {pools: ['claude', 'codex']})
  const fh = s.claude.five_hour
  assert.deepEqual([fh.count, fh.mae, fh.bias], [3, 6, -0.667])
  assert.deepEqual(fh.by_bucket['0-1h'], {count: 1, mae: 2, bias: 2, state: 'measured'})
  assert.deepEqual([fh.by_bucket['1-6h'].count, fh.by_bucket['1-6h'].mae, fh.by_bucket['1-6h'].bias], [2, 8, -2])
  assert.deepEqual(fh.by_bucket['6-24h'], {count: 0, mae: null, bias: null, state: 'unavailable'})   // unknown, never zero
  assert.equal(s.codex.seven_day.state, 'unavailable')
})

test('forecastAccuracy end to end: only reset windows with a next-window sample score; labelled estimate', () => {
  const db = mkdb(), reset = NOW - 4 * H
  tel(db, 'claude', 'five_hour', 30, reset - 60, reset); tel(db, 'claude', 'five_hour', 1, reset + 120, reset + 5 * H)
  recordSnapshot(db, row({win: 'five_hour', window_reset: reset, at: reset - 3 * H, projected_at_reset: 36}))
  recordSnapshot(db, row({win: 'five_hour', window_reset: reset, at: reset - 600, projected_at_reset: 31}))
  recordSnapshot(db, row({win: 'five_hour', window_reset: reset + 5 * H, at: NOW - 100, projected_at_reset: 80}))   // current window, unsettled
  recordSnapshot(db, row({win: 'seven_day', window_reset: NOW - H, at: NOW - 30 * H, projected_at_reset: 70}))      // reset passed but no next-window sample
  const r = forecastAccuracy(db, {now: NOW})
  assert.equal(r.estimate, true); assert.equal(r.provider_reported, false)
  const fh = r.pools.claude.five_hour
  assert.deepEqual([fh.count, fh.mae, fh.bias], [2, 3.5, 3.5])
  assert.equal(fh.by_bucket['0-1h'].mae, 1); assert.equal(fh.by_bucket['1-6h'].mae, 6)
  assert.equal(r.pools.claude.seven_day.count, 0)
  assert.equal(forecastAccuracy(db, {now: NOW, pool: 'codex'}).pools.codex.five_hour.state, 'unavailable')
  assert.match(accuracyLines(r).join('\n'), /claude five_hour: n=2 MAE 3.5 pts, bias 3.5 pts \[estimate\]/)
  assert.deepEqual(accuracyLines({pools: {}}), ['no stored forecasts yet [estimate]'])
})

test('paceView: required average rate vs current rate, labelled estimate', () => {
  const reset = NOW + 48 * H
  const p = paceView({used: 50, reset, now: NOW, rate_per_hour: 0.5, target: 95})
  assert.equal(p.estimate, true); assert.equal(p.provider_reported, false)
  assert.equal(p.required_rate_per_hour, 0.938); assert.equal(p.delta_per_hour, 0.438); assert.equal(p.delta_per_day, 10.5)
  assert.equal(p.status, 'under_pace'); assert.equal(p.target_pct, 95)
  const over = paceView({used: 50, reset, now: NOW, rate_per_hour: 2, target: 95})
  assert.equal(over.status, 'over_pace'); assert.ok(over.delta_per_hour < 0)
  assert.equal(paceView({used: 95, reset, now: NOW, rate_per_hour: 1, target: 95}).required_rate_per_hour, 0)
  assert.equal(paceView({used: 97, reset, now: NOW, rate_per_hour: 1, target: 95}).status, 'at_or_over_target')
  assert.equal(paceView({used: 50, reset: NOW - 1, now: NOW, rate_per_hour: 1}).reason, 'window_elapsed')
  assert.equal(paceView({used: 50, reset, now: NOW, rate_per_hour: null}).state, 'unavailable')
  assert.equal(paceView({used: 50, reset, now: NOW, rate_per_hour: 1}).target_pct, 95)   // default target
})

test('sessionView: projected end utilization and headroom', () => {
  const s = sessionView({used: 40, projected_at_reset: 120, hours_to_reset: 2})
  assert.deepEqual([s.projected_end_pct, s.projected_end_capped_pct, s.headroom_now_pct, s.headroom_at_reset_pct, s.exceeds_limit_before_reset], [120, 100, 60, -20, true])
  assert.equal(s.estimate, true); assert.equal(s.provider_reported, false)
  assert.equal(sessionView({used: 10, projected_at_reset: 30}).headroom_at_reset_pct, 70)
  assert.equal(sessionView({}).state, 'unavailable')
})

test('enrichBurn adds pace to seven_day and session to five_hour, never mutates, passes null forecasts through', () => {
  const reset = NOW + 3 * 86400
  const b = burnForecast({samples: [{used: 40, captured: NOW - 3000, resets: reset}, {used: 41, captured: NOW - 60, resets: reset}], now: NOW, window: {used: 41, reset, length_s: 604800}})
  assert.ok(b.forecast)
  const frozen = JSON.stringify(b)
  const wk = enrichBurn('seven_day', b, {now: NOW, reset, weekly_target_pct: 90})
  assert.equal(wk.forecast.pace.target_pct, 90); assert.equal(wk.forecast.pace.state, 'estimated'); assert.equal(wk.forecast.session, undefined)
  assert.equal(enrichBurn('seven_day', b, {now: NOW, reset, weekly_target_pct: 'bad'}).forecast.pace.target_pct, 95)
  assert.equal(enrichBurn('seven_day', b, {now: NOW, reset, weekly_target_pct: 0}).forecast.pace.target_pct, 95)
  const fh = enrichBurn('five_hour', b, {now: NOW, reset})
  assert.equal(fh.forecast.session.state, 'estimated'); assert.equal(fh.forecast.pace, undefined)
  assert.equal(JSON.stringify(b), frozen)
  const none = burnForecast({samples: [], now: NOW, window: {reset}})
  assert.equal(enrichBurn('seven_day', none, {now: NOW}), none)
})

test('daemon: usage op carries pace/session, snapshots persist once per 15 min, forecast_accuracy op is read-only for owner and projects', async () => {
  const sb = await sandbox({tag: 'mr-fa-', config: {pacing: {weekly_target_pct: 90}}})
  try {
    const reset5 = T0 + 4 * H, reset7 = T0 + 3 * 86400, core = sb.core()
    const clock = t => sb.setClock(t)
    const write = (at, u5, u7) => sb.writeClaudeCache({updated_at: at, windows: {five_hour: {used_percentage: u5, captured_at: at, resets_at: reset5}, seven_day: {used_percentage: u7, captured_at: at, resets_at: reset7}}})
    for (const [dt, u5, u7] of [[0, 10, 30], [600, 14, 31], [1200, 18, 32]]) {
      clock(T0 + dt); write(T0 + dt, u5, u7); core.tick()
    }
    clock(T0 + 1260)
    const u = core.handle(sb.owner, 'usage', {}).pools.claude
    const rows = core.db.prepare("SELECT win,count(*) n FROM forecast_snapshots WHERE pool='claude' GROUP BY win").all()
    assert.ok(u.forecast.seven_day.forecast, JSON.stringify(u.forecast.seven_day)); assert.equal(u.forecast.seven_day.forecast.pace.target_pct, 90)
    assert.ok(u.forecast.five_hour.forecast); assert.ok(u.forecast.five_hour.forecast.session.headroom_now_pct >= 0)
    assert.deepEqual(rows.map(r => r.win).sort(), ['five_hour', 'seven_day'])
    for (const r of rows) assert.ok(r.n >= 1 && r.n <= 2, `${r.win} ${r.n}`)      // 15-minute throttle over a 21-minute span
    const app = sb.project(core, 'fa-app')
    for (const who of [sb.owner, app.key]) {
      const r = core.handle(who, 'forecast_accuracy', {})
      assert.equal(r.estimate, true); assert.equal(r.provider_reported, false)
      assert.deepEqual(r.buckets, ['0-1h', '1-6h', '6-24h', '1-3d', '3-7d'])
    }
    const text = JSON.stringify(core.handle(app.key, 'forecast_accuracy', {pool: 'claude'}))
    assert.ok(!text.includes('fa-app') && !text.includes(sb.root))
    assert.throws(() => core.handle('bogus', 'forecast_accuracy', {}))
  } finally { await sb.cleanup() }
})
