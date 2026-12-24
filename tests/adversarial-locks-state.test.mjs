// Adversarial round 2: legislative head anchor (tail truncation), SQLite write-lock contention, atomic/corrupt state files.
//   node --disable-warning=ExperimentalWarning --test tests/adversarial-locks-state.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sandbox} from './helpers/sandbox.mjs'
import {loadSecret} from '../lib/compartments.mjs'

const DAY = 86400
const MIDNIGHT = Math.floor(1800000000 / DAY) * DAY + DAY

function grow(sb, core) {
  sb.project(core, 'an1'); sb.project(core, 'an2')
  sb.setClock(MIDNIGHT + 1); core.legislatureTick()
  sb.setClock(MIDNIGHT + 900 + 1); core.legislatureTick()
}
function truncate(core, keep) {
  const triggers = core.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'leg_records_no_%'").all().map(r => r.sql)
  core.db.exec('DROP TRIGGER leg_records_no_update; DROP TRIGGER leg_records_no_delete')
  core.db.exec(`DELETE FROM leg_records WHERE seq > ${keep}`)
  for (const s of triggers) core.db.exec(s)
}

test('head anchor: persisted outside the database and tracks the chain head', async () => {
  const sb = await sandbox({tag: 'mr-adv2a-'}); const core = sb.core()
  try {
    grow(sb, core)
    const v = core.handle(sb.owner, 'legislature_verify', {})
    assert.equal(v.ok, true)
    const a = JSON.parse(readFileSync(join(sb.paths.data, 'legislature-head.json'), 'utf8'))
    assert.deepEqual({records: a.records, head: a.head}, {records: v.records, head: v.head})
  } finally { await sb.cleanup() }
})

test('head anchor: truncation followed by new appends does not heal or move the anchor', async () => {
  const sb = await sandbox({tag: 'mr-adv2b-'}); const core = sb.core()
  try {
    grow(sb, core)
    const before = core.handle(sb.owner, 'legislature_verify', {})
    truncate(core, before.records - 2)
    sb.setClock(MIDNIGHT + 1800 + 1); core.legislatureTick(); sb.setClock(MIDNIGHT + 2700 + 1); core.legislatureTick()
    const after = core.handle(sb.owner, 'legislature_verify', {})
    assert.equal(after.ok, false, 'a forked chain must not verify against the old anchor: ' + JSON.stringify(after))
    const a = JSON.parse(readFileSync(join(sb.paths.data, 'legislature-head.json'), 'utf8'))
    assert.equal(a.head, before.head, 'the anchor was not advanced onto the forked chain')
  } finally { await sb.cleanup() }
})

test('head anchor: a corrupt anchor file fails verification instead of being ignored', async () => {
  const sb = await sandbox({tag: 'mr-adv2c-'}); const core = sb.core()
  try {
    grow(sb, core)
    writeFileSync(join(sb.paths.data, 'legislature-head.json'), '{"records": 4, "he')
    const v = core.handle(sb.owner, 'legislature_verify', {})
    assert.equal(v.ok, false); assert.match(v.problem, /anchor/)
  } finally { await sb.cleanup() }
})

test('head anchor: survives a restart (reloaded from disk) and still catches truncation', async () => {
  const sb = await sandbox({tag: 'mr-adv2d-'}); let core = sb.core()
  try {
    grow(sb, core)
    const before = core.handle(sb.owner, 'legislature_verify', {})
    sb.closeCore(core); core = sb.core()
    truncate(core, before.records - 1)
    assert.equal(core.handle(sb.owner, 'legislature_verify', {}).ok, false)
  } finally { await sb.cleanup() }
})

test('write-lock contention: a lock held past busy_timeout is a retryable E_UNAVAILABLE, never an opaque error; no write is lost', async () => {
  const sb = await sandbox({tag: 'mr-adv2e-'}); const core = sb.core()
  try {
    const p = sb.project(core, 'lk1')
    core.db.exec('PRAGMA busy_timeout=50')
    const other = new DatabaseSync(sb.paths.db)
    other.exec('PRAGMA busy_timeout=50; BEGIN IMMEDIATE')
    assert.equal(p.code('heartbeat', {session: p.reg.session}), 'E_UNAVAILABLE')
    assert.throws(() => core.legislatureTick(), {code: 'E_UNAVAILABLE'})
    other.exec('ROLLBACK'); other.close()
    for (let i = 0; i < 5; i++) assert.equal(p.code('heartbeat', {session: p.reg.session}), null, 'recovers once the lock is released')
    // Interleaved writers on two connections: every committed write is present.
    const w = new DatabaseSync(sb.paths.db); w.exec('PRAGMA busy_timeout=2000')
    core.db.exec('PRAGMA busy_timeout=2000')
    core.db.exec('CREATE TABLE IF NOT EXISTS adv_probe(k TEXT PRIMARY KEY)')
    for (let i = 0; i < 100; i++) { (i % 2 ? w : core.db).prepare('INSERT INTO adv_probe VALUES(?)').run('k' + i) }
    assert.equal(core.db.prepare('SELECT COUNT(*) n FROM adv_probe').get().n, 100)
    w.close()
  } finally { await sb.cleanup() }
})

test('compartment secret: written atomically (no tmp left) and a truncated secret is replaced by a valid one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-adv2f-'))
  try {
    const f = join(dir, 'sub', 'compartment.key')
    const s = loadSecret(f)
    assert.match(s, /^[0-9a-f]{64}$/); assert.equal(existsSync(f + '.tmp'), false)
    assert.equal(loadSecret(f), s, 'stable across loads')
    writeFileSync(f, s.slice(0, 20))   // crash-truncated
    const s2 = loadSecret(f)
    assert.match(s2, /^[0-9a-f]{64}$/); assert.equal(readFileSync(f, 'utf8').trim(), s2); assert.equal(existsSync(f + '.tmp'), false)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})
