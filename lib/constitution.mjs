// Constitution rules: exact legislative thresholds and constitutional review. Pure, deterministic, zero deps.
// The single source of truth is lib/constitution-rules.json; docs/CONSTITUTION.md must state the same values
// (tests/constitution.test.mjs fails if they diverge). The rules were approved by the owner on 2026-12-23 (version 1.0.0).
//
// Public API (imported by the legislative engine; keep names and shapes stable):
//
//   RULES  deep-frozen copy of lib/constitution-rules.json.
//
//   threshold(kind, {headcountRoster, weightRoster, yesHeads, yesWeight})
//     kind: 'ordinary' | 'escalation' | 'amendment_proposal' | 'amendment_ratification'.
//     headcountRoster: integer >= 0, the ENTIRE eligible roster (one seat per repository; the service has none).
//     weightRoster: total weight of that roster. yesHeads / yesWeight: recorded yes ballots only. Abstentions,
//     no votes and missing ballots all count as not-yes, because the denominator is the roster, not the turnout.
//     Weights may be integers, finite decimal numbers (taken at their exact decimal value, e.g. 0.1 = 1/10) or
//     exact rationals {num, den}. All arithmetic is BigInt; no float rounding ever decides a vote.
//     Returns {kind, passed, heads_ok, weight_ok, need_heads, need_weight, need_weight_exact, weight_strict,
//              headcount_roster, weight_roster, yes_heads, yes_weight_exact, reason}
//       need_heads: smallest yes headcount that passes. strict (majority): floor(roster*num/den) + 1;
//                   otherwise ceil(roster*num/den).
//       need_weight_exact: 'a/b' (lowest terms) = num/den of the weight roster. The weight test is
//                   yes > need (strict) or yes >= need (otherwise). need_weight is the same value as a JS number,
//                   for display only.
//       reason: null when passed, else 'empty_roster' | 'zero_weight_roster' | 'headcount' | 'weight' | 'headcount_and_weight'.
//     Throws TypeError/RangeError on an unknown kind or impossible inputs (negative, yes > roster, non-integer heads).
//
//   review(decision, context = {}) -> {ok, violations: [{rule, immutable, message}]}
//     decision: {kind, proposer?, ...flags}. kind: 'allocation' | 'transfer' | 'policy' | 'amendment_proposal' |
//       'amendment_ratification' | 'escalation'.
//     Flags (all optional booleans unless noted):
//       contradicts_us_principles, circumvents_law_or_provider_terms, removes_security_boundary,
//       touches_security_boundary, financial, grants_confidential_access, retroactive,
//       changes_threshold (true or array of threshold kinds), changes_weight, grants_authority, grants_access,
//       owner_reserved, owner_approved.
//     owner_approved must come only from an authenticated owner action recorded by the engine, never from the
//     proposer. It satisfies owner-reserved and financial authorization; it never lifts any other immutable rule.
//     context: {reviewer?, proposal_recorded?} — reviewer must differ from decision.proposer (independent review);
//       an amendment_ratification needs proposal_recorded === true (separate recorded stages).
//     Violations come in a fixed order, so equal inputs give identical output.
//
//   sessionAt(ms) -> {start_ms, minute, kind: 'major'|'mini'} — the UTC session slot containing ms.
import {readFileSync} from 'node:fs'

const deepFreeze = o => { for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v); return Object.freeze(o) }

function load() {
  const r = JSON.parse(readFileSync(new URL('./constitution-rules.json', import.meta.url), 'utf8'))
  if (r.schema !== 'mrm-constitution-rules/1') throw new Error('constitution-rules: unknown schema ' + r.schema)
  for (const [k, t] of Object.entries(r.thresholds)) for (const axis of ['headcount', 'weight']) {
    const f = t[axis]
    if (!f || !Number.isInteger(f.num) || !Number.isInteger(f.den) || f.num <= 0 || f.den <= 0 || f.num > f.den || typeof f.strict !== 'boolean')
      throw new Error(`constitution-rules: invalid ${k}.${axis}`)
  }
  const c = r.cadence
  if (c.timezone !== 'UTC' || !(60 % c.session_minutes === 0)) throw new Error('constitution-rules: invalid cadence')
  const slots = [...c.major_at_minutes, ...c.mini_at_minutes].sort((a, b) => a - b)
  const expect = Array.from({length: 60 / c.session_minutes}, (_, i) => i * c.session_minutes)
  if (slots.join() !== expect.join()) throw new Error('constitution-rules: cadence slots do not tile the hour')
  if (!Array.isArray(r.immutable) || !r.immutable.length) throw new Error('constitution-rules: immutable list missing')
  return deepFreeze(r)
}

export const RULES = load()

// ---- exact rationals (BigInt) ----
const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a }
const norm = (n, d) => { const g = gcd(n, d) || 1n; return [n / g, d / g] }

function toRational(x, name) {
  if (x && typeof x === 'object' && 'num' in x && 'den' in x) {
    const n = BigInt(x.num), d = BigInt(x.den)
    if (d <= 0n || n < 0n) throw new RangeError(`${name}: rational must have num >= 0 and den > 0`)
    return norm(n, d)
  }
  if (typeof x === 'bigint') { if (x < 0n) throw new RangeError(`${name} must be >= 0`); return [x, 1n] }
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new TypeError(`${name} must be a finite number or {num, den}`)
  if (x < 0) throw new RangeError(`${name} must be >= 0`)
  // Exact decimal value of the number's shortest round-trip representation (0.1 -> 1/10, 1e-7 -> 1/10000000).
  const m = String(x).match(/^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/i)
  if (!m) throw new TypeError(`${name}: unsupported number ${x}`)
  const frac = m[2] || '', exp = Number(m[3] || 0) - frac.length
  let n = BigInt(m[1] + frac), d = 1n
  if (exp >= 0) n *= 10n ** BigInt(exp); else d = 10n ** BigInt(-exp)
  return norm(n, d)
}

const ratStr = ([n, d]) => d === 1n ? String(n) : `${n}/${d}`
const ratNum = ([n, d]) => Number(n) / Number(d)

export const THRESHOLD_KINDS = Object.freeze(Object.keys(RULES.thresholds))

export function threshold(kind, {headcountRoster, weightRoster, yesHeads, yesWeight} = {}) {
  const t = RULES.thresholds[kind]
  if (!t || !Object.hasOwn(RULES.thresholds, kind)) throw new TypeError('unknown threshold kind: ' + kind)
  for (const [name, v] of [['headcountRoster', headcountRoster], ['yesHeads', yesHeads]])
    if (!Number.isInteger(v) || v < 0) throw new RangeError(`${name} must be an integer >= 0`)
  if (yesHeads > headcountRoster) throw new RangeError('yesHeads exceeds headcountRoster')
  const W = toRational(weightRoster, 'weightRoster'), Y = toRational(yesWeight, 'yesWeight')
  if (Y[0] * W[1] > W[0] * Y[1]) throw new RangeError('yesWeight exceeds weightRoster')

  const h = t.headcount, w = t.weight
  const R = BigInt(headcountRoster), hn = BigInt(h.num), hd = BigInt(h.den)
  const needHeads = h.strict ? (R * hn) / hd + 1n : (R * hn + hd - 1n) / hd
  const needW = norm(W[0] * BigInt(w.num), W[1] * BigInt(w.den))
  // compare Y with needW exactly: Y.n * needW.d  vs  needW.n * Y.d
  const lhs = Y[0] * needW[1], rhs = needW[0] * Y[1]

  const empty = headcountRoster === 0, zeroW = W[0] === 0n
  const headsOk = !empty && BigInt(yesHeads) >= needHeads
  const weightOk = !zeroW && (w.strict ? lhs > rhs : lhs >= rhs)
  const passed = headsOk && weightOk
  const reason = passed ? null : empty ? 'empty_roster' : zeroW ? 'zero_weight_roster'
    : !headsOk && !weightOk ? 'headcount_and_weight' : !headsOk ? 'headcount' : 'weight'
  return {
    kind, passed, heads_ok: headsOk, weight_ok: weightOk,
    need_heads: Number(needHeads), need_weight: ratNum(needW), need_weight_exact: ratStr(needW),
    heads_strict: h.strict, weight_strict: w.strict,
    headcount_roster: headcountRoster, weight_roster: ratNum(W), yes_heads: yesHeads, yes_weight_exact: ratStr(Y),
    reason,
  }
}

// ---- constitutional review ----
export const DECISION_KINDS = Object.freeze(['allocation', 'transfer', 'policy', 'amendment_proposal', 'amendment_ratification', 'escalation'])
const AMENDMENT = new Set(['amendment_proposal', 'amendment_ratification'])
const IMM = new Set(RULES.immutable)

export function review(decision, context = {}) {
  const violations = []
  const add = (rule, message) => violations.push({rule, immutable: IMM.has(rule), message})
  const d = decision && typeof decision === 'object' ? decision : {}
  const approved = d.owner_approved === true

  if (!DECISION_KINDS.includes(d.kind)) add('unknown_decision_kind', `decision kind ${JSON.stringify(d.kind)} is not one the legislature may decide`)
  if (d.contradicts_us_principles) add('no_contradiction_of_us_constitution_principles', 'contradicts a foundational U.S. constitutional principle as adopted in the constitution')
  if (d.circumvents_law_or_provider_terms) add('no_circumvention_of_law_or_provider_agreements', 'would circumvent applicable law or a provider agreement')
  if (d.removes_security_boundary) add('no_removal_of_security_boundaries', 'would remove or weaken a security boundary')
  if (d.financial && !approved) add('no_unauthorized_financial_activity', 'financial activity requires recorded owner authorization')
  if (d.grants_confidential_access) add('no_unrestricted_confidential_access', 'legislation never grants access to confidential material; disclosure is an owner act outside the legislature')
  if (d.retroactive) add('no_retroactive_legitimization', 'decisions apply prospectively only; they may not legitimize or punish past conduct')

  const ct = d.changes_threshold
  if (ct) {
    const kinds = Array.isArray(ct) ? ct : THRESHOLD_KINDS
    if (kinds.includes('amendment_ratification')) add('no_self_modifying_ratification_threshold', 'the ratification threshold cannot be changed by the amendment procedure it governs')
    if (!AMENDMENT.has(d.kind)) add('constitutional_change_requires_amendment', 'thresholds are constitutional; only an amendment may change them')
  }

  const reserved = d.owner_reserved || d.touches_security_boundary || d.changes_weight || d.grants_authority || d.grants_access
  if (reserved && !approved) add('owner_reserved_changes_need_owner_approval', 'touches owner-reserved authority (security boundaries, weights, authority or access) without recorded owner approval')

  if (d.kind === 'amendment_ratification' && context.proposal_recorded !== true)
    add('ratification_without_recorded_proposal', 'ratification requires a separately recorded, passed proposal stage')
  if (context.reviewer != null && d.proposer != null && context.reviewer === d.proposer)
    add('reviewer_not_independent', 'a disputed decision must be reviewed by a component that did not propose it')

  return {ok: violations.length === 0, violations}
}

// ---- cadence ----
export function sessionAt(ms) {
  if (!Number.isFinite(ms)) throw new TypeError('ms must be a finite number')
  const step = RULES.cadence.session_minutes * 60000
  const start = Math.floor(ms / step) * step
  const minute = new Date(start).getUTCMinutes()
  return {start_ms: start, minute, kind: RULES.cadence.major_at_minutes.includes(minute) ? 'major' : 'mini'}
}
