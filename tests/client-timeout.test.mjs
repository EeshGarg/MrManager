// A daemon that accepts a request but does not answer in time is "busy", not "not reachable" (regression: org_reconcile on a
// loaded machine was reported as an unreachable daemon). Slow ops get a longer default timeout.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {sandbox} from './helpers/sandbox.mjs'
import {call, SLOW_OP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS} from '../lib/client.mjs'

test('slow ops have a longer default timeout than ordinary ops', () => {
  for (const op of ['org_reconcile', 'repo_health', 'ci_usage', 'blockers_rollup']) assert.ok(SLOW_OP_TIMEOUT_MS[op] > DEFAULT_TIMEOUT_MS, op)
  assert.equal(SLOW_OP_TIMEOUT_MS.version, undefined)
})

test('a request the daemon accepts but does not answer in time is reported as a timeout, not as unreachable', async () => {
  const sb = await sandbox({tag: 'mr-cto-'})
  let hits = 0
  const held = []
  const s = createServer((q, r) => { hits++; held.push(r) })   // never answers
  await new Promise(ok => s.listen(0, '127.0.0.1', ok))
  try {
    const cfgFile = join(sb.root, 'config', 'config.json')
    writeFileSync(cfgFile, JSON.stringify({...JSON.parse(readFileSync(cfgFile, 'utf8')), port: s.address().port}))
    // 2 s, not less: the stand-in server shares this process, and on a saturated host a shorter limit can expire before its handler
    // has run at all (seen with four suites at once on an 8-thread worker: hits 0).
    const e = await call(sb.paths, 'version', {}, {timeout: 2000}).then(() => null, x => x)
    assert.ok(e, 'must reject')
    assert.equal(e.code, 'E_UNAVAILABLE')
    assert.equal(e.timed_out, true)
    assert.match(e.message, /did not answer version within/)
    assert.doesNotMatch(e.message, /not reachable/)
    assert.equal(hits, 1, 'a timed-out request is not repeated on another port')
  } finally {
    for (const r of held) r.destroy()
    await new Promise(r => s.close(r)); await sb.cleanup()
  }
})
