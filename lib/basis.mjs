// Council basis: a closed, structured justification a project may attach to a statement or proposal.
// Every field is an enum, a bounded number or a boolean: no free text, so a restricted project can justify a plan
// without naming itself, its work, its paths or its remotes. Visibility to other projects is per field and opt-in
// (council_metadata_policy); the default is that nothing beyond {stage, shares, at} is shared.
export const BASIS_ENUMS = {
  priority: ['P0', 'P1', 'P2', 'P3', 'P4', 'P5'],
  workload: ['regression', 'static_analysis', 'build', 'docs_validation', 'batch', 'interactive_dev', 'release', 'incident', 'maintenance', 'idle'],
  deadline: ['none', 'lt_1h', 'lt_4h', 'lt_24h', 'lt_7d', 'later'],
  blocked_on: ['none', 'provider_limit', 'hardware', 'owner_decision', 'dependency', 'browser_hold'],
  confidence: ['low', 'medium', 'high'],
}
export const BASIS_FIELDS = ['priority', 'workload', 'demand_pph', 'deadline', 'release_gate', 'blocked_on', 'confidence']

export const basisSchema = () => ({
  type: 'object', additionalProperties: false, required: [],
  properties: {
    ...Object.fromEntries(Object.entries(BASIS_ENUMS).map(([k, e]) => [k, {type: 'string', maxLength: 24, enum: e}])),
    demand_pph: {type: 'number', minimum: 0, maximum: 100},
    release_gate: {type: 'boolean'},
  },
})

// Keep only the fields in `allowed` (a Set or array of field names) that hold a well-formed value; returns undefined when nothing remains.
export function pickBasis(basis, allowed) {
  if (!basis || typeof basis !== 'object' || !allowed) return undefined
  const ok = new Set(allowed)
  const out = {}
  for (const k of BASIS_FIELDS) {
    if (!ok.has(k) || !Object.hasOwn(basis, k)) continue
    const v = basis[k]
    if (k === 'demand_pph' ? typeof v === 'number' && Number.isFinite(v) : k === 'release_gate' ? typeof v === 'boolean' : BASIS_ENUMS[k].includes(v)) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}
