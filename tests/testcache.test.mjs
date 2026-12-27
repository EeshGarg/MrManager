// tools/testcache.mjs (rapidfire.testcache/1): fail-closed input hashing and skip rules. Temporary repos and an injected
// runner; no real test suite is started.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {canonical, recipeFor, reusable, main, readRecord, SCHEMA} from '../tools/testcache.mjs'

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'mr-tc-'))
  for (const [p, s] of Object.entries(files)) { mkdirSync(join(root, ...p.split('/').slice(0, -1)), {recursive: true}); writeFileSync(join(root, ...p.split('/')), s) }
  return {root, write: (p, s) => writeFileSync(join(root, ...p.split('/')), s), done: () => rmSync(root, {recursive: true, force: true})}
}
const BASE = {
  'package.json': '{"type":"module"}',
  'lib/a.mjs': "import {b} from './b.mjs'\nexport const a = () => b + process.env.APP_MODE\n",
  'lib/b.mjs': 'export const b = 1\n',
  'cli.mjs': "import './lib/a.mjs'\n",
  'docs/x.md': 'doc\n',
  'tests/a.test.mjs': "import {a} from '../lib/a.mjs'\nimport {join} from 'node:path'\nconst cli = join(import.meta.dirname, '..', 'cli.mjs')\n",
}

test('canonical JSON sorts keys at every level', () => {
  assert.equal(canonical({b: 1, a: {d: [2, {f: 1, e: 0}], c: null}}), '{"a":{"c":null,"d":[2,{"e":0,"f":1}]},"b":1}')
})

test('recipe traces imports transitively and scripts named by literals; editing any of them changes the hash', () => {
  const r = repo(BASE)
  try {
    const one = recipeFor(r.root, 'tests/a.test.mjs', {env: {}})
    assert.ok(one.input_hash)
    for (const f of ['tests/a.test.mjs', 'lib/a.mjs', 'lib/b.mjs', 'cli.mjs', 'package.json']) assert.ok(f in one.recipe.files, f)
    assert.ok(!('docs/x.md' in one.recipe.files), 'unrelated files are not inputs')
    assert.equal(recipeFor(r.root, 'tests/a.test.mjs', {env: {}}).input_hash, one.input_hash, 'stable when nothing changed')
    r.write('lib/b.mjs', 'export const b = 2\n')
    assert.notEqual(recipeFor(r.root, 'tests/a.test.mjs', {env: {}}).input_hash, one.input_hash, 'a transitive import changed')
    assert.notEqual(recipeFor(r.root, 'tests/a.test.mjs', {env: {}, nodeVersion: 'v0.0.1'}).input_hash, recipeFor(r.root, 'tests/a.test.mjs', {env: {}}).input_hash, 'the Node version is an input')
  } finally { r.done() }
})

test('environment variables the code reads are inputs, stored as hashes, never as values', () => {
  const r = repo(BASE)
  try {
    const x = recipeFor(r.root, 'tests/a.test.mjs', {env: {APP_MODE: 'secret-value-1'}})
    const y = recipeFor(r.root, 'tests/a.test.mjs', {env: {APP_MODE: 'secret-value-2'}})
    assert.notEqual(x.input_hash, y.input_hash)
    assert.ok('APP_MODE' in x.recipe.env)
    assert.ok(!JSON.stringify(x.recipe).includes('secret-value-1'), 'values are hashed')
    assert.equal(recipeFor(r.root, 'tests/a.test.mjs', {env: {}}).recipe.env.APP_MODE, null)
  } finally { r.done() }
})

test('fail closed: an unresolved import or an untraceable dynamic import gives no hash', () => {
  const r = repo({...BASE, 'tests/bad.test.mjs': "import '../lib/missing.mjs'\n", 'tests/dyn.test.mjs': "const m = 'a'\nawait import('../lib/' + m + '.mjs')\n"})
  try {
    const bad = recipeFor(r.root, 'tests/bad.test.mjs', {env: {}})
    assert.equal(bad.input_hash, null); assert.match(bad.reason, /unresolved import/)
    const dyn = recipeFor(r.root, 'tests/dyn.test.mjs', {env: {}})
    assert.equal(dyn.input_hash, null); assert.match(dyn.reason, /dynamic import/)
    assert.equal(recipeFor(r.root, 'tests/nope.test.mjs', {env: {}}).input_hash, null, 'a missing test file is unhashable')
  } finally { r.done() }
})

test('reusable only for a fresh pass with a matching non-null hash under this schema', () => {
  const now = Date.parse('2026-12-27T12:00:00Z'), at = h => new Date(now - h * 3600e3).toISOString()
  const rec = {schema: SCHEMA, result: 'pass', input_hash: 'h', timestamp: at(1)}
  assert.equal(reusable(rec, 'h', {now}), true)
  assert.equal(reusable(rec, null, {now}), false)
  assert.equal(reusable({...rec, input_hash: null}, null, {now}), false)
  assert.equal(reusable({...rec, result: 'fail'}, 'h', {now}), false)
  assert.equal(reusable({...rec, schema: 'other/1'}, 'h', {now}), false)
  assert.equal(reusable(null, 'h', {now}), false)
  // Wall-clock time is an input the hash cannot see: every pass expires (default 24 h).
  assert.equal(reusable({...rec, timestamp: at(25)}, 'h', {now}), false, 'expired after 24 h')
  assert.equal(reusable({...rec, timestamp: at(25)}, 'h', {now, maxAgeS: 48 * 3600}), true, 'a longer window can be chosen')
  assert.equal(reusable({...rec, timestamp: 'garbage'}, 'h', {now}), false, 'unparseable time is not trusted')
  assert.equal(reusable({...rec, timestamp: undefined}, 'h', {now}), false)
  assert.equal(reusable({...rec, timestamp: at(-2)}, 'h', {now}), false, 'a future timestamp is not trusted')
})

test('main: an expired pass with unchanged inputs runs again', () => {
  const r = repo(BASE)
  try {
    const runs = [], lines = []
    let t = Date.parse('2026-12-27T00:00:00Z')
    const go = () => main(['--root', r.root, 'tests/a.test.mjs'], {log: l => lines.push(l), free: () => 8 * 2 ** 30, run: f => { runs.push(f); return 0 }, now: () => t})
    go(); t += 3600e3; go()
    assert.equal(runs.length, 1, 'fresh pass reused')
    t += 24 * 3600e3; go()
    assert.equal(runs.length, 2, 'expired pass reruns')
    assert.ok(lines.some(l => /pass expired/.test(l)), lines.join('\n'))
    assert.throws(() => main(['--root', r.root, '--max-age-h', '0', 'tests/a.test.mjs'], {log: () => {}}), /max-age-h/)
  } finally { r.done() }
})

test('main: run once, then skip while unchanged; rerun after an edit; WAIT below the RAM floor; failures are never reused', () => {
  const r = repo(BASE)
  try {
    const lines = [], runs = []
    let status = 0, free = 8 * 2 ** 30
    const go = (...a) => main(['--root', r.root, ...a, 'tests/a.test.mjs'], {log: l => lines.push(l), free: () => free, run: f => { runs.push(f); return status }})
    assert.equal(go(), 0); assert.equal(runs.length, 1)
    assert.equal(readRecord(r.root, 'tests/a.test.mjs').result, 'pass')
    assert.equal(go(), 0); assert.equal(runs.length, 1, 'unchanged: cached'); assert.match(lines.at(-2), /^CACHED/)
    assert.equal(go('--force'), 0); assert.equal(runs.length, 2, '--force reruns')
    r.write('lib/b.mjs', 'export const b = 3\n')
    status = 1
    assert.equal(go(), 1); assert.equal(runs.length, 3)
    assert.equal(readRecord(r.root, 'tests/a.test.mjs').result, 'fail')
    assert.equal(go(), 1); assert.equal(runs.length, 4, 'a recorded failure is run again')
    free = 1 * 2 ** 30
    assert.equal(go(), 4); assert.equal(runs.length, 4, 'not started below the floor'); assert.match(lines.at(-2), /^WAIT/)
    assert.equal(go('--dry'), 0); assert.equal(runs.length, 4, '--dry runs nothing')
    assert.ok(existsSync(join(r.root, '.testcache')))
    assert.doesNotMatch(readFileSync(join(r.root, '.testcache', 'tests_a.test.mjs.json'), 'utf8'), /secret/)
  } finally { r.done() }
})
