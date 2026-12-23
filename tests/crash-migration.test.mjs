// Crash / failure during schema migration. The failure is injected by replacing an entry of the exported MIGRATIONS array in this
// process (restored in finally). Everything runs under a temp MR_ROOT; never touches the live install.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {sandbox} from './helpers/sandbox.mjs'
import {install} from '../lib/installer.mjs'
import {MIGRATIONS, open, schemaVersion} from '../lib/store.mjs'
import {SCHEMA_VERSION, VERSION} from '../lib/paths.mjs'

const OLD = '0.12.0'
const table = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)
const rows = db => db.prepare('SELECT id,tokens FROM events ORDER BY id').all().map(r => ({...r}))
const backups = (p, tag) => existsSync(p.backups) ? readdirSync(p.backups).filter(f => f.includes(tag)).sort() : []

// A database at schema `v` holding data: applies the real migrations 1..v.
function seed(paths, v) {
  mkdirSync(paths.data, {recursive: true})
  const db = new DatabaseSync(paths.db)
  db.exec('PRAGMA journal_mode=WAL')
  for (let i = 1; i <= v; i++) db.exec(MIGRATIONS[i])
  db.exec(`PRAGMA user_version=${v}`)
  db.exec(`INSERT INTO projects(id,root,status,weight,floor,created,updated) VALUES('p1','/r/p1','active',10,0,1,1);
    INSERT INTO events(project,id,t,pool,kind,tokens,tasks) VALUES('p1','e1',10,'claude','usage',100,1),('p1','e2',11,'claude','usage',50,0);`)
  db.close()
}
// Runs fn with MIGRATIONS[i] replaced; always restores.
async function injecting(i, sql, fn) {
  const saved = MIGRATIONS[i]
  MIGRATIONS[i] = sql
  try { return await fn() } finally { MIGRATIONS[i] = saved }
}
const wrap = (name, fn, o = {}) => test(name, o, async () => {
  const sb = await sandbox({tag: 'mr-crashmig-'})
  const saved = {}
  for (const k of ['MR_ROOT', 'MR_SECRET_BACKEND', 'MR_HOME_OVERRIDE', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME']) { saved[k] = process.env[k]; process.env[k] = sb.env[k] }
  try { await fn(sb) } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v
    await sb.cleanup()
  }
})

wrap('failure in the newest migration step: rolled back, data intact, pre-migration backup taken, retry succeeds', async sb => {
  const p = sb.paths
  seed(p, SCHEMA_VERSION - 1)
  const failing = 'CREATE TABLE council_metadata_policy(x INTEGER); THIS IS NOT SQL;'
  await injecting(SCHEMA_VERSION, failing, () => assert.throws(() => open(p), /syntax error/i))
  let db = new DatabaseSync(p.db)
  assert.equal(schemaVersion(db), SCHEMA_VERSION - 1, 'version not advanced')
  assert.equal(table(db, 'council_metadata_policy'), false, 'the partial CREATE TABLE was rolled back with the failed step')
  assert.deepEqual(rows(db), [{id: 'e1', tokens: 100}, {id: 'e2', tokens: 50}])
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  db.close()
  const b = backups(p, `-pre-v${SCHEMA_VERSION}`)
  assert.equal(b.length, 1, 'backup taken before the first attempt')
  const bdb = new DatabaseSync(join(p.backups, b[0]))
  assert.equal(schemaVersion(bdb), SCHEMA_VERSION - 1); assert.equal(rows(bdb).length, 2); bdb.close()
  // Retry with the real migration completes.
  db = open(p); assert.equal(schemaVersion(db), SCHEMA_VERSION); assert.equal(table(db, 'council_metadata_policy'), true); assert.equal(rows(db).length, 2); db.close()
})

wrap('failure between steps: committed steps stay, failed step is atomic, the next open resumes from the last good version', async sb => {
  const p = sb.paths
  seed(p, 1)
  const mid = 4
  await injecting(mid, 'CREATE TABLE half_done(x); INSERT INTO no_such_table VALUES(1);', () => assert.throws(() => open(p), /no_such_table|no such table/i))
  let db = new DatabaseSync(p.db)
  assert.equal(schemaVersion(db), mid - 1, 'steps 2..3 committed individually; step 4 not applied')
  assert.equal(table(db, 'half_done'), false)
  assert.equal(table(db, 'lease_observations') || table(db, 'compute_leases'), true, 'earlier steps are real')
  assert.deepEqual(rows(db), [{id: 'e1', tokens: 100}, {id: 'e2', tokens: 50}])
  db.close()
  assert.ok(backups(p, `-pre-v${SCHEMA_VERSION}`).length >= 1)
  db = open(p)
  assert.equal(schemaVersion(db), SCHEMA_VERSION); assert.equal(rows(db).length, 2); assert.equal(table(db, 'half_done'), false)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); db.close()
})

wrap('daemon core refuses to start on a failed migration and the database is unchanged', async sb => {
  seed(sb.paths, SCHEMA_VERSION - 1)
  await injecting(SCHEMA_VERSION, 'SELEKT 1;', () => assert.throws(() => sb.core()))
  const db = new DatabaseSync(sb.paths.db); assert.equal(schemaVersion(db), SCHEMA_VERSION - 1); assert.equal(rows(db).length, 2); db.close()
})

wrap('install() with a failing migration throws before switching versions: manifest, current version and data untouched', async sb => {
  const p = sb.paths
  mkdirSync(join(p.versions, OLD), {recursive: true})
  writeFileSync(join(p.versions, OLD, 'mr.mjs'), 'console.log(1)\n')
  const manifest = {current: OLD, previous: null, db_schema: SCHEMA_VERSION - 1, history: [{version: OLD, db_schema: SCHEMA_VERSION - 1, at: '2026-01-01T00:00:00Z'}]}
  writeFileSync(join(p.app, 'install.json'), JSON.stringify(manifest))
  seed(p, SCHEMA_VERSION - 1)
  await injecting(SCHEMA_VERSION, 'NOT SQL', () => assert.rejects(install(p, {start: false, autostart: false})))
  assert.deepEqual(JSON.parse(readFileSync(join(p.app, 'install.json'), 'utf8')), manifest, 'manifest not advanced')
  const db = new DatabaseSync(p.db); assert.equal(schemaVersion(db), SCHEMA_VERSION - 1); assert.equal(rows(db).length, 2); db.close()
  assert.equal(backups(p, `-pre-v${SCHEMA_VERSION}`).length, 1, 'recoverable pre-migration backup exists')
  // A second attempt with the real migrations upgrades normally.
  const r = await install(p, {start: false, autostart: false})
  assert.equal(r.installed, VERSION)
  const db2 = new DatabaseSync(p.db); assert.equal(schemaVersion(db2), SCHEMA_VERSION); assert.equal(rows(db2).length, 2); db2.close()
}, {timeout: 60000})

wrap('inconsistent version markers fail closed without modifying the file', async sb => {
  const p = sb.paths
  // (a) tables present but user_version 0 (version marker lost / partially applied outside our transaction)
  seed(p, 3)
  let db = new DatabaseSync(p.db); db.exec('PRAGMA user_version=0'); db.close()
  assert.throws(() => open(p), e => e.code === 'E_CONFLICT' && /no Mr. Manager schema version/.test(e.message))
  db = new DatabaseSync(p.db); assert.equal(schemaVersion(db), 0); assert.equal(rows(db).length, 2); db.close()
  assert.equal(backups(p, '-pre-v').length, 0, 'refusal happens before any rewrite')
  // (b) version marker from the future
  db = new DatabaseSync(p.db); db.exec(`PRAGMA user_version=${SCHEMA_VERSION + 3}`); db.close()
  assert.throws(() => open(p), e => e.code === 'E_CONFLICT' && /newer than this build/.test(e.message))
  db = new DatabaseSync(p.db); assert.equal(schemaVersion(db), SCHEMA_VERSION + 3); assert.equal(rows(db).length, 2); db.close()
  // (c) truncated to zero bytes (disk-full / crash artefact): never silently re-initialised
  writeFileSync(p.db, '')
  for (const x of ['-wal', '-shm']) if (existsSync(p.db + x)) writeFileSync(p.db + x, '')
  assert.throws(() => open(p), e => e.code === 'E_CONFLICT' && /empty/.test(e.message))
  assert.equal(readFileSync(p.db).length, 0)
})

wrap('a database file that is garbage is refused, not overwritten', async sb => {
  const p = sb.paths
  seed(p, SCHEMA_VERSION)
  const good = readFileSync(p.db)
  const junk = Buffer.concat([Buffer.from('this is not a sqlite database '), Buffer.alloc(8192, 7)])
  writeFileSync(p.db, junk)
  for (const x of ['-wal', '-shm']) if (existsSync(p.db + x)) writeFileSync(p.db + x, '')
  assert.throws(() => open(p))
  assert.deepEqual(readFileSync(p.db), junk, 'file left exactly as found for manual recovery')
  assert.ok(good.length > 0)
})
