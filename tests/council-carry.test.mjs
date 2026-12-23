import test from 'node:test'
import assert from 'node:assert/strict'
import {start, close, reroster, apply, adaptCarry, baseline, floors} from '../council.mjs'

const R = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Array.isArray(v) ? {weight: v[0], floor: v[1]} : {weight: v, floor: 0}]))
const sum = o => Object.values(o).reduce((a, b) => a + b, 0)
function valid(roster, s) {
  const f = floors(roster)
  assert.deepEqual(Object.keys(s).sort(), Object.keys(roster).sort())
  assert.equal(sum(s), 100)
  for (const id of Object.keys(roster)) { assert.ok(Number.isInteger(s[id])); assert.ok(s[id] >= f[id], id + ' below floor') }
}
const carryOf = (roster, shares) => ({roster, shares})

test('identical roster carries unchanged', () => {
  const r = R({a: 1, b: 1, c: 1}), s = start(r, 1, carryOf(r, {a: 60, b: 25, c: 15}))
  assert.equal(s.source, 'carried')
  assert.deepEqual(s.shares, {a: 60, b: 25, c: 15})
  assert.deepEqual(s.adaptation, {left: [], joined: [], moved: 0})
})
test('join: newcomer gets its baseline, donors give proportionally', () => {
  const old = R({a: 1, b: 1}), s = start(R({a: 1, b: 1, c: 1, d: 1}), 1, carryOf(old, {a: 80, b: 20}))
  valid(s.roster, s.shares)
  assert.equal(s.source, 'carried:adapted')
  assert.equal(s.shares.c, 25); assert.equal(s.shares.d, 25)
  assert.deepEqual(s.shares, {a: 40, b: 10, c: 25, d: 25}) // a and b each give half of their share
  assert.deepEqual(s.adaptation, {left: [], joined: ['c', 'd'], moved: 50})
})
test('leave: points go to remaining projects proportionally', () => {
  const old = R({a: 1, b: 1, c: 1}), s = start(R({a: 1, b: 1}), 1, carryOf(old, {a: 50, b: 30, c: 20}))
  assert.deepEqual(s.shares, {a: 63, b: 37}) // 20*50/80=12.5, 20*30/80=7.5 -> tie on remainder .5: a gets the extra by id
  assert.equal(s.source, 'carried:adapted')
  assert.deepEqual(s.adaptation, {left: ['c'], joined: [], moved: 20})
})
test('join and leave together', () => {
  const old = R({a: 1, b: 1, c: 1}), roster = R({a: 1, b: 1, d: 2})
  const s = start(roster, 1, carryOf(old, {a: 50, b: 30, c: 20}))
  valid(roster, s.shares)
  assert.equal(s.shares.d, 50)
  assert.deepEqual(s.adaptation.left, ['c']); assert.deepEqual(s.adaptation.joined, ['d'])
})
test('tight floors: join squeezes donors exactly to their floors; never below', () => {
  const old = R({a: [1, 0], b: [1, 0]}), roster = R({a: [1, 50], b: [1, 50], c: [1, 0]})
  // floors cap at baseline 34/33, newcomer c baseline 33: donors fall to exactly 34/33
  const s = start(roster, 1, carryOf(old, {a: 50, b: 50}))
  assert.deepEqual(s.shares, baseline(roster))
  valid(roster, s.shares)
  // Because floors are capped at baseline, the sum of floors never exceeds 100, so 'baseline:conflict' is a defensive
  // fallback only; every reachable case is satisfiable.
})
test('weight change keeps a still-valid plan; raised floors adapt minimally', () => {
  const old = R({a: 1, b: 1}), plan = {a: 70, b: 30}
  const w = start(R({a: 3, b: 1}), 1, carryOf(old, plan))
  assert.deepEqual(w.shares, plan); assert.equal(w.source, 'carried'); assert.equal(w.adaptation.moved, 0)
  const f = start(R({a: [1, 0], b: [1, 40]}), 1, carryOf(old, plan))
  assert.deepEqual(f.shares, {a: 60, b: 40}); assert.equal(f.source, 'carried:adapted'); assert.equal(f.adaptation.moved, 10)
})
test('no surviving project resets to baseline', () => {
  const s = start(R({x: 1, y: 1}), 1, carryOf(R({a: 1, b: 1}), {a: 50, b: 50}))
  assert.equal(s.source, 'baseline'); assert.deepEqual(s.shares, {x: 50, y: 50})
})
test('malformed carry is ignored', () => {
  const r = R({a: 1, b: 1})
  for (const c of [{roster: R({a: 1}), shares: {a: 99}}, {roster: R({a: 1, z: 1}), shares: {a: 1.5, z: 98.5}}, {roster: r, shares: null}])
    assert.equal(start(r, 1, c).source, 'baseline')
})
test('deterministic regardless of key order', () => {
  const old = R({a: 1, b: 1, c: 1}), plan = {a: 41, b: 33, c: 26}
  const x = adaptCarry(R({d: 1, a: 1, b: 1}), carryOf(old, plan))
  const y = adaptCarry(R({b: 1, a: 1, d: 1}), carryOf(R({c: 1, b: 1, a: 1}), {c: 26, b: 33, a: 41}))
  assert.deepEqual(x, y)
  assert.deepEqual(adaptCarry(R({d: 1, a: 1, b: 1}), carryOf(old, plan)), x)
})
test('property: 500 random rosters and plans always yield valid shares', () => {
  let seed = 12345
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
  const names = Array.from({length: 12}, (_, i) => 'p' + i)
  const pick = () => { const n = 1 + rnd(8), o = {}; for (let i = 0; i < n; i++) { const id = names[rnd(names.length)]; o[id] = {weight: 1 + rnd(10), floor: rnd(3) ? 0 : rnd(40)} } return o }
  for (let i = 0; i < 500; i++) {
    const a = pick(), b = pick(), ids = Object.keys(a)
    // random plan summing to 100 over a's ids
    const plan = Object.fromEntries(ids.map(id => [id, 0]))
    for (let k = 0; k < 100; k++) plan[ids[rnd(ids.length)]]++
    const s = start(b, 5, carryOf(a, plan))
    valid(b, s.shares)
    assert.ok(['carried', 'carried:adapted', 'baseline', 'baseline:conflict'].includes(s.source))
    assert.deepEqual(s.shares, start(b, 5, carryOf(a, plan)).shares)
    assert.ok(s.adaptation.moved >= 0)
  }
})
test('reroster before freeze adapts the carry; frozen keeps state', () => {
  const old = R({a: 1, b: 1}), carry = carryOf(old, {a: 80, b: 20})
  let s = start(old, 7, carry)
  assert.deepEqual(s.shares, {a: 80, b: 20})
  s = reroster(s, R({a: 1, b: 1, c: 1, d: 1}), carry)
  assert.deepEqual(s.shares, {a: 40, b: 10, c: 25, d: 25}); assert.equal(s.source, 'carried:adapted')
  const z = reroster(s, R({a: 1, b: 1}), carry)
  assert.deepEqual(z.shares, {a: 80, b: 20}); assert.equal(z.source, 'carried')
  apply(s, 'a', 'propose', {epoch: 7, shares: {a: 25, b: 25, c: 25, d: 25}, reason: 'go'}, 7 * 3600 + 5)
  assert.equal(reroster(s, R({a: 1, b: 1}), carry), s)
  assert.equal(close(start(R({a: 1}), 1, carry)).shares.a, 100)
})
