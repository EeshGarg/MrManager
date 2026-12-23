// A config file that exists but is corrupt must never silently become the defaults (which carry no classification tiers).
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {loadConfig} from '../lib/config.mjs'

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
