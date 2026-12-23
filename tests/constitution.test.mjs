// Constitution: exact threshold boundaries, constitutional review, cadence, and a divergence check that keeps
// docs/CONSTITUTION.md and lib/constitution-rules.json saying the same thing.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {RULES, THRESHOLD_KINDS, DECISION_KINDS, threshold, review, sessionAt} from '../lib/constitution.mjs'

const T = (kind, R, yes, W = R, yw = yes) => threshold(kind, {headcountRoster: R, weightRoster: W, yesHeads: yes, yesWeight: yw})
// smallest passing headcount, found by brute force over equal weights (independent of the formula under test)
const minPass = (kind, R) => { for (let y = 0; y <= R; y++) if (T(kind, R, y).passed) return y; return null }

test('rules file shape and frozen RULES', () => {
  assert.equal(RULES.status, 'draft_pending_owner_approval')
  assert.deepEqual([...THRESHOLD_KINDS].sort(), ['amendment_proposal', 'amendment_ratification', 'escalation', 'ordinary'])
  assert.equal(RULES.roster.service_votes, false)
  assert.ok(Object.isFrozen(RULES) && Object.isFrozen(RULES.thresholds.ordinary.headcount))
  assert.throws(() => { 'use strict'; RULES.thresholds.ordinary.headcount.num = 0 }, TypeError)
})

test('headcount boundaries: rosters 1, 2, 3, 7, 8 (need, and need-1 fails)', () => {
  const expect = { // roster: [ordinary, escalation, amendment_proposal, amendment_ratification]
    1: [1, 1, 1, 1], 2: [2, 2, 2, 2], 3: [2, 2, 2, 3], 4: [3, 3, 3, 3], 6: [4, 4, 4, 5], 7: [4, 5, 5, 6], 8: [5, 6, 6, 6],
    9: [5, 6, 6, 7], 12: [7, 8, 8, 9], 100: [51, 67, 67, 75],
  }
  for (const [R, needs] of Object.entries(expect)) {
    const r = Number(R)
    ;['ordinary', 'escalation', 'amendment_proposal', 'amendment_ratification'].forEach((k, i) => {
      const n = needs[i]
      assert.equal(T(k, r, n).need_heads, n, `${k} roster ${r}`)
      assert.equal(T(k, r, n).passed, true, `${k} roster ${r} at ${n}`)
      assert.equal(T(k, r, n - 1).passed, false, `${k} roster ${r} at ${n - 1}`)
      assert.equal(T(k, r, n - 1).reason, 'headcount_and_weight')
      assert.equal(minPass(k, r), n)
    })
  }
})

test('strict majority: exactly half fails, half + 1 passes', () => {
  for (const R of [2, 4, 8, 10, 100]) {
    assert.equal(T('ordinary', R, R / 2).passed, false)
    assert.equal(T('ordinary', R, R / 2 + 1).passed, true)
  }
})

test('headcount formula matches brute force for every roster up to 100', () => {
  for (const k of THRESHOLD_KINDS) {
    const {num, den, strict} = RULES.thresholds[k].headcount
    for (let R = 1; R <= 100; R++) {
      const need = T(k, R, 0).need_heads
      assert.equal(need, strict ? Math.floor(R * num / den) + 1 : Math.ceil(R * num / den), `${k} ${R}`)
      assert.equal(minPass(k, R), need)
      // exact definition: need is the least y with y/R > num/den (strict) or >= (non-strict)
      const ok = y => strict ? y * den > num * R : y * den >= num * R
      assert.ok(ok(need) && !ok(need - 1))
    }
  }
})

test('weight boundaries are exact rationals', () => {
  // 2/3 of 100 = 200/3 = 66.67: 66 fails, 67 passes (headcount comfortably passing)
  const w = (k, yw, W = 100) => threshold(k, {headcountRoster: 10, weightRoster: W, yesHeads: 10, yesWeight: yw})
  assert.equal(w('escalation', 66).passed, false)
  assert.equal(w('escalation', 66).reason, 'weight')
  assert.equal(w('escalation', 67).passed, true)
  assert.equal(w('escalation', 66).need_weight_exact, '200/3')
  assert.equal(w('escalation', {num: 200, den: 3}).passed, true) // exactly 2/3 passes (at least)
  assert.equal(w('escalation', {num: 199, den: 3}).passed, false)
  assert.equal(w('amendment_proposal', 66.66).passed, false)
  assert.equal(w('amendment_proposal', 66.67).passed, true)
  // 3/4
  assert.equal(w('amendment_ratification', 74.99).passed, false)
  assert.equal(w('amendment_ratification', 75).passed, true)
  assert.equal(w('amendment_ratification', 75).need_weight_exact, '75')
  // strict majority: exactly half fails
  assert.equal(w('ordinary', 50).passed, false)
  assert.equal(w('ordinary', 50.000001).passed, true)
  assert.equal(w('ordinary', {num: 1, den: 2}, 1).passed, false)
  assert.equal(w('ordinary', {num: 1, den: 2}, 1).need_weight_exact, '1/2')
  // decimals that are inexact in binary are taken at their decimal value: 0.1+0.2 style traps cannot decide a vote
  assert.equal(w('ordinary', 0.15, 0.3).passed, false) // exactly half
  assert.equal(w('escalation', 0.2, 0.3).passed, true) // exactly 2/3
  assert.equal(w('amendment_ratification', 0.3, 0.4).passed, true) // exactly 3/4
  assert.equal(w('amendment_ratification', 0.29999999, 0.4).passed, false)
  assert.equal(w('escalation', 1e-7 * 2, 3e-7).passed, true)
})

test('both axes required; reasons', () => {
  assert.equal(threshold('escalation', {headcountRoster: 9, weightRoster: 90, yesHeads: 6, yesWeight: 59}).reason, 'weight')
  assert.equal(threshold('escalation', {headcountRoster: 9, weightRoster: 90, yesHeads: 5, yesWeight: 80}).reason, 'headcount')
  const ok = threshold('escalation', {headcountRoster: 9, weightRoster: 90, yesHeads: 6, yesWeight: 60})
  assert.equal(ok.passed, true); assert.equal(ok.reason, null)
})

test('abstentions and missing ballots count as not-yes (roster denominator)', () => {
  // roster 8, 4 yes, 0 no, 4 abstain/missing: turnout-based counting would pass; roster-based must not
  assert.equal(T('ordinary', 8, 4).passed, false)
  // escalation of the ENTIRE roster: 5 of 8 yes even if the other 3 never voted
  assert.equal(T('escalation', 8, 5).passed, false)
})

test('empty and zero-weight rosters pass nothing', () => {
  for (const k of THRESHOLD_KINDS) {
    assert.equal(T(k, 0, 0, 0, 0).passed, false)
    assert.equal(T(k, 0, 0, 0, 0).reason, 'empty_roster')
    assert.equal(T(k, 3, 3, 0, 0).reason, 'zero_weight_roster')
  }
})

test('invalid inputs throw', () => {
  assert.throws(() => T('simple', 3, 2), TypeError)
  assert.throws(() => T('__proto__', 3, 2), TypeError)
  assert.throws(() => T('ordinary', 3, 4), RangeError)
  assert.throws(() => T('ordinary', 3, 2, 10, 11), RangeError)
  assert.throws(() => T('ordinary', -1, 0), RangeError)
  assert.throws(() => T('ordinary', 3, 1.5), RangeError)
  assert.throws(() => T('ordinary', 3, 2, NaN, 1), TypeError)
  assert.throws(() => T('ordinary', 3, 2, 10, -1), RangeError)
})

test('threshold is deterministic', () => {
  const a = JSON.stringify(T('amendment_ratification', 13, 10, {num: 130, den: 7}, {num: 99, den: 7}))
  for (let i = 0; i < 5; i++) assert.equal(JSON.stringify(T('amendment_ratification', 13, 10, {num: 130, den: 7}, {num: 99, den: 7})), a)
})

// ---- review ----
const rules = r => r.violations.map(v => v.rule)

test('review: clean decisions of every kind pass', () => {
  for (const kind of DECISION_KINDS) {
    const r = review({kind, proposer: 'member-a'}, {reviewer: 'validator', proposal_recorded: true})
    assert.deepEqual(r, {ok: true, violations: []}, kind)
  }
})

test('review: each immutable rule is enforced', () => {
  const cases = {
    no_contradiction_of_us_constitution_principles: {contradicts_us_principles: true},
    no_circumvention_of_law_or_provider_agreements: {circumvents_law_or_provider_terms: true},
    no_removal_of_security_boundaries: {removes_security_boundary: true},
    no_unauthorized_financial_activity: {financial: true},
    no_unrestricted_confidential_access: {grants_confidential_access: true},
    no_retroactive_legitimization: {retroactive: true},
    no_self_modifying_ratification_threshold: {kind: 'amendment_proposal', changes_threshold: ['amendment_ratification']},
    owner_reserved_changes_need_owner_approval: {owner_reserved: true},
  }
  assert.deepEqual(Object.keys(cases).sort(), [...RULES.immutable].sort(), 'every immutable rule has a case')
  for (const [rule, flags] of Object.entries(cases)) {
    const r = review({kind: 'policy', ...flags}, {proposal_recorded: true})
    assert.equal(r.ok, false, rule)
    assert.ok(rules(r).includes(rule), rule)
    assert.equal(r.violations.find(v => v.rule === rule).immutable, true)
  }
})

test('review: owner approval satisfies only owner-reserved and financial rules', () => {
  for (const f of ['owner_reserved', 'touches_security_boundary', 'changes_weight', 'grants_authority', 'grants_access']) {
    assert.deepEqual(rules(review({kind: 'policy', [f]: true})), ['owner_reserved_changes_need_owner_approval'], f)
    assert.equal(review({kind: 'policy', [f]: true, owner_approved: true}).ok, true, f)
  }
  assert.equal(review({kind: 'allocation', financial: true, owner_approved: true}).ok, true)
  for (const f of ['contradicts_us_principles', 'circumvents_law_or_provider_terms', 'removes_security_boundary', 'grants_confidential_access', 'retroactive'])
    assert.equal(review({kind: 'policy', [f]: true, owner_approved: true}).ok, false, f)
  assert.equal(review({kind: 'amendment_proposal', changes_threshold: true, owner_approved: true}).ok, false)
  assert.equal(review({kind: 'policy', owner_approved: 'yes', owner_reserved: true}).ok, false, 'only literal true counts')
})

test('review: thresholds change only by amendment, never the ratification threshold', () => {
  assert.equal(review({kind: 'amendment_proposal', changes_threshold: ['ordinary']}).ok, true)
  assert.deepEqual(rules(review({kind: 'policy', changes_threshold: ['ordinary']})), ['constitutional_change_requires_amendment'])
  assert.deepEqual(rules(review({kind: 'amendment_ratification', changes_threshold: true}, {proposal_recorded: true})), ['no_self_modifying_ratification_threshold'])
  const r = review({kind: 'policy', changes_threshold: ['amendment_ratification']})
  assert.deepEqual(rules(r), ['no_self_modifying_ratification_threshold', 'constitutional_change_requires_amendment'])
  assert.equal(r.violations[1].immutable, false)
})

test('review: ratification needs a recorded proposal stage; review must be independent', () => {
  assert.deepEqual(rules(review({kind: 'amendment_ratification'})), ['ratification_without_recorded_proposal'])
  assert.equal(review({kind: 'amendment_ratification'}, {proposal_recorded: true}).ok, true)
  assert.deepEqual(rules(review({kind: 'transfer', proposer: 'member-a'}, {reviewer: 'member-a'})), ['reviewer_not_independent'])
  assert.equal(review({kind: 'transfer', proposer: 'member-a'}, {reviewer: 'member-b'}).ok, true)
})

test('review: unknown kinds and garbage are rejected, deterministically ordered', () => {
  assert.deepEqual(rules(review({kind: 'coronation'})), ['unknown_decision_kind'])
  assert.deepEqual(rules(review(null)), ['unknown_decision_kind'])
  const all = {kind: 'policy', contradicts_us_principles: true, circumvents_law_or_provider_terms: true, removes_security_boundary: true,
    financial: true, grants_confidential_access: true, retroactive: true, changes_threshold: true, owner_reserved: true}
  const a = review(all), b = review({...Object.fromEntries(Object.entries(all).reverse())})
  assert.deepEqual(a, b)
  assert.equal(a.violations.length, 9)
})

// ---- cadence ----
test('sessionAt: 15-minute UTC slots, major at :00, minis at :15/:30/:45', () => {
  const h = Date.UTC(2026, 11, 23, 14, 0, 0)
  const at = (m, s = 0, ms = 0) => sessionAt(h + m * 60000 + s * 1000 + ms)
  assert.deepEqual(at(0), {start_ms: h, minute: 0, kind: 'major'})
  assert.deepEqual(at(14, 59, 999), {start_ms: h, minute: 0, kind: 'major'})
  assert.deepEqual(at(15), {start_ms: h + 15 * 60000, minute: 15, kind: 'mini'})
  assert.equal(at(30).kind, 'mini'); assert.equal(at(44, 59).minute, 30); assert.equal(at(45).minute, 45)
  assert.deepEqual(at(60), {start_ms: h + 3600000, minute: 0, kind: 'major'})
  // four sessions per hour, exactly one major
  const kinds = [0, 15, 30, 45].map(m => at(m).kind)
  assert.deepEqual(kinds, ['major', 'mini', 'mini', 'mini'])
  assert.throws(() => sessionAt(NaN), TypeError)
})

// ---- divergence: docs/CONSTITUTION.md must state exactly what the rules file says ----
test('CONSTITUTION.md and constitution-rules.json cannot silently diverge', () => {
  const raw = readFileSync(new URL('../docs/CONSTITUTION.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const doc = raw.replace(/\s+/g, ' ')
  const frac = (word, n, d) => ({num: Number(n), den: Number(d), strict: word === 'more than'})

  // status and version
  assert.equal(raw.match(/Ratification status: \*\*(\S+)\*\*/)[1], RULES.status)
  assert.equal(raw.match(/Rules version: \*\*(\S+)\*\*/)[1], RULES.version)
  assert.ok(doc.includes('Status: `' + RULES.status + '`'))

  // threshold table: exactly one row per kind, matching both axes
  const rows = [...raw.matchAll(/^\| `(\w+)` \| (more than|at least) (\d+)\/(\d+) \| (more than|at least) (\d+)\/(\d+) \|$/gm)]
  assert.deepEqual(rows.map(r => r[1]).sort(), [...THRESHOLD_KINDS].sort())
  for (const r of rows) {
    assert.deepEqual(frac(r[2], r[3], r[4]), RULES.thresholds[r[1]].headcount, r[1] + ' headcount')
    assert.deepEqual(frac(r[5], r[6], r[7]), RULES.thresholds[r[1]].weight, r[1] + ' weight')
  }
  // prose statements of thresholds elsewhere in the document
  const prose = [...doc.matchAll(/`(\w+)` threshold(?: \(|: )(more than|at least) (\d+)\/(\d+) (?:of the entire eligible roster )?by headcount and (more than|at least) (\d+)\/(\d+) by weight/g)]
  assert.ok(prose.length >= 3, 'prose threshold statements found')
  for (const p of prose) {
    assert.deepEqual(frac(p[2], p[3], p[4]), RULES.thresholds[p[1]].headcount, p[1])
    assert.deepEqual(frac(p[5], p[6], p[7]), RULES.thresholds[p[1]].weight, p[1])
  }
  assert.ok(doc.includes('entire eligible roster') && RULES.roster.denominator === 'eligible_roster')

  // cadence
  const c = RULES.cadence
  assert.equal(Number(doc.match(/A session opens every (\d+) minutes \(UTC\)/)[1]), c.session_minutes)
  const minis = doc.match(/sessions at minutes ([\d, and]+?) of each hour are mini sessions/)[1].split(/, | and /).map(Number)
  assert.deepEqual(minis, c.mini_at_minutes)
  assert.deepEqual([Number(doc.match(/The session at minute (\d+) of each UTC hour is the major session/)[1])], c.major_at_minutes)

  // immutable list and missed-participation causes: same sets
  const imm = [...raw.matchAll(/^- `(\w+)`:/gm)].map(m => m[1])
  assert.deepEqual(imm.sort(), [...RULES.immutable].sort())
  const causes = doc.match(/recorded as missed, with one cause from this list: (.*?)\. Attendance/)[1].match(/`(\w+)`/g).map(s => s.slice(1, -1))
  assert.deepEqual(causes.sort(), [...RULES.missed_participation_causes].sort())
  assert.ok(doc.includes('`service_votes: false`') && RULES.roster.service_votes === false)
  assert.ok(doc.includes('`one_representative_per_repository`') && RULES.roster.one_representative_per_repository === true)
  // the worked weight example in Article V must be true under the implementation
  assert.ok(doc.includes('2/3 of a weight of 100 is 200/3, so 66 fails and 67 passes'))
  assert.equal(threshold('escalation', {headcountRoster: 3, weightRoster: 100, yesHeads: 3, yesWeight: 66}).passed, false)
  assert.equal(threshold('escalation', {headcountRoster: 3, weightRoster: 100, yesHeads: 3, yesWeight: 67}).passed, true)
})

test('US-CONSTITUTION.md: sourced from the National Archives, all 27 amendments, no interpretation mixed in', () => {
  const t = readFileSync(new URL('../docs/constitution/US-CONSTITUTION.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  for (const u of ['https://www.archives.gov/founding-docs/constitution-transcript', 'https://www.archives.gov/founding-docs/bill-of-rights-transcript', 'https://www.archives.gov/founding-docs/amendments-11-27'])
    assert.ok(t.includes(u), u)
  assert.match(t, /\*\*Retrieved:\*\* \d{4}-\d{2}-\d{2}/)
  const roman = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX', 'XXI', 'XXII', 'XXIII', 'XXIV', 'XXV', 'XXVI', 'XXVII']
  for (const [i, r] of roman.entries()) assert.match(t, new RegExp(`^#+ (Amendment|AMENDMENT) ${r}$`, 'm'), `amendment ${i + 1}`)
  for (const r of roman.slice(0, 7)) assert.match(t, new RegExp(`^## Article\\. ${r}\\.$`, 'm'))
  assert.ok(t.includes('We the People'))
  assert.ok(!/Usha|MrManager|repositor/i.test(t.split('\n').filter(l => !l.startsWith('>')).join('\n')), 'no internal interpretation in the authoritative text')
})
