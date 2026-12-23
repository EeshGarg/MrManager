// Regression: the HTTP router once accepted only [a-z]+ op names, so every op with an underscore
// (lease_*, work_*, compute_*, lease_observations) was unreachable over HTTP and MCP while handler-level tests passed.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {OPS} from '../lib/ops.mjs'
import {sandbox} from './helpers/sandbox.mjs'

test('every registered op is routable over HTTP (no router 404)', async () => {
  const sb = await sandbox({tag: 'mr-route-'})
  try {
    const d = await sb.startDaemon()
    const names = Object.keys(OPS).filter(n => n !== 'shutdown')
    assert.ok(names.some(n => n.includes('_')), 'registry has underscore ops')
    for (const op of names) {
      const r = await d.api(sb.owner, op, {})
      const routerMiss = r.status === 404 && /use \/v1\/<operation>/.test(r.error?.message ?? '')
      assert.equal(routerMiss, false, `${op} is not routable`)
    }
    const bad = await d.api(sb.owner, 'Not-An-Op', {})
    assert.equal(bad.status, 404, 'malformed op names are still rejected by the router')
  } finally { await sb.cleanup() }
})
