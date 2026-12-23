// Multi-process race tests for the keeper single-instance lock (lib/keeper.mjs acquireLock). Real processes, real pids, real lock files in a temp dir.
// Winners stay alive (hold:true) until the race ends so a fast exit can never be mistaken for a second holder. Bounded well under 60 s.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {race, spawnDriver} from './helpers/conc.mjs'

const env = {...process.env}
const wrap = (name, fn) => test(name, {timeout: 55000}, async () => { const dir = mkdtempSync(join(tmpdir(), 'mr-conc-keeper-')); try { await fn(dir) } finally { rmSync(dir, {recursive: true, force: true, maxRetries: 8, retryDelay: 250}) } })
const contenders = (dir, id, n) => Array.from({length: n}, () => ({mode: 'keeper-lock', args: {lockDir: dir, projectId: id, root: '/work/' + id, hold: true}}))
const lockOf = (dir, id) => JSON.parse(readFileSync(join(dir, `keeper-${id}.lock`), 'utf8'))

wrap('8 keepers start at once for one root, 5 rounds: exactly one holder, the rest are refused as running', async dir => {
  for (let round = 0; round < 5; round++) {
    const id = 'demo-r' + round
    const out = await race(contenders(dir, id, 8), env)
    assert.deepEqual(out.filter(o => o.error), [], 'no contender may crash')
    const winners = out.filter(o => o.acquired)
    assert.equal(winners.length, 1, `round ${round}: ${JSON.stringify(out.map(o => [o.acquired, o.reason]))}`)
    for (const o of out.filter(o => !o.acquired)) assert.equal(o.reason, 'running')
    assert.equal(lockOf(dir, id).nonce, winners[0].nonce); assert.equal(lockOf(dir, id).pid, winners[0].pid)
  }
})

wrap('different roots never block each other: 6 processes, 6 projects, all acquire', async dir => {
  const out = await race(Array.from({length: 6}, (_, i) => contenders(dir, 'proj-' + i, 1)[0]), env)
  assert.equal(out.filter(o => o.acquired).length, 6)
})

wrap('takeover after the holder dies: 8 processes race for the stale lock, 4 rounds: exactly one new holder, matching the lock file', async dir => {
  for (let round = 0; round < 4; round++) {
    const id = 'tk-r' + round
    const holder = spawnDriver('keeper-lock', {lockDir: dir, projectId: id, root: '/work/' + id, hold: true}, env)
    try {
      await holder.waitFor(m => m.ready); holder.go()
      const got = await holder.waitFor(m => m.result)
      assert.equal(got.result.acquired, true)
      holder.kill(); await holder.exited
      const out = await race(contenders(dir, id, 8), env)
      assert.deepEqual(out.filter(o => o.error), [], 'no contender may crash during takeover')
      const winners = out.filter(o => o.acquired)
      assert.equal(winners.length, 1, `round ${round}: takeover produced ${winners.length} holders: ${JSON.stringify(out.map(o => [o.pid, o.acquired, o.reason, o.takeover?.why]))}`)
      assert.equal(winners[0].takeover.why, 'dead-pid'); assert.equal(winners[0].takeover.from, got.result.pid)
      assert.equal(lockOf(dir, id).nonce, winners[0].nonce)
    } finally { holder.kill() }
  }
})
