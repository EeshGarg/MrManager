// Minimal JSON-schema subset validator and deterministic error codes.
export const ERRORS = {
  E_AUTH: 401, E_FORBIDDEN: 403, E_INVALID: 400, E_NOT_FOUND: 404, E_NOT_REGISTERED: 409,
  E_CONFLICT: 409, E_PHASE: 409, E_STALE_EPOCH: 409, E_CLOCK: 409, E_RATE_LIMIT: 429,
  E_TOO_LARGE: 413, E_UNSUPPORTED: 400, E_NOT_GIT: 400, E_UNAVAILABLE: 503, E_CONFIG: 503, E_INTERNAL: 500,
}
export function coded(code, message) { const e = Error(message); e.code = code; return e }
export function check(ok, message, code = 'E_INVALID') { if (!ok) throw coded(code, message) }

const FREE_FORM_DEPTH = 4   // the deepest operation input today has 4 levels of objects/arrays
const nesting = (v, d) => v && typeof v === 'object' ? (d >= FREE_FORM_DEPTH ? d + 1 : Math.max(d + 1, ...Object.values(v).map(x => nesting(x, d + 1)))) : d
export function validate(schema, value, path = 'input') {
  const t = schema.type
  if (t === 'object') {
    check(value && typeof value === 'object' && !Array.isArray(value), path + ' must be an object')
    const props = schema.properties || {}
    for (const k of schema.required || []) check(Object.hasOwn(value, k), path + '.' + k + ' is required')
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(props, k)) validate(props[k], v, path + '.' + k)
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validate(schema.additionalProperties, v, path + '.' + k)
      else check(schema.additionalProperties === true, path + '.' + k + ' is not allowed')
    }
    check(!schema.maxProperties || Object.keys(value).length <= schema.maxProperties, path + ' has too many properties')
    // Free-form objects (additionalProperties: true) are forwarded to another operation that validates them: bound the nesting here.
    if (schema.additionalProperties === true) check(nesting(value, 0) <= FREE_FORM_DEPTH, path + ' is nested too deeply')
  } else if (t === 'string') {
    check(typeof value === 'string', path + ' must be a string')
    check(value.length <= (schema.maxLength ?? 4096), path + ' is too long')
    check(!schema.minLength || value.length >= schema.minLength, path + ' is too short')
    check(!schema.pattern || new RegExp(schema.pattern).test(value), path + ' has an invalid format')
    check(!schema.enum || schema.enum.includes(value), path + ' must be one of ' + schema.enum?.join(', '))
  } else if (t === 'integer') {
    check(Number.isSafeInteger(value), path + ' must be an integer')
    check(schema.minimum === undefined || value >= schema.minimum, path + ' is below ' + schema.minimum)
    check(schema.maximum === undefined || value <= schema.maximum, path + ' is above ' + schema.maximum)
  } else if (t === 'number') {
    check(typeof value === 'number' && Number.isFinite(value), path + ' must be a finite number')
    check(schema.minimum === undefined || value >= schema.minimum, path + ' is below ' + schema.minimum)
    check(schema.maximum === undefined || value <= schema.maximum, path + ' is above ' + schema.maximum)
  } else if (t === 'array') {
    check(Array.isArray(value), path + ' must be an array')
    check(value.length <= (schema.maxItems ?? 256), path + ' has too many items')
    check(!schema.minItems || value.length >= schema.minItems, path + ' has too few items')
    if (schema.items) value.forEach((v, i) => validate(schema.items, v, path + '[' + i + ']'))
  } else if (t === 'boolean') check(typeof value === 'boolean', path + ' must be a boolean')
  else check(t === undefined, path + ' has unsupported schema type ' + t, 'E_INTERNAL') // fail closed
}
export const words = s => String(s).trim() ? String(s).trim().split(/\s+/).length : 0
