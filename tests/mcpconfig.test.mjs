// mr mcp-config: temp git repos only; no daemon.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {mcpConfig} from '../lib/mcpconfig.mjs'

const base = mkdtempSync(join(tmpdir(), 'mcpcfg-'))
const paths = {current: join(base, 'app', 'current')}
const mkRepo = (name, git = true) => { const d = join(base, 'approved', name); mkdirSync(d, {recursive: true}); if (git) execFileSync('git', ['init', '-q', d], {stdio: 'ignore'}); return d }
const cfg = {approval: {auto_approve_under: [join(base, 'approved')]}}
const run = (root, o = {}) => mcpConfig(paths, cfg, {root, node: 'NODE', ...o})
test.after(() => rmSync(base, {recursive: true, force: true}))

test('print: claude JSON uses stable current path, no tokens, writes nothing', () => {
  const r = mkRepo('print'), out = run(r)
  assert.deepEqual(out.snippet.mcpServers.mrmanager, {command: 'NODE', args: [join(paths.current, 'mr.mjs'), 'mcp', '--provider', 'claude', '--root', '.']})
  assert.equal(out.written, false)
  assert.ok(!existsSync(join(r, '.mcp.json')))
  assert.ok(!/token|secret|bearer/i.test(JSON.stringify(out)))
  assert.ok(!/\d+\.\d+\.\d+/.test(join(paths.current)))
})

test('print: codex TOML; --write refused for codex', () => {
  const r = mkRepo('codex'), out = run(r, {provider: 'codex'})
  assert.match(out.snippet, /^\[mcp_servers\.mrmanager\]\ncommand = "NODE"\nargs = \[.*"--provider","codex".*\]/)
  assert.throws(() => run(r, {provider: 'codex', write: true}), {code: 'E_INVALID'})
})

test('write: creates file, merges preserving other servers and keys, idempotent', () => {
  const r = mkRepo('merge'), f = join(r, '.mcp.json')
  writeFileSync(f, JSON.stringify({extra: 1, mcpServers: {other: {command: 'x', args: ['y']}}}))
  const a = run(r, {write: true})
  assert.equal(a.written, true)
  const doc = JSON.parse(readFileSync(f, 'utf8'))
  assert.deepEqual(doc.mcpServers.other, {command: 'x', args: ['y']})
  assert.equal(doc.extra, 1)
  assert.equal(doc.mcpServers.mrmanager.command, 'NODE')
  const before = readFileSync(f, 'utf8'), b = run(r, {write: true})
  assert.equal(b.written, false); assert.equal(b.unchanged, true)
  assert.equal(readFileSync(f, 'utf8'), before)
  assert.deepEqual(readdirSync(r).filter(n => n.endsWith('.tmp')), [])
})

test('write: creates new file when none exists', () => {
  const r = mkRepo('fresh')
  run(r, {write: true})
  assert.ok(JSON.parse(readFileSync(join(r, '.mcp.json'), 'utf8')).mcpServers.mrmanager)
})

test('write: refuses malformed JSON and leaves file untouched', () => {
  const r = mkRepo('bad'), f = join(r, '.mcp.json')
  writeFileSync(f, '{ not json')
  assert.throws(() => run(r, {write: true}), {code: 'E_MALFORMED'})
  assert.equal(readFileSync(f, 'utf8'), '{ not json')
  writeFileSync(f, '[]')
  assert.throws(() => run(r, {write: true}), {code: 'E_MALFORMED'})
})

test('write: refuses to overwrite a different mrmanager entry without --force', () => {
  const r = mkRepo('conflict'), f = join(r, '.mcp.json')
  const orig = JSON.stringify({mcpServers: {mrmanager: {command: 'custom', args: []}, other: {command: 'o'}}})
  writeFileSync(f, orig)
  assert.throws(() => run(r, {write: true}), {code: 'E_CONFLICT'})
  assert.equal(readFileSync(f, 'utf8'), orig)
  const o = run(r, {write: true, force: true})
  assert.equal(o.replaced, true)
  const doc = JSON.parse(readFileSync(f, 'utf8'))
  assert.equal(doc.mcpServers.mrmanager.command, 'NODE')
  assert.deepEqual(doc.mcpServers.other, {command: 'o'})
})

test('write: refuses non-git directory and unapproved root', () => {
  assert.throws(() => run(mkRepo('nogit', false), {write: true}), {code: 'E_NOT_GIT'})
  const outside = mkdtempSync(join(tmpdir(), 'mcpcfg-out-'))
  try {
    execFileSync('git', ['init', '-q', outside], {stdio: 'ignore'})
    assert.throws(() => run(outside, {write: true}), {code: 'E_FORBIDDEN'})
    assert.ok(!existsSync(join(outside, '.mcp.json')))
  } finally { rmSync(outside, {recursive: true, force: true}) }
})
