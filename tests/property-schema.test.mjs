// Property tests: lib/schema.mjs validate() against every OPS input schema, and lib/basis.mjs.
// Deterministic (MR_PROP_SEED replays a failure). Valid inputs are generated from the schema itself; mutations are
// each constructed to be definitely invalid, so acceptance of any mutation is a defect.
import test from 'node:test'
import assert from 'node:assert/strict'
import {validate} from '../lib/schema.mjs'
import {OPS} from '../lib/ops.mjs'
import {basisSchema, pickBasis, BASIS_ENUMS, BASIS_FIELDS} from '../lib/basis.mjs'
import {forAll, ALNUM} from './helpers/prng.mjs'

const CHARS = ALNUM + '-_.'
const BOUNDARY_INTS = [0, 1, 99, 100, 1000, 1e6, 1e8, 1e9]

function gen(schema, r) {
  switch (schema.type) {
    case 'boolean': return r.chance(0.5)
    case 'integer': case 'number': {
      const lo = schema.minimum ?? 0, hi = schema.maximum ?? 1000
      const c = r.pick([lo, hi, r.int(lo, Math.min(hi, lo + 1000)), ...BOUNDARY_INTS.filter(x => x >= lo && x <= hi)])
      return schema.type === 'number' && r.chance(0.3) ? Math.min(hi, Math.max(lo, c + 0.25)) : c
    }
    case 'string': {
      if (schema.enum) return r.pick(schema.enum)
      const max = Math.min(schema.maxLength ?? 4096, 40), min = schema.minLength ?? 0
      if (schema.pattern) {
        const re = new RegExp(schema.pattern)
        for (let i = 0; i < 200; i++) { const s = r.str(CHARS, 1, max); if (re.test(s)) return s }
        return null
      }
      return r.str(CHARS + ' ', min, Math.max(min, max))
    }
    case 'array': {
      const n = r.int(schema.minItems ?? 0, Math.min(schema.maxItems ?? 256, 5))
      return Array.from({length: n}, () => gen(schema.items, r))
    }
    case 'object': {
      const out = {}
      for (const [k, s] of Object.entries(schema.properties ?? {})) {
        if (!(schema.required ?? []).includes(k) && r.chance(0.5)) continue
        out[k] = gen(s, r)
      }
      if (schema.additionalProperties && typeof schema.additionalProperties === 'object')
        for (let i = r.int(0, Math.min(3, schema.maxProperties ?? 3)); i > 0; i--) out['k' + r.str(ALNUM, 1, 6)] = gen(schema.additionalProperties, r)
      return out
    }
  }
}
const hasNull = v => v === null || (v && typeof v === 'object' && Object.values(v).some(hasNull))

const deepFreeze = v => { if (v && typeof v === 'object') { Object.values(v).forEach(deepFreeze); Object.freeze(v) } return v }
const nested = depth => { let v = 1; for (let i = 0; i < depth; i++) v = {a: v}; return v }
const wrongFor = (schema, r) => {
  const pool = {
    string: [1, 0, true, null, {}, [], ['x'], 1.5, NaN],
    integer: ['1', 1.5, NaN, Infinity, -Infinity, null, true, [], {}, 2 ** 53, -(2 ** 53)],
    number: ['1', NaN, Infinity, -Infinity, null, true, [], {}],
    boolean: ['true', 1, 0, null, {}, []],
    array: [{}, 'x', 1, null, true],
    object: [[], null, 'x', 1, true],
  }[schema.type]
  return r.pick(pool)
}

// Returns a definitely-invalid variant of `value`, or null when no mutation applies.
function mutate(schema, value, r, depth = 0) {
  const out = structuredClone(value)
  const props = schema.properties ?? {}
  const keys = Object.keys(out)
  const options = []
  if (schema.additionalProperties === false) {
    options.push(o => { o['unknown_' + r.str(ALNUM, 1, 5)] = 1 })
    options.push(o => Object.defineProperty(o, '__proto__', {value: {admin: true}, enumerable: true, configurable: true, writable: true}))
    options.push(o => Object.defineProperty(o, 'constructor', {value: 'x', enumerable: true, configurable: true, writable: true}))
    options.push(o => Object.defineProperty(o, 'prototype', {value: 'x', enumerable: true, configurable: true, writable: true}))
  }
  if ((schema.required ?? []).length) options.push(o => { delete o[r.pick(schema.required)] })
  if (keys.length) {
    const k = () => r.pick(keys.filter(x => props[x]))
    const scoped = keys.some(x => props[x])
    if (scoped) {
      options.push(o => { const key = k(); o[key] = wrongFor(props[key], r) })
      options.push(o => { const key = k(); o[key] = nested(r.pick([5, 200])) })
      options.push(o => { const key = k(); o[key] = [] ; if (props[key].type === 'array') o[key] = {} })
      options.push(o => {
        const key = k(), s = props[key]
        if (s.type === 'string') o[key] = 'a'.repeat((s.maxLength ?? 4096) + 1 + r.int(0, 5000))
        else if (s.type === 'integer' || s.type === 'number') o[key] = r.chance(0.5) && s.maximum !== undefined ? s.maximum + 1 : s.minimum !== undefined ? s.minimum - 1 : NaN
        else if (s.type === 'array') o[key] = Array.from({length: (s.maxItems ?? 256) + 1}, () => 'a')
        else o[key] = wrongFor(s, r)
      })
      const sub = keys.filter(x => props[x]?.type === 'object' && props[x].properties && value[x] && typeof value[x] === 'object')
      if (sub.length && depth < 2) options.push(o => {
        const key = r.pick(sub), inner = mutate(props[key], value[key], r, depth + 1)
        o[key] = inner ?? wrongFor(props[key], r)
      })
    }
  }
  if (!options.length) return null
  r.pick(options)(out)
  return out
}

const entries = Object.entries(OPS)

test('property: random schema-valid inputs are accepted for every op, untouched', () => {
  let cases = 0, skipped = 0
  for (const [name, op] of entries) {
    cases += forAll('valid ' + name, 60, r => {
      const v = gen(op.input, r)
      if (v === null || hasNull(v)) { skipped++; return }
      deepFreeze(v)   // validate must not write: a mutation of a frozen object throws in strict mode
      const snap = JSON.stringify(v)
      validate(op.input, v)
      assert.equal(JSON.stringify(v), snap)
    })
  }
  assert.ok(skipped < cases * 0.02, `generator could not satisfy ${skipped}/${cases} schemas`)
  console.log(`# property-schema valid: ${cases} cases over ${entries.length} ops (${skipped} unsatisfiable skipped)`)
})

test('property: mutated inputs are rejected with E_INVALID, never another error, and are not modified', () => {
  let cases = 0
  for (const [name, op] of entries) {
    cases += forAll('mutated ' + name, 120, r => {
      const base = gen(op.input, r)
      if (base === null || hasNull(base)) return
      const bad = mutate(op.input, base, r)
      if (!bad) return
      const snap = structuredClone(bad)
      let err
      try { validate(op.input, bad) } catch (e) { err = e }
      assert.ok(err, 'mutant accepted: ' + JSON.stringify(bad).slice(0, 300))
      assert.equal(err.code, 'E_INVALID', 'non-E_INVALID error: ' + err.stack)
      assert.deepStrictEqual(bad, snap)
    })
  }
  console.log(`# property-schema mutated: ${cases} cases`)
})

test('property: prototype-pollution keys never pollute and are rejected where undeclared', () => {
  const polluted = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}')
  for (const [name, op] of entries) {
    if (op.input.additionalProperties !== false) continue
    assert.throws(() => validate(op.input, polluted), {code: 'E_INVALID'}, name)
    assert.throws(() => validate(op.input, JSON.parse('{"__proto__":{"a":1}}')), {code: 'E_INVALID'}, name)
  }
  assert.equal({}.polluted, undefined)
  assert.equal(Object.prototype.polluted, undefined)
})

test('property: non-object, array, null and primitive roots are rejected for every op; huge arrays and deep nesting never throw non-E errors', () => {
  const huge = Array.from({length: 200000}, () => 1), deep = nested(5000)
  forAll('roots', 400, r => {
    const [, op] = r.pick(entries)
    const v = r.pick([null, undefined, 1, 'x', true, [], [{}], NaN, r.chance(0.5) ? deep : nested(r.int(1, 50)), huge])
    assert.throws(() => validate(op.input, v), e => e.code === 'E_INVALID')
  })
})

test('property: pickBasis output is a subset of allowed fields, always in-enum/bounded, and idempotent', () => {
  const schema = basisSchema()
  const junk = r => r.pick(['x', '', 'P9', 1, -1, 1e9, NaN, Infinity, null, undefined, {}, [], true, 'high', 'none', 'P0'])
  const n = forAll('pickBasis', 3000, r => {
    const basis = {}
    for (const k of BASIS_FIELDS) {
      if (r.chance(0.3)) continue
      basis[k] = r.chance(0.5)
        ? (k === 'demand_pph' ? r.pick([0, 50, 100, r.int(0, 100)]) : k === 'release_gate' ? r.chance(0.5) : r.pick(BASIS_ENUMS[k]))
        : junk(r)
    }
    if (r.chance(0.2)) basis['extra' + r.int(0, 9)] = 'free text'
    const allowed = r.chance(0.1) ? undefined : r.chance(0.2) ? new Set(BASIS_FIELDS) : r.shuffle([...BASIS_FIELDS, 'bogus']).slice(0, r.int(0, BASIS_FIELDS.length))
    const snap = JSON.stringify(basis)
    const out = pickBasis(basis, allowed)
    assert.equal(JSON.stringify(basis), snap, 'input mutated')
    if (!out) return
    const ok = new Set(allowed)
    for (const [k, v] of Object.entries(out)) {
      assert.ok(BASIS_FIELDS.includes(k) && ok.has(k), 'field outside allowed: ' + k)
      if (k === 'demand_pph') assert.ok(typeof v === 'number' && Number.isFinite(v))
      else if (k === 'release_gate') assert.equal(typeof v, 'boolean')
      else assert.ok(BASIS_ENUMS[k].includes(v))
    }
    assert.deepStrictEqual(pickBasis(out, allowed), out, 'not idempotent')
    // Everything pickBasis lets through into a full-allowance view satisfies the declared basis schema except unbounded demand_pph,
    // which the op-level schema bounds before it can reach pickBasis.
    if (!('demand_pph' in out) || (out.demand_pph >= 0 && out.demand_pph <= 100)) validate(schema, out)
  })
  assert.equal(n, 3000)
})
