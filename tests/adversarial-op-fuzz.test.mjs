// Adversarial round 1: every op in the OPS registry is driven with boundary, hostile and wrongly typed inputs through the
// in-process daemon core (temp MR_ROOT). The contract: a failure is a coded, client-class error (E_INVALID, E_FORBIDDEN, ...);
// an uncoded throw or E_INTERNAL is a defect (the HTTP layer would answer 500 and log a stack).
//   node --disable-warning=ExperimentalWarning --test tests/adversarial-op-fuzz.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {OPS} from '../lib/ops.mjs'
import {ERRORS} from '../lib/schema.mjs'
import {sandbox} from './helpers/sandbox.mjs'

// Ops that start processes, reach the network or stop the daemon: out of scope for in-process fuzzing.
const SKIP = new Set(['shutdown', 'auth_watch', 'auth_watch_reset', 'provision_execute', 'refresh', 'register'])
const UNI = ['\u00fc\u0000\ud800', '../../etc/passwd', '..\\..\\Windows', 'a\r\nb', '\u202e', '\ud83d\ude00'.repeat(5), 'CON', '%00', '${x}', "'; DROP TABLE projects;--"]

function valid(schema, mode) {
  switch (schema.type) {
    case 'boolean': return mode === 'high'
    case 'integer': case 'number': return mode === 'high' ? (schema.maximum ?? 1e9) : (schema.minimum ?? 0)
    case 'string':
      if (schema.enum) return mode === 'high' ? schema.enum.at(-1) : schema.enum[0]
      if (schema.pattern) return mode === 'high' ? 'a'.repeat(Math.min(schema.maxLength ?? 8, 8)) : 'a'
      if (mode === 'uni') return UNI[0]
      return mode === 'high' ? 'x'.repeat(schema.maxLength ?? 256) : 'x'
    case 'array': return mode === 'high' ? Array.from({length: Math.min(schema.maxItems ?? 3, 3)}, () => valid(schema.items ?? {type: 'string'}, mode)) : []
    case 'object': {
      const out = {}
      for (const [k, s] of Object.entries(schema.properties ?? {})) if (mode !== 'low' || (schema.required ?? []).includes(k)) out[k] = valid(s, mode)
      if (mode === 'high' && schema.additionalProperties && typeof schema.additionalProperties === 'object') out.a = valid(schema.additionalProperties, mode)
      return out
    }
    default: return null
  }
}
const WRONG = [null, true, -1, 1.5, NaN, Infinity, 2 ** 53, '1', [], {}, ['x'], {__proto__: null}]
function variants(schema) {
  const v = [{}, valid(schema, 'low'), valid(schema, 'high'), valid(schema, 'uni'), {__proto__: null, x: 1}]
  v.push(JSON.parse('{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}}}'))
  const props = Object.keys(schema.properties ?? {}).slice(0, 8)
  const base = valid(schema, 'low')
  props.forEach((k, i) => { v.push({...base, [k]: WRONG[i % WRONG.length]}); v.push({...base, [k]: UNI[i % UNI.length]}) })
  return v
}

test('every op answers hostile input with a coded client error, never an internal one', {timeout: 600000}, async () => {
  const sb = await sandbox({tag: 'mr-advf-'})
  const core = sb.core()
  const realNow = Date.now
  try {
    const projects = Array.from({length: 12}, (_, i) => sb.project(core, 'fz' + i))
    const bad = []
    let calls = 0, p = 0
    const tokenFor = auth => auth === 'owner' ? sb.owner : auth === 'none' ? null : projects[p++ % projects.length].key
    for (const [op, spec] of Object.entries(OPS)) {
      if (SKIP.has(op)) continue
      for (const args of variants(spec.input)) {
        calls++
        Date.now = () => realNow() + calls * 61000   // each call lands in a fresh rate-limit minute, so E_RATE_LIMIT cannot mask a defect
        try { await core.handle(tokenFor(spec.auth), op, structuredClone(args)) } catch (e) {
          if (!e.code || e.code === 'E_INTERNAL' || !ERRORS[e.code]) bad.push(`${op} ${JSON.stringify(args).slice(0, 120)} -> ${e.code ?? 'UNCODED'}: ${String(e.message).slice(0, 100)}`)
        }
      }
    }
    assert.ok(calls > 400, 'fuzz ran ' + calls)
    assert.equal(({}).polluted, undefined, 'Object.prototype was polluted')
    assert.deepEqual(bad.slice(0, 20), [], `${bad.length} internal failures`)
    assert.equal(core.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  } finally { Date.now = realNow; await sb.cleanup() }
})
