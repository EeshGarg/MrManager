// P0 incident wiring: schema v4 browser hold, authwatch circuit breaker (persisted), async dispatch, audit, status summary.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs'
import {join} from 'node:path'
import {sandbox} from './helpers/sandbox.mjs'
import {schemaVersion} from '../lib/store.mjs'

const PW = 'C:\\Users\\x\\AppData\\Local\\ms-playwright\\chromium-1243\\chrome-win64\\chrome.exe'
const fails = t => [1, 2, 3].map(i => ({t: t - i, id: 4625, status: '0xc000006d', substatus: '0xc000006a', logon_type: 2, path: PW}))
function probeFor(state) {
  const f = async () => { f.calls++; return {security: {readable: true, events: state.events}, processes: []} }
  f.calls = 0
  return f
}

test('schema v4 applied: browser hold defaults ON and status summarizes hold and breaker', async () => {
  const sb = await sandbox({tag: 'mr-inc-'})
  try {
    const core = sb.core({authProbe: probeFor({events: []})})
    assert.ok(schemaVersion(core.db) >= 4)
    const st = sb.ownerCall(core, 'status')
    assert.equal(st.browser_hold.on, true)
    assert.equal(st.auth_watch.state, 'closed')
    assert.ok(!JSON.stringify(st.auth_watch).includes('repos'), 'machine-level evidence only')
  } finally { await sb.cleanup() }
})

test('trip sets the hold, persists, survives restart; only an owner reset sequence closes it; resets and hold changes are audited', async () => {
  const sb = await sandbox({tag: 'mr-inc-'})
  try {
    const state = {events: []}
    let core = sb.core({authProbe: probeFor(state)})
    await core.handle(sb.owner, 'browser_hold_set', {on: false, reason: 'test release'})
    assert.equal(sb.ownerCall(core, 'status').browser_hold.on, false)
    state.events = fails(sb.T0 + 10)
    const polled = await core.handle(sb.owner, 'auth_watch', {poll: true})   // async handler: dispatcher awaits
    assert.equal(polled.state, 'open')
    const hold = sb.ownerCall(core, 'status').browser_hold
    assert.equal(hold.on, true); assert.equal(hold.by, 'authwatch'); assert.match(hold.reason, /^authwatch: /)
    const file = join(sb.paths.state, 'authwatch.json')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).state, 'open')

    // restart with a clean probe: the breaker must still be open, before and after the first poll
    sb.closeCore(core)
    state.events = []
    core = sb.core({authProbe: probeFor(state)})
    assert.equal(sb.ownerCall(core, 'status').auth_watch.state, 'open', 'overlay while restoring')
    assert.equal(sb.ownerCall(core, 'status').browser_hold.on, true)
    await core.pollAuth()
    assert.equal(core.authState().state, 'open')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).state, 'open')
    await assert.rejects(core.handle(sb.owner, 'auth_watch_reset', {}), e => e.code === 'E_CONFLICT', 'cooldown')
    assert.throws(() => core.handle(sb.enroll, 'auth_watch_reset', {}), e => e.code === 'E_FORBIDDEN')

    sb.setClock(sb.T0 + 10 + 4000)
    const half = await core.handle(sb.owner, 'auth_watch_reset', {})
    assert.equal(half.state.state, 'half_open')
    await core.pollAuth()
    const closed = await core.handle(sb.owner, 'auth_watch_reset', {})
    assert.equal(closed.state.state, 'closed')
    assert.equal(sb.ownerCall(core, 'status').browser_hold.on, true, 'closing the breaker never releases the hold')
    sb.closeCore(core)
    core = sb.core({authProbe: probeFor(state)})
    assert.equal(core.authState().state, 'closed')
    const ops = core.db.prepare("SELECT op,actor,detail FROM audit WHERE op IN ('auth_watch_reset','browser_hold_set','auth_watch.trip') ORDER BY seq").all()
    assert.deepEqual(ops.map(o => o.op), ['browser_hold_set', 'auth_watch.trip', 'auth_watch.trip', 'auth_watch_reset', 'auth_watch_reset'])
  } finally { await sb.cleanup() }
})

test('browser-class lease_request / lease_admit poll first and are denied while the hold is on', async () => {
  const sb = await sandbox({tag: 'mr-inc-'})
  try {
    const probe = probeFor({events: []})
    const core = sb.core({authProbe: probe})
    const p = sb.project(core, 'browsy')
    const before = probe.calls
    const r = await p.call('lease_request', {class: 'browser', priority: 0, purpose: 'e2e'})
    assert.ok(probe.calls > before, 'polled before deciding')
    assert.equal(r.decision, 'denied'); assert.ok(r.reasons.includes('browser_hold'))
    const adm = await p.call('lease_admit', {class: 'browser', priority: 0})
    assert.equal(adm.ok, false); assert.equal(adm.reason, 'browser_hold')
    const plain = p.call('lease_admit', {priority: 0})
    assert.equal(typeof plain.then, 'undefined', 'non-browser calls stay synchronous')
    assert.equal(plain.ok, true)
  } finally { await sb.cleanup() }
})

test('async ops work over HTTP; project keys cannot reset', async () => {
  const sb = await sandbox({tag: 'mr-inc-'})
  try {
    const d = await sb.startDaemon()
    const r = await d.api(sb.owner, 'auth_watch', {poll: true})
    assert.equal(r.ok, true); assert.equal(r.data.state, 'closed')
    const dir = sb.repo('http-p')
    const reg = await d.api(sb.enroll, 'register', {root: dir, worktree: dir, provider: 'claude', session: 's1'})
    assert.equal((await d.api(reg.data.key, 'auth_watch_reset', {})).error.code, 'E_FORBIDDEN')
    assert.equal((await d.api(sb.owner, 'auth_watch_reset', {})).ok, true)   // closed -> unchanged
    assert.equal((await d.api(sb.owner, 'status')).data.browser_hold.on, true)
  } finally { await sb.cleanup() }
})

test('daemon restore: corrupted file, future version and legacy file are restored via restore() (fail-safe), file stays versioned', async () => {
  for (const [content, want, reason] of [['{not json', 'open', 'restore_invalid'], [JSON.stringify({version: 99, state: 'closed'}), 'open', 'restore_invalid'],
    [JSON.stringify({version: 1, state: 'half_open', reason: 'x', tripped_at: 5, half_open_at: 9}), 'half_open', 'x'],
    [JSON.stringify({version: 1, state: 'closed', reason: null, tripped_at: null, half_open_at: null}), 'closed', null]]) {
    const sb = await sandbox({tag: 'mr-inc-'})
    try {
      const file = join(sb.paths.state, 'authwatch.json')
      mkdirSync(sb.paths.state, {recursive: true}); writeFileSync(file, content)
      const core = sb.core({authProbe: probeFor({events: []})})
      assert.equal(core.authState().state, want); assert.equal(core.authState().reason, reason)
      assert.equal(sb.ownerCall(core, 'status').browser_hold.on, true)
      const disk = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(disk.version, 1); assert.equal(disk.state, want)
      await core.pollAuth()
      assert.equal(core.authState().state, want, 'a clean poll never closes a restored breaker')
    } finally { await sb.cleanup() }
  }
})

test('browser-hold exemption: owner-only, one project, revoked by a trip, refused while the breaker is open, revoked on restore', async () => {
  const sb = await sandbox({tag: 'mr-inc-'})
  try {
    const state = {events: []}
    let core = sb.core({authProbe: probeFor(state)})
    const p = sb.project(core, 'browsy'), q = sb.project(core, 'other')
    const breq = {class: 'browser', priority: 2, purpose: 'e2e', browser_reuse: true, max_browsers: 1}
    await assert.rejects(async () => p.call('browser_hold_exempt_set', {project: p.id, on: true, reason: 'self'}), e => e.code === 'E_FORBIDDEN')
    const x = await core.handle(sb.owner, 'browser_hold_exempt_set', {project: p.id, on: true, reason: 'owner: browsy only'})
    assert.equal(x.exempt, true); assert.equal(x.hold.on, true)
    const st = sb.ownerCall(core, 'status').browser_hold
    assert.equal(st.on, true); assert.deepEqual(st.exemptions.map(e => e.project), [p.id])
    const g = await p.call('lease_request', breq); assert.ok(!g.reasons.includes('browser_hold'), JSON.stringify(g.reasons))   // other reasons depend on this machine's real memory
    assert.deepEqual((await q.call('lease_request', breq)).reasons, ['browser_hold'])
    const aud = core.db.prepare("SELECT detail FROM audit WHERE op='browser_hold_exempt_set'").all()
    assert.equal(aud.length, 1); assert.equal(JSON.parse(aud[0].detail).project, p.id)

    state.events = fails(sb.T0 + 10)
    assert.equal((await core.handle(sb.owner, 'auth_watch', {poll: true})).state, 'open')
    assert.deepEqual(sb.ownerCall(core, 'status').browser_hold.exemptions, [], 'a trip revokes every exemption')
    await assert.rejects(async () => core.handle(sb.owner, 'browser_hold_exempt_set', {project: p.id, on: true, reason: 'again'}), e => e.code === 'E_CONFLICT')
    assert.equal((await core.handle(sb.owner, 'browser_hold_exempt_set', {project: p.id, on: false, reason: 'cleanup'})).exempt, false, 'removal is always allowed')

    // an exemption row present when an open breaker is restored at startup is revoked
    sb.closeCore(core)
    const s2 = await sandbox({tag: 'mr-inc-'})
    try {
      let c2 = s2.core({authProbe: probeFor({events: []})})
      await c2.handle(s2.owner, 'browser_hold_exempt_set', {project: p.id, on: true, reason: 'owner'})
      s2.closeCore(c2)
      writeFileSync(join(s2.paths.state, 'authwatch.json'), '{not json')
      c2 = s2.core({authProbe: probeFor({events: []})})
      assert.equal(c2.authState().state, 'open')
      assert.deepEqual(s2.ownerCall(c2, 'status').browser_hold.exemptions, [])
    } finally { await s2.cleanup() }
  } finally { await sb.cleanup() }
})
