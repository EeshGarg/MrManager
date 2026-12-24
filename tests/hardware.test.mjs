import {test} from 'node:test'
import assert from 'node:assert/strict'
import {hardwareSampler, parseBattery} from '../lib/hardware.mjs'

const tick = () => new Promise(r => setImmediate(r))
const cpuTimes = (user, idle) => ({user, nice: 0, sys: 0, idle, irq: 0})
const ok = out => async () => out
const bad = msg => async () => { throw new Error(msg) }

function fakeOs(cores = [cpuTimes(0, 100)]) {
  const os = {cores, cpuCalls: 0, total: 1000, free: 400}
  os.cpus = () => { os.cpuCalls++; return os.cores.map(times => ({times})) }
  os.totalmem = () => os.total
  os.freemem = () => os.free
  return os
}
const opts = (os, run, extra = {}) => ({ttlSeconds: 30, run, platform: 'win32', cpus: os.cpus, totalmem: os.totalmem, freemem: os.freemem, ...extra})

test('cpu_load is null on the first sample, then the busy fraction across all cores', () => {
  const os = fakeOs([cpuTimes(0, 100), cpuTimes(0, 100)])
  const h = hardwareSampler(opts(os, ok('')))
  assert.equal(h.sample(0).cpu_load, null)
  // core 1: +50 busy, +50 idle; core 2: +100 idle. Total delta 200, idle delta 150, so busy = 0.25
  os.cores = [cpuTimes(50, 150), cpuTimes(0, 200)]
  const s = h.sample(30)
  assert.equal(s.cpu_count, 2)
  assert.equal(s.cpu_load, 0.25)
})

test('results are cached within ttl and cpu plus power refresh only after ttl', async () => {
  const os = fakeOs()
  let runs = 0
  const h = hardwareSampler(opts(os, async () => { runs++; return '' }))
  h.sample(0)
  await tick()
  h.sample(10)
  h.sample(29.9)
  assert.equal(os.cpuCalls, 1)
  assert.equal(runs, 1)
  h.sample(30)
  await tick()
  assert.equal(os.cpuCalls, 2)
  assert.equal(runs, 2)
})

test('memory fields come from node:os with free ratio', () => {
  const os = fakeOs()
  const s = hardwareSampler(opts(os, ok(''))).sample(0)
  assert.equal(s.mem_total_bytes, 1000)
  assert.equal(s.mem_free_bytes, 400)
  assert.equal(s.mem_free_ratio, 0.4)
  assert.equal(s.source, 'measured')
})

test('battery output parsing: AC, battery, desktop and array form', async () => {
  const cases = [
    ['{"EstimatedChargeRemaining":100,"BatteryStatus":2}', {on_battery: false, power_source: 'ac', battery_pct: 100}],
    ['{"EstimatedChargeRemaining":55,"BatteryStatus":1}', {on_battery: true, power_source: 'battery', battery_pct: 55}],
    ['', {on_battery: false, power_source: 'ac', battery_pct: null}],
    ['[{"EstimatedChargeRemaining":80,"BatteryStatus":2},{"EstimatedChargeRemaining":10,"BatteryStatus":1}]',
      {on_battery: false, power_source: 'ac', battery_pct: 80}],
  ]
  for (const [out, want] of cases) {
    const h = hardwareSampler(opts(fakeOs(), ok(out)))
    h.sample(0)
    await tick()
    const s = h.sample(1)
    assert.equal(s.on_battery, want.on_battery, out)
    assert.equal(s.power_source, want.power_source, out)
    assert.equal(s.battery_pct, want.battery_pct, out)
    assert.deepEqual(s.errors, [], out)
  }
})

test('parseBattery keeps mains-connected statuses on AC and rejects out-of-range charge', () => {
  assert.equal(parseBattery('{"EstimatedChargeRemaining":100,"BatteryStatus":3}').power_source, 'ac')
  assert.equal(parseBattery('{"EstimatedChargeRemaining":150,"BatteryStatus":2}').battery_pct, null)
  assert.throws(() => parseBattery('{not json'))
})

test('malformed power json records an error and returns nulls', async () => {
  const h = hardwareSampler(opts(fakeOs(), ok('{not json')))
  h.sample(0)
  await tick()
  const s = h.sample(1)
  assert.equal(s.on_battery, null)
  assert.equal(s.battery_pct, null)
  assert.equal(s.power_source, 'unknown')
  assert.equal(s.errors.length, 1)
  assert.match(s.errors[0], /power probe failed/)
})

test('failed probes back off, double the interval, cap at 10 min and never loop', async () => {
  let runs = 0
  const h = hardwareSampler(opts(fakeOs(), async () => { runs++; throw new Error('denied') }))
  const probeAt = async t => { const before = runs; h.sample(t); await tick(); return runs - before }
  assert.equal(await probeAt(0), 1)
  const s = h.sample(0)
  assert.equal(s.power_source, 'unknown')
  assert.equal(s.errors.length, 1)
  assert.equal(await probeAt(59), 0)
  assert.equal(await probeAt(60), 1)   // after 1 failure: 2 x 30 s
  assert.equal(await probeAt(179), 0)
  assert.equal(await probeAt(180), 1)  // after 2 failures: 4 x 30 s
  assert.equal(await probeAt(419), 0)
  assert.equal(await probeAt(420), 1)  // after 3 failures: 8 x 30 s = 240 s
  assert.equal(await probeAt(899), 0)
  assert.equal(await probeAt(900), 1)  // after 4 failures: 16 x 30 s = 480 s
  assert.equal(await probeAt(1499), 0)
  assert.equal(await probeAt(1500), 1) // after 5 failures: 32 x 30 s capped at 600 s
  assert.equal(await probeAt(2099), 0)
  assert.equal(await probeAt(2100), 1)
})

test('recovers after a failure once the probe succeeds', async () => {
  let fail = true
  const h = hardwareSampler(opts(fakeOs(), async () => { if (fail) throw new Error('x'); return '{"EstimatedChargeRemaining":70,"BatteryStatus":1}' }))
  h.sample(0)
  await tick()
  fail = false
  h.sample(60)
  await tick()
  const s = h.sample(61)
  assert.equal(s.power_source, 'battery')
  assert.equal(s.battery_pct, 70)
  assert.deepEqual(s.errors, [])
})

test('never throws: synchronous run failure, cpu read failure, memory read failure', async () => {
  const h = hardwareSampler(opts(fakeOs(), () => { throw new Error('boom') }))
  assert.doesNotThrow(() => h.sample(0))
  await tick()
  assert.equal(h.sample(1).errors.length, 1)

  const os = fakeOs()
  os.cpus = () => { throw new Error('no cpus') }
  const c = hardwareSampler(opts(os, ok('')))
  const cs = c.sample(0)
  assert.equal(cs.cpu_count, 0)
  assert.match(cs.errors[0], /cpu read failed/)

  const os2 = fakeOs()
  os2.totalmem = () => { throw new Error('no mem') }
  const m = hardwareSampler(opts(os2, ok('')))
  const ms = m.sample(0)
  assert.equal(ms.mem_total_bytes, null)
  assert.match(ms.errors[0], /sample failed/)
})

test('platforms without a power probe (not Windows, not Linux) never run it and report unknown power', () => {
  let runs = 0
  const h = hardwareSampler(opts(fakeOs(), () => { runs++; return '' }, {platform: 'darwin'}))
  const s = h.sample(0)
  assert.equal(runs, 0)
  assert.equal(s.on_battery, null)
  assert.equal(s.battery_pct, null)
  assert.equal(s.power_source, 'unknown')
  assert.deepEqual(s.errors, [])
})

test('live smoke: default sampler returns the documented shape and types', () => {
  const s = hardwareSampler().sample(Date.now() / 1000)
  assert.equal(typeof s.at, 'number')
  assert.equal(Number.isInteger(s.cpu_count), true)
  assert.equal(s.cpu_load, null) // first sample has no baseline
  assert.equal(typeof s.mem_total_bytes, 'number')
  assert.equal(typeof s.mem_free_bytes, 'number')
  assert.ok(s.mem_free_ratio >= 0 && s.mem_free_ratio <= 1)
  assert.ok(s.on_battery === null || typeof s.on_battery === 'boolean')
  assert.ok(s.battery_pct === null || (s.battery_pct >= 0 && s.battery_pct <= 100))
  assert.ok(['ac', 'battery', 'unknown'].includes(s.power_source))
  assert.equal(s.source, 'measured')
  assert.ok(Array.isArray(s.errors))
})
