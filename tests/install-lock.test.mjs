// Install lock: pure decision logic plus a real in-process race on the lock file.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, existsSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {lockDecision, withInstallLock} from '../lib/installlock.mjs'

test('lockDecision: live holder waits, dead holder is stolen, ancient lock is stolen', () => {
  const live = () => true, dead = () => false
  assert.equal(lockDecision({holder: {pid: 1}, ageMs: 1000, alive: live}), 'wait')
  assert.equal(lockDecision({holder: {pid: 1}, ageMs: 1000, alive: dead}), 'steal')
  assert.equal(lockDecision({holder: {pid: 1}, ageMs: 11 * 60000, alive: live}), 'steal')
  assert.equal(lockDecision({holder: null, ageMs: 100, alive: live}), 'wait')       // creator between open and write
  assert.equal(lockDecision({holder: null, ageMs: 60000, alive: live}), 'steal')    // abandoned empty file
  assert.equal(lockDecision({holder: {pid: 'x'}, ageMs: 100, alive: live}), 'wait')
})

test('withInstallLock: critical sections never overlap, lock is released, errors release it too', async () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-lock-')), f = join(d, 'sub', 'install.lock')
  let inside = 0, max = 0
  const job = () => withInstallLock(f, async () => { inside++; max = Math.max(max, inside); await new Promise(r => setTimeout(r, 20)); inside-- }, {pollMs: 5})
  await Promise.all(Array.from({length: 8}, job))
  assert.equal(max, 1)
  assert.ok(!existsSync(f))
  await assert.rejects(withInstallLock(f, () => { throw new Error('boom') }), /boom/)
  assert.ok(!existsSync(f))
  rmSync(d, {recursive: true, force: true})
})

test('withInstallLock: a lock held by a dead pid is taken over; a live one times out with a reason', async () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-lock-')), f = join(d, 'install.lock')
  writeFileSync(f, JSON.stringify({pid: 2 ** 22 + 12345, at: 'x'}))
  assert.equal(await withInstallLock(f, () => 'ok', {pollMs: 5}), 'ok')
  writeFileSync(f, JSON.stringify({pid: process.pid, at: 'x'}))
  await assert.rejects(withInstallLock(f, () => 1, {waitMs: 100, pollMs: 10}), e => e.code === 'E_INSTALL_BUSY' && /another install/.test(e.message))
  rmSync(d, {recursive: true, force: true})
})
