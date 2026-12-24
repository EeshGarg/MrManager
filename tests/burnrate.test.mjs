import {test} from 'node:test'
import assert from 'node:assert/strict'
import {burnForecast, burnLine} from '../lib/burnrate.mjs'

const NOW = 1_800_000_000, H = 3600
const L5 = 5 * H
// steady burn of `pph` points/hour, one sample per 5 min over the last `hours`, ending at `used`
const rows = (used, pph, hours, reset) => {
  const r = []
  for (let m = hours * 60; m >= 0; m -= 5) r.push({captured: NOW - m * 60, used: used - pph * m / 60, resets: reset})
  return r
}
const win = (used, reset) => ({used, reset, length_s: L5})

test('steady burn: rate, projection and time-to-limit', () => {
  const reset = NOW + 2 * H
  const r = burnForecast({samples: rows(40, 10, 2, reset), now: NOW, window: win(40, reset)})
  assert.equal(r.estimate, true); assert.equal(r.provider_reported, false)
  assert.equal(r.forecast.rate_basis, 'recent'); assert.equal(r.forecast.rate_per_hour, 10)
  assert.equal(r.forecast.projected_at_reset, 60)
  assert.equal(r.forecast.time_to_limit.seconds, 6 * H); assert.equal(r.forecast.time_to_limit.before_reset, false)
  assert.equal(r.basis.samples, 25); assert.equal(r.basis.span_s, 2 * H)
  assert.match(r.note, /not provider-reported/)
})

test('limit reached before reset', () => {
  const reset = NOW + 3 * H
  const r = burnForecast({samples: rows(70, 30, 1, reset), now: NOW, window: win(70, reset)})
  assert.equal(r.forecast.time_to_limit.seconds, H); assert.equal(r.forecast.time_to_limit.at, NOW + H)
  assert.equal(r.forecast.time_to_limit.before_reset, true); assert.equal(r.forecast.projected_at_reset, 160)
})

test('fewer than 2 samples, or too short a span, gives null with a reason', () => {
  const reset = NOW + H
  const none = burnForecast({samples: [], now: NOW, window: win(10, reset)})
  assert.equal(none.forecast, null); assert.equal(none.reason, 'insufficient_samples'); assert.equal(none.basis.samples, 0)
  const one = burnForecast({samples: [{captured: NOW - 10, used: 10, resets: reset}], now: NOW, window: win(10, reset)})
  assert.equal(one.forecast, null); assert.equal(one.reason, 'insufficient_samples')
  const short = burnForecast({samples: [{captured: NOW - 60, used: 10, resets: reset}, {captured: NOW, used: 11, resets: reset}], now: NOW, window: win(11, reset)})
  assert.equal(short.forecast, null); assert.equal(short.reason, 'span_too_short'); assert.equal(short.basis.span_s, 60)
})

test('samples from another window instance are ignored; stale samples and elapsed windows are refused', () => {
  const reset = NOW + H
  const other = rows(50, 10, 1, reset - 99999)
  assert.equal(burnForecast({samples: other, now: NOW, window: win(50, reset)}).reason, 'insufficient_samples')
  const old = rows(50, 10, 1, reset).map(r => ({...r, captured: r.captured - 7200}))
  assert.equal(burnForecast({samples: old, now: NOW, window: win(50, reset)}).reason, 'stale_samples')
  assert.equal(burnForecast({samples: rows(50, 10, 1, NOW - 1), now: NOW, window: win(50, NOW - 1)}).reason, 'window_elapsed_or_unknown')
  assert.equal(burnForecast({samples: rows(50, 10, 1, reset), now: 'x', window: win(50, reset)}).reason, 'now_invalid')
})

test('falls back to since-window-start when the recent window has too few samples', () => {
  const reset = NOW + 2 * H   // window started 3h ago, used 30 -> 10/h
  const s = [{captured: NOW - 2 * H, used: 20, resets: reset}, {captured: NOW - 90 * 60, used: 25, resets: reset}, {captured: NOW, used: 30, resets: reset}]
  const r = burnForecast({samples: s, now: NOW, window: win(30, reset)})
  assert.equal(r.forecast.rate_basis, 'since_window_start'); assert.equal(r.forecast.rate_per_hour, 10)
  assert.equal(r.forecast.burn_rate.recent, null); assert.equal(r.forecast.burn_rate.since_window_start.assumes, 'zero usage at window start')
  assert.equal(r.forecast.projected_at_reset, 50)
})

test('no consumption: time-to-limit is null with a reason, not infinity or zero', () => {
  const reset = NOW + H
  const r = burnForecast({samples: rows(20, 0, 1, reset), now: NOW, window: win(20, reset)})
  assert.equal(r.forecast.rate_per_hour, 0); assert.equal(r.forecast.time_to_limit, null)
  assert.equal(r.forecast.time_to_limit_reason, 'no_consumption_measured'); assert.equal(r.forecast.projected_at_reset, 20)
})

test('deterministic and does not mutate its input', () => {
  const reset = NOW + 2 * H, s = rows(40, 10, 2, reset), copy = JSON.stringify(s)
  const a = burnForecast({samples: s, now: NOW, window: win(40, reset)}), b = burnForecast({samples: s, now: NOW, window: win(40, reset)})
  assert.deepEqual(a, b); assert.equal(JSON.stringify(s), copy)
})

test('human line is labelled an estimate', () => {
  const reset = NOW + 2 * H
  const line = burnLine('five_hour', burnForecast({samples: rows(40, 10, 2, reset), now: NOW, window: win(40, reset)}))
  assert.match(line, /estimate/); assert.match(line, /not provider-reported/); assert.match(line, /projected ~60% at reset/)
  assert.match(burnLine('seven_day', burnForecast({samples: [], now: NOW, window: win(1, reset)})), /unavailable \(insufficient_samples\) \[estimate\]/)
})
