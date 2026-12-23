// A config file that exists but is corrupt must never silently become the defaults (which carry no classification tiers).
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {loadConfig, writeJsonAtomic} from '../lib/config.mjs'
import {readFileSync, renameSync} from 'node:fs'

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-cfg-'))
  return {root, paths: {data: join(root, 'data'), configFile: join(root, 'config.json')}}
}

test('missing config file: defaults', () => {
  const {root, paths} = fixture()
  try { assert.deepEqual(loadConfig(paths).classification_tiers, {strict: [], elevated: []}) } finally { rmSync(root, {recursive: true, force: true}) }
})

test('corrupt config with no last good config: E_CONFIG, never defaults', () => {
  const {root, paths} = fixture()
  try {
    writeFileSync(paths.configFile, '{"classification_tiers": {"strict": ["alpha"]')   // half-written
    assert.throws(() => loadConfig(paths), e => e.code === 'E_CONFIG')
    writeFileSync(paths.configFile, '[1,2]')
    assert.throws(() => loadConfig(paths), e => e.code === 'E_CONFIG')
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('corrupt config after a good load: the last good config (with its tiers) is kept', () => {
  const {root, paths} = fixture()
  try {
    writeFileSync(paths.configFile, JSON.stringify({classification_tiers: {strict: ['alpha'], elevated: ['beta']}}))
    assert.deepEqual(loadConfig(paths).classification_tiers, {strict: ['alpha'], elevated: ['beta']})
    writeFileSync(paths.configFile, '{"classification_tiers": ')
    assert.deepEqual(loadConfig(paths).classification_tiers, {strict: ['alpha'], elevated: ['beta']})
    writeFileSync(paths.configFile, JSON.stringify({classification_tiers: {strict: ['gamma']}}))
    assert.deepEqual(loadConfig(paths).classification_tiers.strict, ['gamma'], 'a valid edit is picked up again')
  } finally { rmSync(root, {recursive: true, force: true}) }
})

test('writeJsonAtomic retries a rename that Windows refuses while another process has the file open', () => {
  const {root, paths} = fixture()
  try {
    let fails = 3, sleeps = 0
    const rename = (a, b) => { if (fails-- > 0) throw Object.assign(new Error('busy'), {code: 'EPERM'}); renameSync(a, b) }
    writeJsonAtomic(paths.configFile, {ok: 1}, {rename, sleep: () => sleeps++})
    assert.deepEqual(JSON.parse(readFileSync(paths.configFile, 'utf8')), {ok: 1})
    assert.equal(sleeps, 3)
    // a persistent failure still raises after the bounded attempts; other errors are not retried
    assert.throws(() => writeJsonAtomic(paths.configFile, {}, {rename: () => { throw Object.assign(new Error('x'), {code: 'EPERM'}) }, sleep: () => {}, attempts: 4}), e => e.code === 'EPERM')
    let n = 0
    assert.throws(() => writeJsonAtomic(paths.configFile, {}, {rename: () => { n++; throw Object.assign(new Error('x'), {code: 'ENOSPC'}) }, sleep: () => {}}), e => e.code === 'ENOSPC')
    assert.equal(n, 1)
  } finally { rmSync(root, {recursive: true, force: true}) }
})
