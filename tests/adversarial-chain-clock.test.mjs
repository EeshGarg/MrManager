// Adversarial round 1: legislative hash chain (tail truncation, relinking) and 15-minute clock edges (:00/:15, UTC day rollover).
//   node --disable-warning=ExperimentalWarning --test tests/adversarial-chain-clock.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {sandbox} from './helpers/sandbox.mjs'
import {sessionId, parseSession, rowHash, GENESIS} from '../lib/legislature.mjs'

const DAY = 86400
const MIDNIGHT = Math.floor(1800000000 / DAY) * DAY + DAY   // a UTC midnight

test('session ids at :00/:15/:30/:45 and across UTC midnight are exact and round-trip', () => {
  const kinds = []
  for (const off of [-900, -1, 0, 900, 1800, 2700]) {
    const start = MIDNIGHT + off - (((MIDNIGHT + off) % 900) + 900) % 900
    const id = sessionId(start)
    assert.equal(parseSession(id).start, start, id)
    kinds.push(id.split('/')[1])
  }
  assert.equal(sessionId(MIDNIGHT).split('/')[1], 'major', ':00 is a major session')
  assert.equal(sessionId(MIDNIGHT + 900).split('/')[1], 'mini')
  assert.match(sessionId(MIDNIGHT), /^\d{4}-\d{2}-\d{2}T00:00Z\//)
  assert.match(sessionId(MIDNIGHT - 900), /T23:45Z\//, 'the slot before midnight belongs to the previous UTC day')
  assert.equal(parseSession('2026-12-24T24:00Z/major'), null, 'hour 24 is not a valid slot')
  assert.equal(parseSession('2026-12-24T00:07Z/mini').start % 900 !== 0, true, 'parse keeps the instant; the cadence check is regular()')
  for (const alias of ['2026-02-31T10:00Z/major', '2026-13-01T10:00Z/major', '2026-12-24T99:00Z/major'])
    assert.equal(parseSession(alias), null, alias)
})

test('a proposal cannot be filed under a non-canonical session alias (it would never be seated or lapsed)', async () => {
  const sb = await sandbox({tag: 'mr-adva-'})
  const core = sb.core()
  try {
    const p = sb.project(core, 'alias1')
    const day = Math.floor((sb.T0 + 3 * 3600) / DAY) * DAY + DAY
    sb.setClock(day - 3600)
    const base = {rep_session: p.reg.session, type: 'coordination', scope: {level: 'organization'}, duration_s: 900, implementation: {mechanism: 'advisory_record', owner_action_required: false}, rationale: 'alias probe'}
    const d = new Date(day * 1000).toISOString().slice(0, 10)
    assert.equal(p.code('legislature_propose', {...base, target: d + 'T00:00Z/major'}), null, 'canonical target works')
    const prev = new Date((day - DAY) * 1000).toISOString().slice(0, 10)
    assert.equal(p.code('legislature_propose', {...base, target: prev + 'T24:00Z/major'}), 'E_INVALID', 'T24:00 alias of the same instant')
    assert.equal(core.db.prepare("SELECT count(*) n FROM leg_records WHERE session LIKE '%T24:00Z%'").get().n, 0)
  } finally { await sb.cleanup() }
})

test('legislature ticks across midnight and repeated ticks at one instant are idempotent', async () => {
  const sb = await sandbox({tag: 'mr-advc-'})
  const core = sb.core()
  try {
    sb.project(core, 'clk1'); sb.project(core, 'clk2')
    const count = () => core.db.prepare('SELECT count(*) n FROM leg_records').get().n
    for (const t of [MIDNIGHT - 1, MIDNIGHT, MIDNIGHT, MIDNIGHT + 1, MIDNIGHT + 899, MIDNIGHT + 900, MIDNIGHT + 900]) {
      sb.setClock(t)
      core.legislatureTick()
      const n = count()
      core.legislatureTick(); core.legislatureTick()
      assert.equal(count(), n, 'a repeated tick at the same instant appended records at ' + (t - MIDNIGHT))
    }
    const opens = core.db.prepare("SELECT session FROM leg_records WHERE kind='session_open'").all().map(r => r.session)
    assert.equal(new Set(opens).size, opens.length, 'a session opened twice')
    const d = core.handle(sb.owner, 'legislature_verify', {})
    assert.equal(d.ok, true)
    // a clock that jumps backwards must not corrupt or fork the chain
    sb.setClock(MIDNIGHT - 7200)
    try { core.legislatureTick() } catch (e) { assert.ok(e.code, 'uncoded failure on backwards clock: ' + e.message) }
    assert.equal(core.handle(sb.owner, 'legislature_verify', {}).ok, true)
  } finally { await sb.cleanup() }
})

// Deleting the newest records (after dropping and recreating the immutability triggers) leaves a perfectly linked shorter chain.
// verify() only checks internal consistency, so the loss is invisible: there is no head anchor outside the table the attacker edits.
test('hash chain: truncating the tail is detected', {todo: 'KNOWN GAP: no external head anchor; a shorter valid chain verifies ok (see docs/KNOWN-ISSUES.md)'}, async () => {
  const sb = await sandbox({tag: 'mr-advt-'})
  const core = sb.core()
  try {
    sb.project(core, 'tr1'); sb.project(core, 'tr2')
    sb.setClock(MIDNIGHT + 1); core.legislatureTick()
    sb.setClock(MIDNIGHT + 900 + 1); core.legislatureTick()
    const before = core.handle(sb.owner, 'legislature_verify', {})
    assert.equal(before.ok, true)
    assert.ok(before.records >= 4, 'enough records to truncate: ' + before.records)
    const triggers = core.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'leg_records_no_%'").all().map(r => r.sql)
    core.db.exec('DROP TRIGGER leg_records_no_update; DROP TRIGGER leg_records_no_delete')
    core.db.exec(`DELETE FROM leg_records WHERE seq > ${before.records - 2}`)
    for (const s of triggers) core.db.exec(s)
    const after = core.handle(sb.owner, 'legislature_verify', {})
    assert.notEqual(after.ok && after.records === before.records - 2, true, 'tail truncation of 2 records verified as ok')
  } finally { await sb.cleanup() }
})

test('hash chain: relinking a middle record (prev_hash rewritten) is detected', async () => {
  const sb = await sandbox({tag: 'mr-advl-'})
  const core = sb.core()
  try {
    sb.project(core, 'rl1'); sb.project(core, 'rl2')
    sb.setClock(MIDNIGHT + 1); core.legislatureTick()
    sb.setClock(MIDNIGHT + 900 + 1); core.legislatureTick()
    assert.ok(core.handle(sb.owner, 'legislature_verify', {}).records >= 2)
    core.db.exec('DROP TRIGGER leg_records_no_update')
    const r = core.db.prepare('SELECT * FROM leg_records WHERE seq=2').get()
    core.db.prepare('UPDATE leg_records SET prev_hash=? WHERE seq=2').run(GENESIS)
    const v = core.handle(sb.owner, 'legislature_verify', {})
    assert.equal(v.ok, false); assert.equal(v.first_bad_seq, 2)
    assert.ok(r && rowHash)
  } finally { await sb.cleanup() }
})
