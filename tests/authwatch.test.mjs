import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createAuthWatch, createHandlers, OPS_FRAGMENT, normalizeEvent, parseProbe, defaultProbe} from '../lib/authwatch.mjs'
import {sanitize} from '../lib/channel.mjs'

const PW = 'C:\\Users\\someone\\AppData\\Local\\ms-playwright\\chromium-1243\\chrome-win64\\chrome.exe'
const OTHER = 'C:\\Program Files\\Other\\app.exe'
const fail = (t, path = PW, extra = {}) => ({t, id: 4625, status: '0xc000006d', substatus: '0xc000006a', logon_type: 3, path, current: true,
  user: 'alice', workstation: 'DESK-9', ip: '10.1.2.3', sid: 'S-1-5-21-1', ...extra})
const lock = (t, extra = {}) => ({t, id: 4740, current: true, caller: 'DESK-9', ...extra})
const proc = (pid, extra = {}) => ({pid, path: PW, top_level: true, profile: `C:\\Users\\alice\\AppData\\Local\\Temp\\pw-${pid}`, ...extra})

function rig(policy, onTrip) {
  let t = 10000, security = {readable: true, events: []}, processes = []
  const w = createAuthWatch({probe: async () => ({security, processes}), now: () => t, policy, onTrip})
  return {w, at: v => { t = v }, adv: d => { t += d }, set: (s, p) => { if (s) security = s; if (p) processes = p }}
}

test('threshold trip within window, with onTrip notice', async () => {
  const trips = []
  const r = rig({}, x => trips.push(x))
  r.set({readable: true, events: [fail(9900), fail(9950)]})
  assert.equal((await r.w.poll()).state.state, 'closed')
  r.set({readable: true, events: [fail(9900), fail(9950), fail(9990)]})
  const {state} = await r.w.poll()
  assert.equal(state.state, 'open')
  assert.equal(state.evidence.failed_logons, 3)
  assert.equal(state.tripped_at, 10000)
  assert.deepEqual(state.evidence.builds, ['chromium-1243'])
  assert.match(state.reason, /3 failed logons/)
  assert.equal(trips.length, 1)
  assert.equal(sanitize(trips[0].notice).ok, true)
})

test('failures older than the window do not count', async () => {
  const r = rig()
  r.set({readable: true, events: [fail(5000), fail(5001), fail(5002)]})
  assert.equal((await r.w.poll()).state.state, 'closed')
})

test('lockout correlated with running playwright browser trips; uncorrelated does not', async () => {
  const r = rig()
  r.set({readable: true, events: [lock(9950)]}, [])
  assert.equal((await r.w.poll()).state.state, 'closed')   // no browser near it
  r.set({readable: true, events: [lock(9950)]}, [proc(1)])
  const {state} = await r.w.poll()
  assert.equal(state.state, 'open')
  assert.equal(state.evidence.lockouts, 1)
  assert.match(state.reason, /lockout/)
})

test('lockout for another account does not trip', async () => {
  const r = rig()
  r.set({readable: true, events: [lock(9950, {current: false})]}, [proc(1)])
  assert.equal((await r.w.poll()).state.state, 'closed')
})

test('unrelated (non-playwright) failures do not trip', async () => {
  const r = rig()
  r.set({readable: true, events: [fail(9900, OTHER), fail(9910, OTHER), fail(9920, OTHER), fail(9930, OTHER)]})
  const {state} = await r.w.poll()
  assert.equal(state.state, 'closed')
  assert.equal(state.evidence.failed_logons, 0)
})

test('never auto-closes; reset enforces cooldown, then half_open, then explicit second reset after a clean poll', async () => {
  const r = rig({cooldown_s: 100})
  r.set({readable: true, events: [lock(9990)]}, [proc(1)])
  await r.w.poll()
  r.set({readable: true, events: []}, [])
  r.adv(100000)
  assert.equal((await r.w.poll()).state.state, 'open')         // quiet for ages: still open
  assert.equal((await rig().w.reset()).changed, false)           // resetting a closed breaker is a no-op
  const r2 = rig({cooldown_s: 100})
  r2.set({readable: true, events: [lock(9990)]}, [proc(1)])
  await r2.w.poll()
  r2.adv(50)
  await assert.rejects(r2.w.reset(), {code: 'E_COOLDOWN'})
  r2.adv(60)
  assert.equal((await r2.w.reset()).state.state, 'half_open')
  await assert.rejects(r2.w.reset(), {code: 'E_NOT_CLEAN'})
  r2.set({readable: true, events: []}, [])
  assert.equal((await r2.w.poll()).state.state, 'half_open')   // poll alone never closes
  assert.equal((await r2.w.reset()).state.state, 'closed')
})

test('half_open re-opens on a single new failure; old evidence is not recounted after reset', async () => {
  const r = rig({cooldown_s: 10})
  r.set({readable: true, events: [fail(9990), fail(9991), fail(9992)]})
  await r.w.poll()
  r.adv(20)
  await r.w.reset()
  assert.equal((await r.w.poll()).state.state, 'half_open')    // old failures predate reset
  r.set({readable: true, events: [fail(9990), fail(9991), fail(9992), fail(10025)]})
  assert.equal((await r.w.poll()).state.state, 'open')
})

test('fallback: launch rate trips when Security log unreadable', async () => {
  const r = rig({max_launch_per_min: 5})
  r.set({readable: false, events: []}, [1, 2, 3, 4, 5].map(i => proc(i)))
  assert.equal((await r.w.poll()).state.state, 'closed')       // 5 is not > 5
  r.adv(5)
  r.set(null, [1, 2, 3, 4, 5, 6, 7].map(i => proc(i)))
  const {state} = await r.w.poll()
  assert.equal(state.state, 'open')
  assert.equal(state.mode, 'process_fallback')
  assert.equal(state.evidence.launches_last_min, 7)
  assert.equal(state.evidence.distinct_profiles_last_min, 7)
  assert.match(state.reason, /launch rate/)
})

test('child (non top-level) browser processes and reused pids are not counted as launches', async () => {
  const r = rig({max_launch_per_min: 2})
  r.set({readable: false, events: []}, [proc(1), proc(2, {top_level: false}), proc(3, {top_level: false}), proc(4, {top_level: false})])
  r.adv(1); await r.w.poll(); r.adv(1)
  const {state} = await r.w.poll()
  assert.equal(state.state, 'closed')
  assert.equal(state.evidence.launches_last_min, 1)
})

test('sanitization: no ip, workstation, username, sid, paths or profile in state or events', async () => {
  const r = rig({}, null)
  r.set({readable: true, events: [fail(9900), fail(9950), fail(9990), lock(9991)]}, [proc(1)])
  const out = await r.w.poll()
  const text = JSON.stringify(out)
  for (const bad of ['alice', 'DESK-9', '10.1.2.3', 'S-1-5-21', 'someone', 'AppData', 'Temp', 'C:\\']) assert.ok(!text.includes(bad), bad)
  assert.deepEqual(Object.keys(out.events[0]).sort(), ['build', 'current', 'id', 'image', 'logon_type', 'playwright', 'status', 'substatus', 't'])
  assert.equal(out.events[0].image, 'chrome.exe')
  assert.equal(out.events[0].build, 'chromium-1243')
  assert.equal(sanitize(JSON.stringify(out.state)).ok, true)
})

test('normalizeEvent rejects junk and malformed codes', () => {
  assert.equal(normalizeEvent({t: 1, id: 4624}), null)
  assert.equal(normalizeEvent({t: 'x', id: 4625}), null)
  const e = normalizeEvent({t: 1, id: 4625, status: 'password=hunter2', logon_type: 99, path: 'C:\\x\\ms-playwright\\chromium-1\\a b.exe'})
  assert.equal(e.status, null); assert.equal(e.logon_type, null); assert.equal(e.image, null); assert.equal(e.build, 'chromium-1')
})

test('probe failure is reported, not thrown, and never trips', async () => {
  const w = createAuthWatch({probe: async () => { throw Object.assign(new Error('secret C:\\Users\\alice'), {code: 'ETIMEDOUT'}) }, now: () => 1})
  const {state} = await w.poll()
  assert.equal(state.state, 'closed')
  assert.equal(state.probe_error, 'probe failed: ETIMEDOUT')
})

test('onTrip errors are swallowed and surfaced', async () => {
  const r = rig({}, () => { throw new Error('boom') })
  r.set({readable: true, events: [lock(9990)]}, [proc(1)])
  const {state} = await r.w.poll()
  assert.equal(state.state, 'open')
  assert.match(state.hook_error, /onTrip failed/)
})

test('parseProbe handles single-object PowerShell JSON and empty output', () => {
  assert.deepEqual(parseProbe(''), {security: {readable: false, events: []}, processes: []})
  const p = parseProbe('{"security":{"readable":true,"events":{"t":1,"id":4740}},"processes":{"pid":4}}')
  assert.equal(p.security.events.length, 1); assert.equal(p.processes.length, 1)
})

test('defaultProbe is inert off Windows and uses injected runner on Windows', async () => {
  assert.deepEqual(await defaultProbe({}, {platform: 'linux'}), {security: {readable: false, events: []}, processes: []})
  let script = ''
  const r = await defaultProbe({since: 0}, {platform: 'win32', run: async s => { script = s; return '{"security":{"readable":false,"events":[]},"processes":[]}' }})
  assert.equal(r.security.readable, false)
  assert.match(script, /Get-WinEvent/)
  assert.ok(!/Set-|Remove-|Stop-|New-|secedit|auditpol|net accounts/i.test(script))
})

test('OPS_FRAGMENT and handlers', async () => {
  assert.deepEqual(Object.keys(OPS_FRAGMENT), ['auth_watch', 'auth_watch_reset'])
  assert.equal(OPS_FRAGMENT.auth_watch.auth, 'any')
  assert.equal(OPS_FRAGMENT.auth_watch_reset.auth, 'owner')
  assert.ok(!OPS_FRAGMENT.auth_watch.mutation)
  const r = rig({cooldown_s: 0})
  const h = createHandlers({now: () => 1, watch: r.w})
  assert.equal(h.auth_watch({}, {}).state, 'closed')
  r.set({readable: true, events: [lock(9990)]}, [proc(1)])
  assert.equal((await h.auth_watch({}, {poll: true})).state, 'open')
  assert.equal((await h.auth_watch_reset({}, {})).state.state, 'half_open')
})

// ---- restore(saved): validated, fail-safe, never weakening ----
import {STATE_VERSION, validateSaved} from '../lib/authwatch.mjs'

async function inState(target) {
  const r = rig({cooldown_s: 100})
  r.set({readable: true, events: [fail(9900), fail(9950), fail(9990)]})
  if (target === 'closed') { r.set({readable: true, events: []}); await r.w.poll(); return r }
  await r.w.poll()
  if (target === 'half_open') { r.adv(200); await r.w.reset() }
  return r
}

for (const target of ['closed', 'open', 'half_open']) {
  test(`restore round-trip: ${target}`, async () => {
    const a = await inState(target)
    const saved = JSON.parse(JSON.stringify(a.w.serializeState()))
    assert.equal(saved.version, STATE_VERSION)
    const b = rig({cooldown_s: 100}); b.set({readable: true, events: []})
    const res = b.w.restore(saved)
    assert.equal(res.valid, true)
    const sn = b.w.state(), orig = a.w.state()
    assert.equal(sn.state, target)
    assert.equal(sn.reason, orig.reason); assert.equal(sn.tripped_at, orig.tripped_at); assert.equal(sn.half_open_at, orig.half_open_at)
    if (target === 'open') {
      assert.equal(sn.cooldown_remaining_s, orig.cooldown_remaining_s)
      await b.w.poll(); assert.equal(b.w.state().state, 'open', 'a clean poll never closes')
    }
  })
}

test('restore: half_open still needs a clean poll then owner reset; open still needs cooldown', async () => {
  const a = await inState('half_open')
  const b = rig({cooldown_s: 100}); b.set({readable: true, events: []})
  b.w.restore(a.w.serializeState())
  await assert.rejects(b.w.reset(), e => e.code === 'E_NOT_CLEAN')
  await b.w.poll()
  assert.equal((await b.w.reset()).state.state, 'closed')
  const c = await inState('open')
  const d = rig({cooldown_s: 100}); d.set({readable: true, events: []})
  d.w.restore(c.w.serializeState())
  await assert.rejects(d.w.reset(), e => e.code === 'E_COOLDOWN')
})

const badInputs = {
  'null': null, 'string': 'open', 'array': [], 'corrupt state': {version: 1, state: 'banana'}, 'proto key state': {version: 1, state: 'toString'},
  'future version': {version: 2, state: 'closed', reason: null, tripped_at: null, half_open_at: null},
  'string version': {version: '1', state: 'closed'},
  'unknown field': {version: 1, state: 'closed', extra: 1},
  'open without time': {version: 1, state: 'open', reason: 'x'}, 'open NaN time': {version: 1, state: 'open', tripped_at: NaN},
  'open string time': {version: 1, state: 'open', tripped_at: '5'}, 'open negative time': {version: 1, state: 'open', tripped_at: -1},
  'closed with trip data': {version: 1, state: 'closed', tripped_at: 5},
  'half_open without half_open_at': {version: 1, state: 'half_open', tripped_at: 5},
  'half_open before trip': {version: 1, state: 'half_open', tripped_at: 50, half_open_at: 10},
  'reason not string': {version: 1, state: 'open', tripped_at: 5, reason: {a: 1}},
}
for (const [name, input] of Object.entries(badInputs)) {
  test(`restore fails safe to open (restore_invalid): ${name}`, () => {
    assert.ok(validateSaved(input))
    const r = rig({}); r.at(12345)
    const res = r.w.restore(input)
    assert.equal(res.valid, false)
    const sn = r.w.state()
    assert.equal(sn.state, 'open'); assert.equal(sn.reason, 'restore_invalid'); assert.equal(sn.tripped_at, 12345)
    assert.equal(sn.cooldown_remaining_s, 3600)
  })
}

test('restore accepts a legacy (unversioned) valid file', () => {
  const r = rig({})
  r.w.restore({state: 'open', reason: 'old trip', tripped_at: 9000, last_reset: null, restored_from: null, saved_at: 9001})
  assert.equal(r.w.state().state, 'open'); assert.equal(r.w.state().tripped_at, 9000)
})

test('restore never weakens: open stays open with its original cooldown timestamp, and never auto-closes', async () => {
  const a = await inState('open')
  const before = a.w.state()
  for (const weaker of [{version: 1, state: 'closed', reason: null, tripped_at: null, half_open_at: null},
    {version: 1, state: 'half_open', reason: null, tripped_at: 1, half_open_at: 2}]) {
    const res = a.w.restore(weaker)
    assert.equal(res.applied, false)
    assert.equal(a.w.state().state, 'open'); assert.equal(a.w.state().tripped_at, before.tripped_at); assert.equal(a.w.state().reason, before.reason)
  }
  // invalid input on an already-open breaker keeps the earlier trip time (cooldown not restarted later)
  a.adv(500); a.w.restore('garbage')
  assert.equal(a.w.state().tripped_at, before.tripped_at)
  // half_open + invalid saved -> escalates to open
  const h = await inState('half_open'); h.w.restore(null)
  assert.equal(h.w.state().state, 'open'); assert.equal(h.w.state().reason, 'restore_invalid')
  // restoring an open breaker onto a clean closed one tightens it; clean polls never close it
  const c = rig({}); c.set({readable: true, events: []}); c.w.restore({version: 1, state: 'open', reason: 'r', tripped_at: 1})
  for (let i = 0; i < 3; i++) await c.w.poll()
  assert.equal(c.w.state().state, 'open')
})
