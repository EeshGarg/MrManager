// Upgrade / rollback / uninstall / verify lifecycle. Everything runs under a temp MR_ROOT sandbox; never touches the live install.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync, readdirSync, existsSync, cpSync, readFileSync, mkdtempSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import {sandbox} from './helpers/sandbox.mjs'
import {install, uninstall, rollback, verify} from '../lib/installer.mjs'
import {MIGRATIONS, open, schemaVersion} from '../lib/store.mjs'
import {SCHEMA_VERSION, VERSION} from '../lib/paths.mjs'

const OLD = '0.9.0'
const readManifest = p => JSON.parse(readFileSync(join(p.app, 'install.json'), 'utf8'))
const counts = db => Object.fromEntries(['projects', 'sessions', 'events', 'councils'].map(t => [t, db.prepare(`SELECT count(*) n FROM ${t}`).get().n]))
const preBackups = p => existsSync(p.backups) ? readdirSync(p.backups).filter(f => f.endsWith(`-pre-v${SCHEMA_VERSION}.sqlite`)) : []

// Lays down a believable "previous release" install: version folder, manifest, schema-1 database with data.
function seedOldInstall(sb) {
  const p = sb.paths
  mkdirSync(join(p.versions, OLD), {recursive: true})
  writeFileSync(join(p.versions, OLD, 'mr.mjs'), `console.log(JSON.stringify({running: true}))\n`)   // stub entry used by rollback's startCurrent
  writeFileSync(join(p.app, 'install.json'), JSON.stringify({current: OLD, previous: null, db_schema: 1, history: [{version: OLD, db_schema: 1, at: '2026-01-01T00:00:00Z'}]}))
  mkdirSync(p.data, {recursive: true})
  const db = new DatabaseSync(p.db)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec(MIGRATIONS[1]); db.exec('PRAGMA user_version=1')
  db.exec(`INSERT INTO projects(id,root,status,weight,floor,created,updated) VALUES('p1','/r/p1','active',10,0,1,1),('p2','/r/p2','active',20,5,1,1);
    INSERT INTO memberships VALUES('p1','claude',1),('p2','claude',1);
    INSERT INTO sessions(project,id,pool,worktree,client,started,seen) VALUES('p1','s1','claude','/r/p1','claude-code',1,2),('p2','keeper-1','claude','/r/p2','keeper',1,2);
    INSERT INTO events(project,id,t,pool,kind,tokens,tasks) VALUES('p1','e1',10,'claude','usage',100,1),('p1','e2',11,'claude','usage',50,0),('p2','e3',12,'claude','usage',7,2);
    INSERT INTO councils VALUES('claude',0,'{"epoch":0}'),('claude',1,'{"epoch":1}');`)
  db.close()
}

async function withSandbox(fn) {
  const sb = await sandbox({tag: 'mr-upg-'})
  const saved = {}
  for (const k of ['MR_ROOT', 'MR_SECRET_BACKEND', 'MR_HOME_OVERRIDE', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME']) { saved[k] = process.env[k]; process.env[k] = sb.env[k] }
  try { await fn(sb) } finally {
    try { const {stopDaemon} = await import('../lib/client.mjs'); await stopDaemon(sb.paths) } catch {}
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v
    await sb.cleanup()
  }
}
const opts = {start: false, autostart: false}

test('upgrade schema 1 -> 2 preserves all rows and takes a pre-migration backup', () => withSandbox(async sb => {
  seedOldInstall(sb)
  const r = await install(sb.paths, opts)
  assert.equal(r.installed, VERSION)
  assert.equal(r.previous, OLD)
  const db = new DatabaseSync(sb.paths.db)
  assert.equal(schemaVersion(db), SCHEMA_VERSION)
  assert.deepEqual(counts(db), {projects: 2, sessions: 2, events: 3, councils: 2})
  assert.equal(db.prepare("SELECT sum(tokens) n FROM events").get().n, 157)
  assert.equal(db.prepare("SELECT kind FROM sessions WHERE id='keeper-1'").get().kind, 'keeper', 'v2 data migration applied')
  assert.equal(db.prepare("SELECT kind FROM sessions WHERE id='s1'").get().kind, null)
  db.close()
  const b = preBackups(sb.paths)
  assert.equal(b.length, 1, 'pre-migration backup exists')
  const bdb = new DatabaseSync(join(sb.paths.backups, b[0]))
  assert.equal(schemaVersion(bdb), 1, 'backup holds the pre-migration schema')
  assert.deepEqual(counts(bdb), {projects: 2, sessions: 2, events: 3, councils: 2})
  bdb.close()
  const m = readManifest(sb.paths)
  assert.equal(m.current, VERSION); assert.equal(m.previous, OLD); assert.equal(m.db_schema, SCHEMA_VERSION)
}))

test('a binary expecting an older schema fails closed on a newer database and does not modify it', () => withSandbox(async sb => {
  seedOldInstall(sb)
  await install(sb.paths, opts)
  const before = readFileSync(sb.paths.db)
  // Simulated old binary: a copy of lib/ whose SCHEMA_VERSION is 1.
  const tmp = mkdtempSync(join(tmpdir(), 'mr-oldbin-'))
  try {
    cpSync(join(import.meta.dirname, '..', 'lib'), join(tmp, 'lib'), {recursive: true})
    const pf = join(tmp, 'lib', 'paths.mjs')
    writeFileSync(pf, readFileSync(pf, 'utf8').replace('SCHEMA_VERSION = '+SCHEMA_VERSION, 'SCHEMA_VERSION = 1'))
    const old = await import(pathToFileURL(join(tmp, 'lib', 'store.mjs')).href)
    assert.throws(() => old.open(sb.paths), e => e.code === 'E_CONFLICT' && /newer than this build/.test(e.message))
    const db = new DatabaseSync(sb.paths.db)
    assert.equal(schemaVersion(db), SCHEMA_VERSION, 'schema untouched'); assert.deepEqual(counts(db), {projects: 2, sessions: 2, events: 3, councils: 2}); db.close()
  } finally { rmSync(tmp, {recursive: true, force: true}) }
  assert.ok(before.length > 0)
}))

test('rollback after schema upgrade restores the pre-migration backup and keeps post-upgrade data in a pre-rollback backup', () => withSandbox(async sb => {
  seedOldInstall(sb)
  await install(sb.paths, opts)
  // Data written by the new version after the upgrade.
  const db = open(sb.paths)
  db.exec(`INSERT INTO projects(id,root,status,created,updated) VALUES('p3','/r/p3','active',2,2)`)
  db.close()
  const r = await rollback(sb.paths)
  assert.equal(r.rolled_back, true); assert.equal(r.current, OLD)
  assert.match(r.restored_backup, new RegExp(`-pre-v${SCHEMA_VERSION}\\.sqlite$`))
  const after = new DatabaseSync(sb.paths.db)
  assert.equal(schemaVersion(after), 1, 'database is back at the old schema, matching the old binary')
  assert.deepEqual(counts(after), {projects: 2, sessions: 2, events: 3, councils: 2})
  after.close()
  // Nothing silently dropped: the post-upgrade row survives in a pre-rollback backup.
  const pr = readdirSync(sb.paths.backups).filter(f => f.endsWith('-pre-rollback.sqlite'))
  assert.equal(pr.length, 1)
  const bdb = new DatabaseSync(join(sb.paths.backups, pr[0]))
  assert.equal(schemaVersion(bdb), SCHEMA_VERSION)
  assert.ok(bdb.prepare("SELECT 1 FROM projects WHERE id='p3'").get(), 'post-upgrade project preserved')
  bdb.close()
  const m = readManifest(sb.paths)
  assert.equal(m.current, OLD); assert.equal(m.previous, VERSION); assert.equal(m.db_schema, 1)
}))

test('rollback with no pre-migration backup refuses instead of leaving old binary on a newer schema', () => withSandbox(async sb => {
  seedOldInstall(sb)
  await install(sb.paths, opts)
  for (const f of readdirSync(sb.paths.backups)) rmSync(join(sb.paths.backups, f))
  const r = await rollback(sb.paths)
  assert.equal(r.rolled_back, false)
  assert.match(r.note, /backup/)
  assert.equal(readManifest(sb.paths).current, VERSION, 'manifest unchanged')
  const db = new DatabaseSync(sb.paths.db); assert.equal(schemaVersion(db), SCHEMA_VERSION); db.close()
}))

test('repeated upgrade is idempotent', () => withSandbox(async sb => {
  seedOldInstall(sb)
  await install(sb.paths, opts)
  const snap = () => { const d = new DatabaseSync(sb.paths.db); const o = {v: schemaVersion(d), c: counts(d), ev: d.prepare('SELECT * FROM events ORDER BY id').all().map(r => ({...r}))}; d.close(); return o }
  const first = snap(), b1 = preBackups(sb.paths)
  const r = await install(sb.paths, opts)
  await install(sb.paths, opts)
  assert.deepEqual(snap(), first)
  assert.deepEqual(preBackups(sb.paths), b1, 'no extra migration backups when nothing migrated')
  const m = readManifest(sb.paths)
  assert.equal(m.current, VERSION)
  assert.equal(m.previous, OLD, 'previous stays the real prior version, not the current one')
  assert.equal(r.previous, OLD)
  assert.equal(m.db_schema, SCHEMA_VERSION)
}))

test('uninstall preserves data directory and configuration', () => withSandbox(async sb => {
  seedOldInstall(sb)
  await install(sb.paths, opts)
  const r = await uninstall(sb.paths)
  assert.equal(r.uninstalled, true)
  assert.equal(existsSync(sb.paths.app), false)
  assert.ok(existsSync(sb.paths.db), 'database kept')
  assert.ok(existsSync(sb.paths.backups) && preBackups(sb.paths).length === 1, 'backups kept')
  assert.ok(existsSync(sb.paths.configFile) && existsSync(sb.paths.credentials), 'config and credentials kept')
  const db = new DatabaseSync(sb.paths.db)
  assert.deepEqual(counts(db), {projects: 2, sessions: 2, events: 3, councils: 2}); db.close()
}))

test('verify reports ok after upgrade (daemon started from installed copy)', {timeout: 600000}, () => withSandbox(async sb => {
  seedOldInstall(sb)
  const r = await install(sb.paths, {start: true, autostart: false})
  assert.ok(r.steps.some(s => s === 'daemon running'), r.steps.join('; '))
  const v = await verify(sb.paths)
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter(c => !c.ok)))
  assert.equal(v.checks.find(c => c.check === 'daemon version matches install').ok, true)
}))
