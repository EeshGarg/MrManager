// `mr lease-run` core: acquire, renew while the program runs, always release, report. Fake spawn and timers; nothing real runs.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {leaseRun} from '../lib/leaserun.mjs'
import {leaseRunSplit, localRunSplit} from '../lib/argsplit.mjs'

function rig({decision = 'granted', states = [], failRenew = false, code = 0, spawnThrows = false, answers = []} = {}) {
  const log = [], ticks = []
  let clock = 0, child
  const callOp = async (name, a) => {
    log.push([name, a])
    if (name === 'lease_request' && answers.length) return answers.shift()
    if (name === 'lease_request') return decision === 'denied' ? {ok: false, decision, reasons: ['insufficient_memory']} : {ok: true, decision, lease: {id: 7, state: decision === 'granted' ? 'active' : 'queued'}}
    if (name === 'lease_list') return {leases: [{id: 7, state: states.shift() ?? 'active'}]}
    if (name === 'lease_renew') { if (failRenew) throw Object.assign(Error('x'), {code: 'E_UNAVAILABLE'}); return {ok: true, state: 'yield_requested'} }
    return {ok: true}
  }
  const timers = {every: (ms, fn) => { const h = {ms, fn, on: true}; ticks.push(h); return () => { h.on = false } }, sleep: async ms => { clock += ms }}
  const spawnFn = () => { if (spawnThrows) throw Object.assign(Error('no'), {code: 'ENOENT'}); child = new EventEmitter(); return child }
  return {log, ticks, callOp, timers, spawnFn, mono: () => clock, finish: (c = code) => child.emit('close', c, null), get child() { return child }}
}
const base = r => ({program: 'node', args: ['-e', '1'], session: 'sess-1', priority: 2, purpose: 'unit test run', mem_mib: 2048, callOp: r.callOp, timers: r.timers, spawnFn: r.spawnFn, mono: r.mono, ttl_s: 90})
const names = r => r.log.map(c => c[0])

test('granted: heartbeat, lease, renew on a ttl/3 timer while running, release after, exit code passes through', async () => {
  const r = rig({code: 3}), p = leaseRun(base(r))
  await new Promise(x => setImmediate(x))
  assert.deepEqual(names(r).slice(0, 2), ['heartbeat', 'lease_request'])
  assert.deepEqual(r.log[1][1], {session: 'sess-1', priority: 2, purpose: 'unit test run', cpu_pct: 0, mem_mib: 2048, disk_mib: 0, io: 'low', ttl_s: 90})
  assert.equal(r.ticks[0].ms, 30000)
  await r.ticks[0].fn(); await r.ticks[0].fn()
  r.finish()
  const out = await p
  assert.equal(r.ticks[0].on, false, 'renew timer stopped')
  assert.equal(names(r).filter(n => n === 'lease_renew').length, 2)
  assert.equal(names(r).at(-1), 'lease_release')
  assert.deepEqual([out.ok, out.exit, out.exit_status, out.lease_id, out.released, out.renewals, out.yield_requested], [false, 3, 3, 7, true, 2, true])
})

test('denied: nothing runs, nothing to release; unknown telemetry or low memory is the daemon\'s decision, never overridden', async () => {
  const r = rig({decision: 'denied'}), out = await leaseRun(base(r))
  assert.deepEqual([out.ok, out.refused, out.exit, out.reasons], [false, 'lease_denied', 3, ['insufficient_memory']])
  assert.equal(r.child, undefined); assert.ok(!names(r).includes('lease_release'))
})

test('a passing denial (no measurement yet, below the memory floor) is asked again within --wait; others end at once', async () => {
  const unk = {ok: false, decision: 'denied', reasons: ['telemetry_unknown']}, floor = {ok: false, decision: 'denied', reasons: ['memory_floor']}
  let r = rig({answers: [unk, floor]}), p = leaseRun({...base(r), wait_s: 60, poll_s: 5})
  await new Promise(x => setTimeout(x, 5)); r.finish(0)
  let out = await p
  assert.equal(out.ok, true)
  assert.equal(names(r).filter(n => n === 'lease_request').length, 3, 'asked again after each passing denial, then granted')
  // The daemon keeps saying no: the run gives up when --wait is spent, never runs, and never assumes capacity.
  r = rig({answers: Array(100).fill(unk)})
  out = await leaseRun({...base(r), wait_s: 20, poll_s: 5})
  assert.deepEqual([out.ok, out.refused, out.reasons, out.exit], [false, 'lease_denied', ['telemetry_unknown'], 3])
  assert.equal(names(r).filter(n => n === 'lease_request').length, 5, 'asked at 0, 5, 10, 15 and 20 s, never past --wait')
  assert.equal(r.child, undefined)
  // A mixed or non-passing reason is not retried.
  r = rig({answers: [{ok: false, decision: 'denied', reasons: ['telemetry_unknown', 'exceeds_capacity']}]})
  out = await leaseRun({...base(r), wait_s: 60, poll_s: 5})
  assert.equal(names(r).filter(n => n === 'lease_request').length, 1)
  assert.equal(out.refused, 'lease_denied')
})

test('queued: waits renewing the request, runs when promoted; times out by releasing the queued request', async () => {
  let r = rig({decision: 'queued', states: ['queued', 'active']}), p = leaseRun({...base(r), wait_s: 60, poll_s: 5})
  await new Promise(x => setTimeout(x, 5)); r.finish(0)
  let out = await p
  assert.equal(out.ok, true); assert.equal(out.exit, 0); assert.ok(names(r).includes('lease_release'))
  r = rig({decision: 'queued', states: Array(100).fill('queued')})
  out = await leaseRun({...base(r), wait_s: 20, poll_s: 5})
  assert.deepEqual([out.ok, out.refused, out.released, out.exit], [false, 'lease_queue_timeout', true, 3])
  assert.equal(r.child, undefined)
})

test('renewal failures are counted and logged, the program still runs and the lease is still released; spawn failure releases too', async () => {
  const logs = [], r = rig({failRenew: true}), p = leaseRun({...base(r), log: m => logs.push(m)})
  await new Promise(x => setImmediate(x))
  await r.ticks[0].fn(); r.finish(0)
  const out = await p
  assert.deepEqual([out.ok, out.renew_failures, out.released], [true, 1, true]); assert.equal(logs.length, 1)
  const s = rig({spawnThrows: true}), o2 = await leaseRun(base(s))
  assert.deepEqual([o2.refused, o2.exit, o2.released], ['spawn_failed', 127, true])
})

test('input checks and argument splitting', async () => {
  const r = rig()
  assert.equal((await leaseRun({...base(r), session: 'bad id'})).refused, 'invalid_session')
  assert.equal((await leaseRun({...base(r), program: 'x.cmd', args: ['a&b'], platform: 'win32'})).refused, 'unsafe_cmd_argument')
  assert.equal(r.log.length, 0, 'refused before any daemon call')
  const a = ['lease-run', '--session', 's1', '--mem-mib=100', '--json', '--', 'npm.cmd', 'test', '--', '--x']
  assert.equal(leaseRunSplit(a), 5)
  assert.equal(leaseRunSplit(['lease-run', '--session', 's1', 'npm.cmd', 'test']), 2)   // PowerShell drops the bare --
  assert.equal(leaseRunSplit(['lease-run', '--json']), -1)
  assert.equal(localRunSplit(['local-run', '--kind', 'test', '--', 'npm.cmd']), 3)       // unchanged behaviour
})

test('a lease ttl above the liveness ceiling declares at most 900 s and renews within it', async () => {
  const r = rig()
  const p = leaseRun({...base(r), ttl_s: 3600})
  await new Promise(x => setImmediate(x))
  r.finish()
  await p
  assert.equal(r.log[0][1].ttl_s, 900)
  assert.equal(r.log[1][1].ttl_s, 3600)
  assert.equal(r.ticks[0].ms, 300000)
})
