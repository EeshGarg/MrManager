// Property test: council.mjs apply() under random operation sequences (statement, propose, vote, request, respond, cancel)
// from roster members and outsiders, at random times including clock steps backwards. Deterministic (MR_PROP_SEED replays).
// Invariants checked after every operation:
//  - shares are integers >= floor and sum to 100; a plan that passed is valid too
//  - a failed operation throws an E_* error and leaves the state byte-identical
//  - one ballot per project (a second successful vote is a violation); the ballot is frozen after the first vote
//    (no statement or proposal succeeds once any vote exists); at most one proposal per project per stage
//  - a plan passes if and only if it holds a strict majority in BOTH chambers (projects, and owner weights)
//  - once passed, the plan never changes and further votes are refused
import test from 'node:test'
import assert from 'node:assert/strict'
import {start, apply, close, floors, MAX_WORDS, statementWords} from '../council.mjs'
import {BASIS_ENUMS} from '../lib/basis.mjs'
import {forAll} from './helpers/prng.mjs'

const EPOCH = 500000
const sum = l => l.reduce((a, b) => a + b, 0)
const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'eps', 'zeta', 'eta', 'theta']

function randomRoster(r) {
  const n = r.int(1, 7), roster = {}
  for (let i = 0; i < n; i++) roster['p' + i] = {weight: r.pick([1, 1, 2, 3, 5, 10, 100, 1000, r.int(1, 1000)]), floor: r.pick([0, 0, 0, 1, 5, 10, 25, 100])}
  return roster
}
function randomShares(r, roster) {
  const f = floors(roster), ids = Object.keys(roster)
  const out = {...f}
  for (let left = 100 - sum(Object.values(f)); left > 0; left--) out[r.pick(ids)]++
  return out
}
const text = (r, lo, hi) => Array.from({length: r.int(lo, hi)}, () => r.pick(WORDS)).join(' ')

function randomArgs(r, op, s, ids) {
  const base = {epoch: r.chance(0.97) ? EPOCH : EPOCH + r.pick([-1, 1, 7])}
  const pid = () => r.chance(0.9) ? r.pick(ids) : r.pick(['abstain', 'nobody', '__proto__', 'constructor', 'toString'])
  if (op === 'statement') {
    const a = {...base}
    for (const k of ['task', 'remaining', 'requested', 'minimum', 'deadline', 'utilization', 'dependencies', 'justification']) if (r.chance(0.4)) a[k] = text(r, 0, r.chance(0.1) ? 90 : 12)
    if (r.chance(0.4)) a.basis = r.chance(0.7) ? {priority: r.pick(BASIS_ENUMS.priority), demand_pph: r.int(0, 100)} : {priority: 'junk', bogus: 1, demand_pph: NaN}
    return a
  }
  if (op === 'propose') {
    const shares = r.chance(0.7) ? randomShares(r, s.roster) : r.pick([{}, {p0: 100}, Object.fromEntries(ids.map(id => [id, 1])), Object.fromEntries(ids.map(id => [id, 100 / ids.length])), null])
    return {...base, shares, reason: r.chance(0.9) ? text(r, 1, 20) : r.pick(['', ' ', text(r, 151, 160), 7, undefined])}
  }
  if (op === 'vote') return {...base, choice: pid()}
  if (op === 'request') return {...base, from: pid(), points: r.pick([1, 2, 5, 50, 100, 101, 0, -1, 1.5, 'x']), ...(r.chance(0.3) ? {note: text(r, 0, 5)} : {})}
  if (op === 'respond') return {...base, id: r.pick(['1', '2', '3', 'x', '__proto__', 'constructor']), action: r.pick(['ACCEPT', 'COUNTER', 'REJECT', undefined, 'BOGUS']), points: r.pick([undefined, 0, 1, 2, 3, 99])}
  return {...base, id: r.pick(['1', '2', '3', 'x', '__proto__'])}
}

function checkInvariants(s, f, ids, w) {
  assert.deepStrictEqual(Object.keys(s.shares).sort(), [...ids].sort())
  for (const id of ids) assert.ok(Number.isInteger(s.shares[id]) && s.shares[id] >= f[id], `${id} share ${s.shares[id]} below floor ${f[id]}`)
  assert.equal(sum(Object.values(s.shares)), 100)
  for (const [id, rows] of Object.entries(s.proposals)) {
    assert.ok(ids.includes(id))
    assert.equal(new Set(rows.map(p => p.stage)).size, rows.length, 'two proposals in one stage for ' + id)
    for (const p of rows) { assert.equal(sum(Object.values(p.shares)), 100); for (const k of ids) assert.ok(Number.isInteger(p.shares[k]) && p.shares[k] >= f[k]) }
  }
  for (const [id, st] of Object.entries(s.statements)) { assert.ok(ids.includes(id)); assert.ok(statementWords(st) <= MAX_WORDS) }
  // Majority is recomputed independently from the recorded ballots.
  const total = sum(ids.map(id => w[id]))
  const winners = ids.filter(c => {
    const yes = ids.filter(id => s.votes[id] === c)
    return yes.length * 2 > ids.length && sum(yes.map(id => w[id])) * 2 > total
  })
  for (const id of Object.keys(s.votes)) assert.ok(ids.includes(id))
  if (s.passed) {
    assert.ok(winners.includes(s.passed), 'plan passed without strict majority in both chambers: ' + JSON.stringify(s.votes))
    assert.equal(sum(Object.values(s.next)), 100)
    for (const id of ids) assert.ok(s.next[id] >= f[id])
  } else assert.equal(winners.length, 0, 'strict two-chamber majority but no plan passed: ' + JSON.stringify(s.votes))
}

test('property: random operation sequences never violate council invariants', () => {
  const stats = {ops: 0, ok: 0, rejected: 0, passed: 0, sequences: 0, vote: 0, propose: 0, statement: 0}
  forAll('council', 2000, r => {
    const roster = randomRoster(r), ids = Object.keys(roster), f = floors(roster), w = Object.fromEntries(ids.map(id => [id, roster[id].weight]))
    const s = start(roster, EPOCH)
    stats.sequences++
    const voted = new Set()
    let passedWas = null, planWas = null
    const favorite = r.pick(ids)
    const n = r.int(10, 60)
    for (let i = 0; i < n; i++) {
      const late = i > n * 0.55
      const t = r.chance(0.05) ? r.int(0, 3599) : late ? r.int(2400, 3599) : r.int(0, 2399)
      const now = EPOCH * 3600 + t
      const actor = r.chance(0.05) ? 'outsider' : r.pick(ids)
      const op = late && r.chance(0.7) ? 'vote' : r.pick(['statement', 'statement', 'propose', 'propose', 'vote', 'request', 'respond', 'cancel'])
      const args = randomArgs(r, op, s, ids)
      if (op === 'vote' && r.chance(0.6) && s.proposals[favorite]) args.choice = favorite
      const before = JSON.stringify(s)
      const hadVote = Object.keys(s.votes).length > 0
      stats.ops++
      let threw = null
      try { apply(s, actor, op, args, now) } catch (e) { threw = e }
      if (threw) {
        assert.match(String(threw.code), /^E_/, `non-E_ error from ${op}: ${threw.stack}`)
        assert.equal(JSON.stringify(s), before, `failed ${op} changed the state`)
        stats.rejected++
      } else {
        stats.ok++
        if (op === 'vote') {
          stats.vote++
          assert.ok(!voted.has(actor), 'second ballot accepted for ' + actor)
          assert.equal(passedWas, null, 'vote accepted after a plan passed')
          voted.add(actor)
        }
        if (op === 'statement' || op === 'propose') {
          stats[op]++
          assert.ok(!hadVote, `${op} accepted after the ballot opened`)
        }
      }
      if (s.passed && passedWas === null) { passedWas = s.passed; planWas = JSON.stringify(s.next); stats.passed++ }
      if (passedWas !== null) { assert.equal(s.passed, passedWas); assert.equal(JSON.stringify(s.next), planWas) }
      checkInvariants(s, f, ids, w)
    }
    const closed = close(s)
    assert.equal(sum(Object.values(closed.shares)), 100)
    for (const id of ids) assert.ok(closed.shares[id] >= f[id])
  })
  // The generator must actually reach the interesting states, or the invariants above prove nothing.
  assert.ok(stats.passed > 100, 'too few sequences reached a passing plan: ' + JSON.stringify(stats))
  assert.ok(stats.rejected > 1000 && stats.vote > 1000 && stats.propose > 1000 && stats.statement > 1000, JSON.stringify(stats))
  console.log('# property-council ' + JSON.stringify(stats))
})
