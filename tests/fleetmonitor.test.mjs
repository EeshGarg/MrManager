import {test} from 'node:test'
import assert from 'node:assert/strict'
import {rendered, redact, parseFleetStatus, scheduleState, clampInterval, collect, workerRow, runProbe} from '../lib/fleetmonitor.mjs'

const STATUS = `precision {
  Hostname: 'DESKTOP-AAAA111',
  User: 'fleetuser',
  AvailableMiB: 39818,
  TotalMiB: 56990,
  LogicalProcessors: 48,
  CpuLoadPercent: null,
  DiskFreeGiB: 0,
  Node: 'C:\\\\Program Files\\\\nodejs\\\\node.exe'
}
bessie {
  Hostname: 'DESKTOP-BBBB222',
  User: 'fleetuser',
  AvailableMiB: 13660,
  TotalMiB: 18378,
  LogicalProcessors: 8,
  CpuLoadPercent: 37,
  DiskFreeGiB: 120.5,
  Node: 'C:\\\\Program Files\\\\nodejs\\\\node.exe'
}
`
// 2026-12-23 15:00 UTC = 10:00 Detroit (in window); 05:00 UTC = 00:00 Detroit (downtime)
const DAY = Date.parse('2026-12-23T15:00:00Z'), NIGHT = Date.parse('2026-12-23T05:00:00Z')
const util = {pools: {claude: {current_pph: 19.9, target_pph: 20.7, correction: 'hold',
  provider_state: {evidence: {windows: [{window: 'five_hour', used: 41.1}, {window: 'seven_day', used: 11.4}]}}}}}
const ops = {utilization: util, browser_hold: {on: true, reason: 'incident hold'}, auth_watch: {state: 'closed'}, lease_list: {leases: [{}, {}], totals: {active: 3}}}
const frame = (now, workers, extra = {}) => ({now, workers, probe: {ok: true, ms: 24000}, ops, errors: [], ...extra})
const parsed = parseFleetStatus(STATUS)
const live = now => frame(now, Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, {snap: v, lastSeen: now - 5000}])))

test('parses multi-worker util.inspect output', () => {
  assert.deepEqual(Object.keys(parsed).sort(), ['bessie', 'precision'])
  assert.equal(parsed.precision.mem_total, 56990)
  assert.equal(parsed.bessie.cpu_load, 37)
})

test('online rendering with bars, leases, hold, auth, usage', () => {
  const t = rendered(live(DAY), {color: false})
  assert.match(t, /precision\s+ONLINE/)
  assert.match(t, /\[#+-*\] 38\.9\/55\.7 GiB free/)
  assert.match(t, /own 2, fleet 3/)
  assert.match(t, /Browser hold: ON - incident hold/)
  assert.match(t, /Auth watch:\s+closed/)
  assert.match(t, /5h 41\.1%\s+7d 11\.4%\s+pace 19\.9\/20\.7 pts\/h/)
  assert.match(t, /last seen 5s ago/)
  assert.doesNotMatch(t, /\x1b\[/)
})

test('unknown telemetry: null CPU and 0 disk with null CPU render as unknown', () => {
  const t = rendered(live(DAY), {color: false})
  const p = t.split('\n').find(l => l.includes('CPU') && l.includes('48 logical'))
  assert.match(p, /CPU\s+unknown/); assert.match(p, /Disk\s+unknown/)
  const b = t.split('\n').find(l => l.includes('8 logical'))
  assert.match(b, /37%/); assert.match(b, /120\.5 GiB/)
})

test('scheduled downtime is offline_expected, not an error; daytime absence is offline', () => {
  assert.equal(scheduleState('precision', NIGHT).scheduled, false)
  assert.equal(scheduleState('precision', DAY).scheduled, true)
  assert.equal(scheduleState('bessie', NIGHT).scheduled, true)
  const night = rendered(frame(NIGHT, {bessie: {snap: parsed.bessie, lastSeen: NIGHT}}), {color: false})
  assert.match(night, /precision\s+OFFLINE \(expected/)
  assert.doesNotMatch(night, /ERROR/)
  const day = frame(DAY, {bessie: {snap: parsed.bessie, lastSeen: DAY}})
  assert.equal(workerRow('precision', day.workers.precision, DAY).state, 'offline')
  assert.match(rendered(day, {color: false}), /precision\s+OFFLINE\s+last seen never/)
  assert.equal(workerRow('bessie', {snap: null, lastSeen: NIGHT - 1000}, NIGHT).state, 'offline')
})

test('errors render red with ANSI and plain fallback has no escapes', () => {
  const f = frame(DAY, {}, {probe: {ok: false, error: 'timed out after 90s'}, errors: ['status: E_UNAVAILABLE daemon down'], ops: {}})
  const c = rendered(f, {color: true}), p = rendered(f, {color: false})
  assert.match(c, /\x1b\[31mERROR fleet probe: timed out after 90s/)
  assert.match(c, /ERROR status: E_UNAVAILABLE/)
  assert.doesNotMatch(p, /\x1b/)
  assert.match(p, /Browser hold: unknown/); assert.match(p, /Usage: unknown/)
})

test('redaction: IPs, hostnames, users, tokens, paths never appear', () => {
  const secret = 'a'.repeat(20) + 'B1'.repeat(10)
  const f = live(DAY)
  f.errors = [`ssh fleetuser@10.9.8.7 failed for DESKTOP-AAAA111 token=${secret} at C:\\Users\\Example User\\AppData\\x.mjs Bearer ${secret}`, 'fe80:0:0:0:1:2:3:4 /Users/bob/x']
  f.ops = {...ops, browser_hold: {on: true, reason: 'see C:\\Users\\Example User\\secret.txt 192.168.1.5'}}
  const t = rendered(f, {color: true})
  for (const bad of ['10.9.8.7', 'DESKTOP-', 'fleetuser', secret, 'Example User', 'AppData', '192.168', 'fe80', '/Users/bob']) assert.ok(!t.includes(bad), 'leaked ' + bad)
  assert.ok(!/Program Files/.test(redact('Node: C:\\Program Files\\nodejs\\node.exe')))
})

test('interval is never below 30s', () => {
  assert.equal(clampInterval(5), 30); assert.equal(clampInterval('60'), 60); assert.equal(clampInterval(undefined), 60); assert.equal(clampInterval('x'), 60)
})

test('collect tolerates daemon failures and keeps last-seen across a failed probe', async () => {
  const callOp = async op => { if (op === 'utilization') return util; throw Object.assign(new Error('nope'), {code: 'E_AUTH'}) }
  const f1 = await collect({callOp, fleet: 'x', probe: async () => ({ok: true, ms: 1, workers: parsed}), now: () => 1000})
  assert.equal(f1.workers.bessie.lastSeen, 1000)
  assert.ok(f1.errors.some(e => e.startsWith('status:')))
  assert.ok(!f1.errors.some(e => e.startsWith('lease_list')))   // project-scoped ops may legitimately be refused
  const f2 = await collect({callOp, fleet: 'x', prev: f1, probe: async () => ({ok: false, ms: 1, error: 'timed out'}), now: () => 9000})
  assert.equal(f2.workers.bessie.snap, null); assert.equal(f2.workers.bessie.lastSeen, 1000)
  assert.match(rendered(f2, {color: false}), /last seen \d+s ago/)
})

const fakeExec = (outs, calls) => (cmd, args, opts, cb) => { calls.push(args[2]); const o = outs[args[2]]; setImmediate(() => o instanceof Error ? cb(o) : cb(null, o)) }
const BESSIE = STATUS.slice(STATUS.indexOf('bessie {'))

test('runProbe: one status call per named worker, merged; a partial failure keeps the others and is reported', async () => {
  const calls = []
  const r = await runProbe('fleet.mjs', {names: ['bessie', 'precision'], exec: fakeExec({bessie: BESSIE, precision: new Error('ssh failed (255)')}, calls)})
  assert.deepEqual(calls.sort(), ['bessie', 'precision'])
  assert.equal(r.ok, true)
  assert.equal(r.workers.bessie.cpu_load, 37)
  assert.equal(r.workers.precision, undefined)
  assert.match(r.error, /^precision: /)
  assert.match(rendered({...frame(DAY, {}), probe: r}, {color: false}), /ERROR fleet probe: precision: /)
  const all = await runProbe('fleet.mjs', {names: ['bessie'], exec: fakeExec({bessie: new Error('x')}, [])})
  assert.equal(all.ok, false)
})

test('collect: a worker in scheduled downtime is never probed (never woken)', async () => {
  const seen = []
  const probe = (f, {names}) => { seen.push(names); return Promise.resolve({ok: true, ms: 1, workers: {}}) }
  const callOp = async () => ({})
  await collect({callOp, fleet: 'fleet.mjs', probe, now: () => NIGHT})
  await collect({callOp, fleet: 'fleet.mjs', probe, now: () => DAY})
  assert.deepEqual(seen, [['bessie'], ['bessie', 'precision']])
})
