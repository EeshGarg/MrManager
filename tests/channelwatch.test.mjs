// Uses temp directories only. Never touches the real coordination folder.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ensureChannel, publish} from '../lib/channel.mjs'
import {createWatcher} from '../lib/channelwatch.mjs'

const root = mkdtempSync(join(tmpdir(), 'cw-'))
let n = 0
// Fresh channel + cursor per test.
function fresh() {
  const base = join(root, 't' + n++)
  const dir = join(base, 'channel')
  ensureChannel(dir)
  return {dir, cursor: join(base, 'state', 'cursor.json')}
}
// Writes a raw file, for headers and unsafe content that publish() would refuse.
function putRaw(dir, sub, name, text) {
  mkdirSync(join(dir, sub), {recursive: true})
  writeFileSync(join(dir, sub, name), text)
}
const NAME = '2026-01-01T000000Z-alpha-abcdef-raw.md'
const mdWithTo = (to, title, body) =>
  `---\nid: 111111\nfrom: beta\nto: ${to}\nkind: note\nclassification: L1\nutc: 2026-01-01T00:00:00.000Z\n---\n\n# ${title}\n\n${body}\n`

test.after(() => rmSync(root, {recursive: true, force: true}))

test('addressed detection: to header, alias in request body, not addressed', () => {
  const {dir, cursor} = fresh()
  const req = publish(dir, 'requests', {from: 'alpha', kind: 'request', title: 'Ping', body: 'mrmanager, can you check this?'})
  const note = publish(dir, 'announcements', {from: 'alpha', kind: 'note', title: 'Heads up', body: 'mrmanager is mentioned here'})
  const direct = join(dir, 'proposals', '2026-01-01T000000Z-beta-abcdef-direct.md')
  putRaw(dir, 'proposals', '2026-01-01T000000Z-beta-abcdef-direct.md', mdWithTo('MR Manager', 'Direct', 'hi'))
  const plain = publish(dir, 'proposals', {from: 'gamma', kind: 'proposal', title: 'Plain', body: 'nothing to see'})
  const w = createWatcher({dir, cursorFile: cursor})
  assert.equal(w.poll(Date.UTC(2026, 0, 1)).ok, true)
  const by = name => w.list({limit: 50}).find(e => e.name === name)
  assert.equal(by(req.name).addressed, true)
  assert.equal(by(req.name).title, 'Ping')
  assert.equal(by(note.name).addressed, false)
  assert.equal(by(plain.name).addressed, false)
  assert.equal(by(join(direct).split(/[\\/]/).pop()).addressed, true)
  assert.equal(by(join(direct).split(/[\\/]/).pop()).to, 'MR Manager')
  assert.equal(w.list({addressed_only: true}).length, 2)
})

test('alias far into a request body (past 2 KB) does not count', () => {
  const {dir, cursor} = fresh()
  const m = publish(dir, 'requests', {from: 'alpha', kind: 'request', title: 'Long', body: 'x'.repeat(3000) + ' mrmanager'})
  const w = createWatcher({dir, cursorFile: cursor})
  w.poll(Date.now())
  assert.equal(w.list().find(e => e.name === m.name).addressed, false)
})

test('JSON messages: headers and subject read from top-level keys', () => {
  const {dir, cursor} = fresh()
  const reply = publish(dir, 'responses', {from: 'gamma', kind: 'response', title: 'JSON reply', json: {note: 'ok'}})
  putRaw(dir, 'requests', '2026-01-01T000000Z-delta-abcdef-build.json', JSON.stringify({
    id: 'abcdef', from: 'delta', to: 'mrm', kind: 'request', classification: 'L2', subject: 'Build status', data: {},
  }))
  putRaw(dir, 'requests', '2026-01-01T000000Z-delta-abcdef-broken.json', '{not json')
  const w = createWatcher({dir, cursorFile: cursor})
  w.poll(Date.now())
  const all = w.list({limit: 50})
  const build = all.find(e => e.name.endsWith('build.json'))
  assert.equal(build.addressed, true)
  assert.equal(build.title, 'Build status')
  assert.equal(build.kind, 'request')
  assert.equal(build.classification, 'L2')
  assert.equal(all.find(e => e.name === reply.name).addressed, false)
  assert.equal(all.find(e => e.name === reply.name).title, 'JSON reply')
  assert.equal(all.find(e => e.name.endsWith('broken.json')).from, 'delta')   // falls back to the file name
})

test('own messages are excluded', () => {
  const {dir, cursor} = fresh()
  publish(dir, 'requests', {from: 'mrmanager', kind: 'request', title: 'self', body: 'mrmanager talking to itself'})
  const other = publish(dir, 'requests', {from: 'alpha', kind: 'request', title: 'other', body: 'hi'})
  const w = createWatcher({dir, cursorFile: cursor})
  w.poll(Date.now())
  const all = w.list({limit: 50})
  assert.equal(all.length, 1)
  assert.equal(all[0].name, other.name)
})

test('unsafe content is flagged with problem names, never the matched text', () => {
  const {dir, cursor} = fresh()
  const hex = 'ab12'.repeat(16)            // 64 hex characters
  const mail = 'owner@example.com'
  putRaw(dir, 'requests', NAME, mdWithTo('mrmanager', 'Leak', `token ${hex} mail ${mail}`))
  const w = createWatcher({dir, cursorFile: cursor})
  w.poll(Date.now())
  const e = w.list()[0]
  assert.equal(e.flagged, true)
  assert.ok(e.problems.includes('hex token of 64+ characters'))
  assert.ok(e.problems.includes('email address'))
  const dump = JSON.stringify(e)
  assert.ok(!dump.includes(hex))
  assert.ok(!dump.includes(mail))
  assert.equal(w.stats().flagged, 1)
})

test('missing dir records an error, backs off, caps at 30 minutes, then recovers', () => {
  const base = fresh()
  const missing = join(root, 'does-not-exist')
  const w = createWatcher({dir: missing, cursorFile: base.cursor})
  const t0 = Date.UTC(2026, 0, 1)
  const r1 = w.poll(t0)
  assert.equal(r1.ok, false)
  assert.equal(w.stats().errors, 1)
  assert.equal(w.stats().backoff_until, new Date(t0 + 60_000).toISOString())
  assert.equal(w.poll(t0 + 1000).skipped, true)                  // inside backoff: no retry
  assert.equal(w.stats().errors, 1)
  let t = t0 + 60_000
  for (let i = 0; i < 10; i++) {
    t += 2 * 60 * 60 * 1000                                       // long gaps: each retry fails again
    assert.equal(w.poll(t).ok, false)
  }
  assert.equal(Date.parse(w.stats().backoff_until) - t, 30 * 60 * 1000)
  assert.equal(w.stats().errors, 11)
  mkdirSync(missing)
  ensureChannel(missing)
  publish(missing, 'requests', {from: 'alpha', kind: 'request', title: 'back', body: 'hi'})
  assert.equal(w.poll(t + 31 * 60 * 1000).ok, true)
  assert.equal(w.stats().backoff_until, null)
  assert.equal(w.list().length, 1)
})

test('ring buffer keeps only the newest maxItems', () => {
  const {dir, cursor} = fresh()
  for (let i = 0; i < 5; i++) publish(dir, 'requests', {from: 'alpha', kind: 'request', title: 'm' + i, body: 'hi'})
  const w = createWatcher({dir, cursorFile: cursor, maxItems: 3})
  w.poll(Date.now())
  assert.equal(w.list({limit: 50}).length, 3)
  assert.equal(w.stats().items, 3)
})

test('bodies are not retained', () => {
  const {dir, cursor} = fresh()
  const sentinel = 'SENTINEL-BODY-7f3a9c'
  publish(dir, 'requests', {from: 'alpha', kind: 'request', title: 'Plain', body: `mrmanager ${sentinel}`})
  const w = createWatcher({dir, cursorFile: cursor})
  w.poll(Date.now())
  assert.equal(w.list().length, 1)
  assert.ok(!JSON.stringify(w.list({limit: 50})).includes(sentinel))
  assert.ok(!JSON.stringify(w.stats()).includes(sentinel))
})

test('re-poll is idempotent', () => {
  const {dir, cursor} = fresh()
  publish(dir, 'requests', {from: 'alpha', kind: 'request', title: 'one', body: 'mrmanager'})
  publish(dir, 'responses', {from: 'alpha', kind: 'response', title: 'two', body: 'hi'})
  const w = createWatcher({dir, cursorFile: cursor})
  assert.equal(w.poll(Date.now()).added, 2)
  const before = JSON.stringify(w.list({limit: 50}))
  assert.equal(w.poll(Date.now()).added, 0)
  assert.equal(JSON.stringify(w.list({limit: 50})), before)
  assert.equal(w.stats().items, 2)
})
