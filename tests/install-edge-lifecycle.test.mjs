// Install lifecycle edge cases: read-only files, `current` as junction vs plain copy (0.12.2 fallback), interrupted upgrade,
// uninstall/re-install data reuse, newer-schema refusal. Sandboxed under a temp MR_ROOT; never touches the live install.
import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, lstatSync, cpSync, chmodSync, readdirSync, unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {withEdge, stubSource, readManifest} from './helpers/install-edge.mjs'
import {install, uninstall, rollback, repair} from '../lib/installer.mjs'
import {open, schemaVersion} from '../lib/store.mjs'
import {readSecret} from '../lib/secrets.mjs'
import {VERSION, SCHEMA_VERSION} from '../lib/paths.mjs'

const opts = {start: false, autostart: false}
const OLD = '0.9.0'
const isLink = f => lstatSync(f).isSymbolicLink()
const tag = d => readFileSync(join(d, "mr.mjs"), "utf8").match(/tag: .([^']+)./)?.[1] ?? null
function seedOld(e) {
  const p = e.paths
  mkdirSync(join(p.versions, OLD), {recursive: true})
  writeFileSync(join(p.versions, OLD, 'mr.mjs'), `console.log(JSON.stringify({running: true, tag: 'old'}))\n`)
  writeFileSync(join(p.app, 'install.json'), JSON.stringify({current: OLD, previous: null, db_schema: SCHEMA_VERSION, history: [{version: OLD, db_schema: SCHEMA_VERSION, at: '2026-01-01T00:00:00Z'}]}))
}
const readonlyTree = dir => { for (const f of readdirSync(dir, {recursive: true, withFileTypes: true})) if (f.isFile()) chmodSync(join(f.parentPath, f.name), 0o444) }
// Replace the junction with a plain copy, as happens in sessions that cannot traverse junctions.
function forceCopiedCurrent(p) {
  const target = join(p.versions, readManifest(p).current)
  if (isLink(p.current)) rmSync(p.current, {recursive: true, force: true}); else rmSync(p.current, {recursive: true, force: true})
  cpSync(target, p.current, {recursive: true})
  assert.equal(isLink(p.current), false)
}

test('re-install replaces a version folder and a copied current that contain read-only files', () => withEdge(['ro dir'], async e => {
  await install(e.paths, {...opts, source: stubSource(join(e.base, 's1'), 'one')})
  forceCopiedCurrent(e.paths)
  readonlyTree(join(e.paths.versions, VERSION)); readonlyTree(e.paths.current)
  await install(e.paths, {...opts, source: stubSource(join(e.base, 's2'), 'two')})
  assert.equal(tag(join(e.paths.versions, VERSION)), 'two')
  assert.equal(tag(e.paths.current), 'two')
}))

test('read-only files in the old version folder do not block upgrade, rollback or uninstall', () => withEdge(['ro old'], async e => {
  seedOld(e)
  readonlyTree(join(e.paths.versions, OLD))
  await install(e.paths, {...opts, source: stubSource(join(e.base, 's'), 'new')})
  assert.equal(readManifest(e.paths).previous, OLD)
  const r = await rollback(e.paths)
  assert.equal(r.rolled_back, true, JSON.stringify(r))
  assert.equal(tag(e.paths.current), 'old')
  readonlyTree(e.paths.current); readonlyTree(join(e.paths.versions, VERSION))
  const u = await uninstall(e.paths)
  assert.equal(u.uninstalled, true)
  assert.equal(existsSync(e.paths.app), false)
}))

for (const mode of ['junction', 'copied folder']) {
  test(`current as ${mode}: upgrade, rollback, repair and uninstall all work`, () => withEdge(['cur'], async e => {
    const p = e.paths
    seedOld(e)
    if (mode === 'copied folder') cpSync(join(p.versions, OLD), p.current, {recursive: true})
    await install(p, {...opts, source: stubSource(join(e.base, 's'), 'new')})
    if (mode === 'copied folder') forceCopiedCurrent(p)
    assert.equal(tag(p.current), 'new')
    // rollback
    assert.equal((await rollback(p)).rolled_back, true)
    assert.equal(readManifest(p).current, OLD); assert.equal(tag(p.current), 'old')
    // damage `current`, then repair restores it to the manifest version
    if (isLink(p.current)) unlinkSync(p.current); else rmSync(p.current, {recursive: true, force: true})
    const rep = await repair(p)
    assert.equal(rep.repaired, true)
    assert.equal(tag(p.current), 'old')
    // upgrade again over the rolled-back state
    await install(p, {...opts, source: stubSource(join(e.base, 's'), 'new2')})
    assert.equal(tag(p.current), 'new2'); assert.equal(readManifest(p).previous, OLD)
    if (mode === 'copied folder') forceCopiedCurrent(p)
    const u = await uninstall(p)
    assert.equal(u.uninstalled, true); assert.equal(existsSync(p.app), false)
    assert.ok(existsSync(p.configFile) && existsSync(p.credentials) && existsSync(p.data))
  }))
}

test('interrupted upgrade (version folder half-copied) is restored by upgrade; repair re-copies from the running source', () => withEdge(['half'], async e => {
  const p = e.paths
  const src = stubSource(join(e.base, 's'), 'good')
  await install(p, {...opts, source: src})
  // Simulate a crash mid-copy: version folder missing its entry file, current copy stale/empty.
  rmSync(join(p.versions, VERSION, 'mr.mjs'))
  rmSync(p.current, {recursive: true, force: true}); mkdirSync(p.current)
  const rep = await repair(p, {source: src})
  assert.ok(existsSync(join(p.current, 'mr.mjs')), 'repair restored current/mr.mjs: ' + JSON.stringify(rep.steps))
  assert.ok(existsSync(join(p.versions, VERSION, 'mr.mjs')), 'repair restored the version folder')
  assert.ok(rep.verify.checks.find(c => c.check === 'current version files').ok)
  // A second crash: re-running install is also a full restore.
  rmSync(join(p.versions, VERSION, 'mr.mjs'))
  await install(p, {...opts, source: src})
  assert.equal(tag(p.current), 'good')
}))

test('interrupted upgrade before the manifest write leaves the previous release usable and re-install completes it', () => withEdge(['half2'], async e => {
  const p = e.paths
  seedOld(e)
  mkdirSync(join(p.versions, VERSION), {recursive: true})   // new folder started but empty; manifest still says OLD
  cpSync(join(p.versions, OLD), p.current, {recursive: true})
  const rep = await repair(p)
  assert.equal(tag(p.current), 'old', 'repair keeps the manifest version')
  const r = await install(p, {...opts, source: stubSource(join(e.base, 's'), 'new')})
  assert.equal(r.previous, OLD); assert.equal(tag(p.current), 'new')
  assert.ok(rep.repaired)
}))

test('re-install after uninstall reuses the data folder, database and credentials', () => withEdge(['reuse'], async e => {
  const p = e.paths
  const src = stubSource(join(e.base, 's'))
  await install(p, {...opts, source: src})
  const db = open(p); db.exec(`INSERT INTO projects(id,root,status,created,updated) VALUES('pk','/r/pk','active',1,1)`); db.close()
  const owner = readSecret(p, 'owner'), enroll = readSecret(p, 'enroll')
  const cfg = readFileSync(p.configFile, 'utf8')
  await uninstall(p)
  await install(p, {...opts, source: src})
  assert.equal(readSecret(p, 'owner'), owner); assert.equal(readSecret(p, 'enroll'), enroll)
  assert.equal(readFileSync(p.configFile, 'utf8'), cfg)
  const d = new DatabaseSync(p.db)
  assert.ok(d.prepare("SELECT 1 FROM projects WHERE id='pk'").get(), 'operator data reused')
  d.close()
  assert.equal(readManifest(p).previous, null, 'fresh manifest after uninstall')
}))

test('uninstall refuses (and deletes nothing) when data overlaps the application folder', () => withEdge(['overlap'], async e => {
  const p = e.paths
  await install(p, {...opts, source: stubSource(join(e.base, 's'))})
  const inside = {...p, data: join(p.app, 'data')}
  mkdirSync(inside.data, {recursive: true}); writeFileSync(join(inside.data, 'keep.txt'), 'x')
  const r = await uninstall(inside)
  assert.equal(r.uninstalled, false)
  assert.ok(existsSync(join(inside.data, 'keep.txt')) && existsSync(p.current))
}))

test('a database newer than this build is refused: no pointer, manifest or data change (downgrade policy)', () => withEdge(['down'], async e => {
  const p = e.paths
  const src = stubSource(join(e.base, 's'), 'good')
  await install(p, {...opts, source: src})
  const db = open(p); db.close()
  const raw = new DatabaseSync(p.db); raw.exec(`PRAGMA user_version=${SCHEMA_VERSION + 1}`); raw.close()
  const manifest = readFileSync(join(p.app, 'install.json'), 'utf8'), dbBytes = readFileSync(p.db)
  await assert.rejects(() => install(p, {...opts, source: stubSource(join(e.base, 's2'), 'bad')}), err => err.code === 'E_CONFLICT' && /newer than this build/.test(err.message))
  assert.equal(readFileSync(join(p.app, 'install.json'), 'utf8'), manifest, 'manifest unchanged')
  assert.deepEqual(readFileSync(p.db), dbBytes, 'database untouched')
  const d = new DatabaseSync(p.db); assert.equal(schemaVersion(d), SCHEMA_VERSION + 1); d.close()
}))

test('rollback with nothing to roll back to is a no-op', () => withEdge(['norb'], async e => {
  await install(e.paths, {...opts, source: stubSource(join(e.base, 's'), 'only')})
  const before = readFileSync(join(e.paths.app, 'install.json'), 'utf8')
  const r = await rollback(e.paths)
  assert.equal(r.rolled_back, false)
  assert.equal(readFileSync(join(e.paths.app, 'install.json'), 'utf8'), before)
  assert.equal(tag(e.paths.current), 'only')
}))
