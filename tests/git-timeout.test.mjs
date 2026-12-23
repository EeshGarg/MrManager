// Regression: a git timeout under load used to be swallowed as "not a registered repository" (E_NOT_REGISTERED).
// See docs/KNOWN-ISSUES.md. The timeout is forced with MR_GIT_TIMEOUT_MS=1 (real git cannot answer in 1 ms).
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {discoverProject} from '../lib/identity.mjs'
import {tryProject} from '../lib/client.mjs'

test('git timeout is reported as E_UNAVAILABLE, not as an unregistered/non-Git directory', () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-gt-'))
  try {
    execFileSync('git', ['-C', d, 'init', '-q'], {stdio: 'ignore'})
    assert.ok(discoverProject(d).id, 'sanity: works with the normal deadline')
    process.env.MR_GIT_TIMEOUT_MS = '1'
    assert.throws(() => discoverProject(d), e => e.code === 'E_UNAVAILABLE')
    assert.throws(() => tryProject(d), e => e.code === 'E_UNAVAILABLE')
    delete process.env.MR_GIT_TIMEOUT_MS
    const notGit = mkdtempSync(join(tmpdir(), 'mr-gt-ng-'))
    try { assert.equal(tryProject(notGit), null) } finally { rmSync(notGit, {recursive: true, force: true}) }
  } finally {
    delete process.env.MR_GIT_TIMEOUT_MS
    rmSync(d, {recursive: true, force: true})
  }
})
