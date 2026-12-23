// TODO-INTEGRATE: local stand-in for lib/constitution.mjs `threshold()` (written concurrently elsewhere). Same signature and
// result shape; lib/legislature.mjs imports `threshold` from exactly one line, so swapping to './constitution.mjs' is a one-line change.
// Exact integer arithmetic only (no floating point): a fraction num/den of a roster is compared by cross-multiplication.
import {readFileSync} from 'node:fs'

export const RULES = JSON.parse(readFileSync(new URL('./constitution-rules.json', import.meta.url), 'utf8'))

// Smallest integer y with y/total {>, >=} num/den.
const idiv = (a, b) => (a - a % b) / b   // exact floor for non-negative integers
const need = (total, {num, den, strict}) => strict ? idiv(total * num, den) + 1 : idiv(total * num + den - 1, den)
const meets = (yes, total, {num, den, strict}) => strict ? yes * den > total * num : yes * den >= total * num

// kind: ordinary | escalation | amendment_proposal | amendment_ratification. Denominators are the ENTIRE eligible roster
// (headcountRoster = number of eligible representatives, weightRoster = their total voting weight), never just participants.
export function threshold(kind, {headcountRoster, weightRoster, yesHeads, yesWeight}, rules = RULES) {
  const t = rules.thresholds[kind]
  if (!t) throw Object.assign(Error('unknown threshold kind ' + kind), {code: 'E_INVALID'})
  for (const [k, v] of Object.entries({headcountRoster, weightRoster, yesHeads, yesWeight}))
    if (!Number.isSafeInteger(v) || v < 0) throw Object.assign(Error(k + ' must be a non-negative integer'), {code: 'E_INVALID'})
  const h = t.headcount, w = t.weight
  // An empty roster can pass nothing.
  const heads_ok = headcountRoster > 0 && meets(yesHeads, headcountRoster, h)
  const weight_ok = weightRoster > 0 && meets(yesWeight, weightRoster, w)
  return {kind, passed: heads_ok && weight_ok, heads_ok, weight_ok,
    need_heads: need(headcountRoster, h), need_weight: need(weightRoster, w),
    yes_heads: yesHeads, yes_weight: yesWeight, roster_heads: headcountRoster, roster_weight: weightRoster,
    rule: {headcount: {...h}, weight: {...w}}}
}
