// Channel tests run only in a temporary directory; they never touch the real coordination folder.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync, readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {SUBDIRS, ensureChannel, publish, publishStatus, readNew, read, sanitize} from '../lib/channel.mjs'

const tempChannel = () => {
  const root = mkdtempSync(join(tmpdir(), 'mrm-channel-'))
  const dir = join(root, 'channel')
  ensureChannel(dir)
  return {root, dir, cleanup: () => rmSync(root, {recursive: true, force: true})}
}
const files = (dir, sub) => readdirSync(join(dir, sub)).sort()

test('SUBDIRS lists the nine channel folders and ensureChannel creates them', () => {
  assert.deepEqual(SUBDIRS, ['announcements', 'proposals', 'acknowledgements', 'requests', 'responses', 'compatibility', 'status', 'mrm'])
  assert.throws(() => publish(mkdtempSync(join(tmpdir(), 'ch-')), 'mrsk', {from: 'x', kind: 'k'}), err => err.code === 'E_ARGUMENT', 'no restricted-compartment folder in the shared channel')
  const t = tempChannel()
  try {
    for (const sub of SUBDIRS) assert.ok(existsSync(join(t.dir, sub)), sub)
    ensureChannel(t.dir)
  } finally { t.cleanup() }
})

test('publish names files UTC-compact-from-id6-slug and .json when json is given', () => {
  const t = tempChannel()
  try {
    const md = publish(t.dir, 'announcements', {from: 'mr-manager', kind: 'interface', title: 'Hello World!', body: 'Body'})
    assert.match(md.name, /^\d{4}-\d{2}-\d{2}T\d{6}Z-mr-manager-[0-9a-f]{6}-hello-world\.md$/)
    const js = publish(t.dir, 'mrm', {from: 'mr-manager', kind: 'data', title: 'x', json: {a: 1}})
    assert.match(js.name, /^\d{4}-\d{2}-\d{2}T\d{6}Z-mr-manager-[0-9a-f]{6}-x\.json$/)
    const parsed = JSON.parse(readFileSync(js.path, 'utf8'))
    assert.equal(parsed.data.a, 1)
    const text = readFileSync(md.path, 'utf8')
    assert.match(text, /^---\nid: [0-9a-f]{6}\nfrom: mr-manager\nkind: interface\nclassification: L1\nutc: /)
  } finally { t.cleanup() }
})

test('50 rapid publishes create 50 distinct files and never overwrite', () => {
  const t = tempChannel()
  try {
    const names = new Set()
    for (let i = 0; i < 50; i++) {
      const r = publish(t.dir, 'requests', {from: 'mr-manager', kind: 'req', title: 'same', body: `marker-${i}`})
      names.add(r.name)
    }
    assert.equal(names.size, 50)
    const on_disk = files(t.dir, 'requests')
    assert.equal(on_disk.length, 50)
    assert.equal(on_disk.filter(n => n.endsWith('.tmp')).length, 0)
    const bodies = on_disk.map(n => readFileSync(join(t.dir, 'requests', n), 'utf8').match(/marker-(\d+)/)[1])
    assert.equal(new Set(bodies).size, 50)
  } finally { t.cleanup() }
})

test('sanitize flags each pattern and passes clean text', () => {
  const cases = {
    hex: 'a'.repeat(64),
    longHex: 'f0'.repeat(40),
    skKey: 'key sk-' + 'A1b2C3d4E5f6'.repeat(1),
    ghp: 'token ghp_' + 'abcdefgh12345678',
    bearer: 'Authorization: Bearer xyz123abc',
    email: 'contact jane.doe@example.com today',
    profile: 'see C:\\Users\\Example User\\Desktop\\file',
    profileFwd: 'see C:/Users/someone/x',
    privateKey: '-----BEGIN ' + 'RSA PRIVATE KEY-----',
  }
  for (const [name, text] of Object.entries(cases)) {
    const r = sanitize(text)
    assert.equal(r.ok, false, name)
    assert.ok(r.problems.length >= 1, name)
  }
  assert.deepEqual(sanitize('Plain status: ready. Use %USERPROFILE%\\mr and <token> placeholders.'), {ok: true, problems: []})
  assert.equal(sanitize('x'.repeat(65537)).ok, false)
})

test('publish refuses sanitizer failures and writes nothing', () => {
  const t = tempChannel()
  try {
    assert.throws(() => publish(t.dir, 'responses', {from: 'mr-manager', kind: 'r', title: 't', body: 'mail a@b.com'}),
      err => err.code === 'E_SANITIZE')
    assert.equal(files(t.dir, 'responses').length, 0)
  } finally { t.cleanup() }
})

test('publish rejects unknown subdirectories and unsafe identifiers', () => {
  const t = tempChannel()
  try {
    assert.throws(() => publish(t.dir, '..', {from: 'mr', kind: 'k'}), err => err.code === 'E_ARGUMENT')
    assert.throws(() => publish(t.dir, 'mrm', {from: '../evil', kind: 'k'}), err => err.code === 'E_ARGUMENT')
  } finally { t.cleanup() }
})

test('publishStatus replaces only the own status file', () => {
  const t = tempChannel()
  try {
    publishStatus(t.dir, 'alpha', 'v1')
    publishStatus(t.dir, 'beta', 'other')
    const r = publishStatus(t.dir, 'alpha', 'v2')
    assert.equal(readFileSync(r.path, 'utf8').includes('v2'), true)
    assert.equal(files(t.dir, 'status').join(','), 'alpha.md,beta.md')
    assert.equal(readFileSync(join(t.dir, 'status', 'beta.md'), 'utf8').includes('other'), true)
    assert.throws(() => publishStatus(t.dir, 'gamma', 'mail a@b.com'), err => err.code === 'E_SANITIZE')
  } finally { t.cleanup() }
})

test('readNew advances the cursor, is idempotent and honours exclude_from', () => {
  const t = tempChannel()
  try {
    const cursor = join(t.root, 'cursor.json')
    publish(t.dir, 'announcements', {from: 'mr-manager', kind: 'a', title: 'own'})
    publish(t.dir, 'announcements', {from: 'mrsk', kind: 'a', title: 'theirs'})
    const first = readNew(t.dir, cursor, {exclude_from: 'mr-manager'})
    assert.equal(first.length, 1)
    assert.equal(first[0].from, 'mrsk')
    assert.equal(first[0].sub, 'announcements')
    assert.match(first[0].utc, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    assert.deepEqual(readNew(t.dir, cursor, {exclude_from: 'mr-manager'}), [])
    publish(t.dir, 'announcements', {from: 'mrsk', kind: 'a', title: 'later'})
    const third = readNew(t.dir, cursor, {exclude_from: 'mr-manager'})
    assert.equal(third.length, 1)
    assert.ok(third[0].name.endsWith('-later.md'))
    const saved = JSON.parse(readFileSync(cursor, 'utf8'))
    assert.ok(saved.announcements.seen.includes(third[0].name), "cursor records delivered names")
  } finally { t.cleanup() }
})

test('readNew skips .tmp files, oversize files and returns sorted names', () => {
  const t = tempChannel()
  try {
    const cursor = join(t.root, 'c.json')
    writeFileSync(join(t.dir, 'requests', '2026-01-01T000000Z-x-000000-a.md.tmp'), 'partial')
    writeFileSync(join(t.dir, 'requests', '2026-01-01T000001Z-x-000001-big.md'), Buffer.alloc(256 * 1024 + 1, 'a'))
    writeFileSync(join(t.dir, 'requests', '2026-01-01T000002Z-x-000002-ok.md'), 'small')
    const got = readNew(t.dir, cursor, {subs: ['requests']})
    assert.deepEqual(got.map(g => g.name), ['2026-01-01T000002Z-x-000002-ok.md'])
    assert.equal(got[0].size, 5)
    assert.equal(got[0].from, 'x')
    assert.deepEqual(readNew(t.dir, cursor, {subs: ['requests']}), [])
  } finally { t.cleanup() }
})

test('read returns bounded content and rejects path tricks', () => {
  const t = tempChannel()
  try {
    const r = publish(t.dir, 'mrm', {from: 'mrsk', kind: 'k', title: 'long', body: 'z'.repeat(200)})
    const small = read(t.dir, 'mrm', r.name, 50)
    assert.equal(small.text.length, 50)
    assert.equal(small.truncated, true)
    const full = read(t.dir, 'mrm', r.name)
    assert.equal(full.truncated, false)
    assert.ok(full.text.includes('# long'))
    assert.throws(() => read(t.dir, 'mrm', '..\\x'), err => err.code === 'E_ARGUMENT')
    assert.throws(() => read(t.dir, 'nope', r.name), err => err.code === 'E_ARGUMENT')
  } finally { t.cleanup() }
})
test('readNew never skips a same-second file that sorts before one already seen', () => {
  const t = tempChannel()
  try {
    ensureChannel(t.dir)
    const cursor = join(t.root, 'c.json')
    const d = join(t.dir, 'requests')
    writeFileSync(join(d, '2026-12-23T010000Z-x-ffffff-b.md'), 'b')
    assert.equal(readNew(t.dir, cursor, {subs: ['requests']}).length, 1)
    writeFileSync(join(d, '2026-12-23T010000Z-x-000000-a.md'), 'a')
    assert.deepEqual(readNew(t.dir, cursor, {subs: ['requests']}).map(x => x.name), ['2026-12-23T010000Z-x-000000-a.md'])
  } finally { t.cleanup() }
})

import {sanitize as sanitizeX, scrub as scrubX} from '../lib/channel.mjs'
test('sanitize rejects UNC/POSIX paths, IPs, hostnames and credential assignments', () => {
  for (const bad of ['\\\\fileserver\\share\\x', 'see /opt/app/conf', 'at /tmp', 'host 192.168.1.20', 'addr fe80::1', 'addr 2001:db8:0:0:0:0:0:1', 'go to build.example.com now', 'node1.corp.lan', 'password=hunter2', 'API_KEY: abc123', 'secret = x', 'token:abc'])
    assert.equal(sanitizeX(bad).ok, false, bad)
})
test('sanitize leaves versions, file names, times and plain prose intact', () => {
  for (const good of ['version 0.9.1', 'edit lib/ops.mjs', 'tests/foo.test.mjs passes', 'at 10:20:30 UTC', 'and/or either', 'utc: 2026-12-22T10:20:30.000Z', 'std::vector', 'tokens per point', 'https is fine'])
    assert.equal(sanitizeX(good).ok, true, good)
  assert.equal(scrubX('x 10.0.0.1 y').includes('10.0.0.1'), false)
})
