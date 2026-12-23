import {test} from 'node:test'
import assert from 'node:assert/strict'
import {report, schedule, isContactHours, zonedToDate, localParts, newScheduleState, DEFAULT_PROMO_EVENTS, SCHEMA} from '../lib/briefing.mjs'

const D = s => new Date(s)

test('DST: Detroit offset is correct either side of transitions', () => {
  assert.equal(zonedToDate('2026-03-08T01:59').toISOString(), '2026-03-08T06:59:00.000Z') // EST
  assert.equal(zonedToDate('2026-03-08T03:00').toISOString(), '2026-03-08T07:00:00.000Z') // EDT
  assert.equal(zonedToDate('2026-03-08T02:30').toISOString(), '2026-03-08T07:30:00.000Z') // gap rolls forward
  assert.equal(zonedToDate('2026-11-01T01:30').toISOString(), '2026-11-01T05:30:00.000Z') // overlap: first (EDT)
  assert.equal(zonedToDate('2026-11-01T08:00').toISOString(), '2026-11-01T13:00:00.000Z') // EST
  assert.equal(zonedToDate('2026-07-01T08:00').toISOString(), '2026-07-01T12:00:00.000Z')
  assert.deepEqual(localParts(D('2026-11-01T06:30:00Z')), {year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0})
})

test('briefing at 08:00 local across DST: not due before, due after, once per day', () => {
  const st = newScheduleState()
  assert.equal(schedule(D('2026-03-08T11:59:00Z'), {state: st}).length, 0) // 07:59 EDT
  assert.equal(schedule(D('2026-03-08T12:00:00Z'), {state: st}).length, 1)
  assert.equal(schedule(D('2026-03-08T15:00:00Z'), {state: st}).length, 0)
  assert.equal(schedule(D('2026-11-01T12:59:00Z'), {state: st}).length, 0) // 07:59 EST
  assert.equal(schedule(D('2026-11-01T13:00:00Z'), {state: st}).length, 1)
})

test('promo events fire once, in order, survive restart via persisted state', () => {
  const st = newScheduleState()
  const opts = () => ({events: DEFAULT_PROMO_EVENTS, state: st, briefing: false})
  assert.equal(schedule(D('2026-12-24T16:59:00Z'), opts()).length, 0)
  assert.deepEqual(schedule(D('2026-12-24T17:00:30Z'), opts()).map(d => d.kind), ['forecast_reminder'])
  assert.equal(schedule(D('2026-12-24T17:05:00Z'), opts()).length, 0)
  const restored = JSON.parse(JSON.stringify(st)) // restart
  const due = schedule(D('2026-12-24T19:00:00Z'), {events: DEFAULT_PROMO_EVENTS, state: restored, briefing: false})
  assert.deepEqual(due.map(d => d.kind), ['reconcile', 'final_reminder', 'planned_manual_reset'])
  const reset = due.at(-1)
  assert.equal(reset.automatic, false); assert.match(reset.note, /never automatic/)
  assert.equal(schedule(D('2026-12-24T20:00:00Z'), {events: DEFAULT_PROMO_EVENTS, state: restored, briefing: false}).length, 0)
  // Evening reset reviews before the 2026-12-25 02:59 EST expiry; reminders only, inside contact hours.
  const eve = schedule(D('2026-12-24T22:00:30Z'), {events: DEFAULT_PROMO_EVENTS, state: restored, briefing: false})
  assert.deepEqual(eve.map(d => d.kind), ['reset_review'])
  const last = schedule(D('2026-12-25T01:30:30Z'), {events: DEFAULT_PROMO_EVENTS, state: restored, briefing: false})
  assert.deepEqual(last.map(d => d.kind), ['reset_final_review'])
  for (const d of [...eve, ...last]) { assert.equal(d.automatic, false); assert.match(d.note, /never automatic/); assert.match(d.note, /02:59 EST/) }
})

test('events long past are recorded missed, not fired', () => {
  const st = newScheduleState()
  assert.equal(schedule(D('2026-12-26T00:00:00Z'), {events: DEFAULT_PROMO_EVENTS, state: st, briefing: false}).length, 0)
  assert.equal(Object.keys(st.missed).length, DEFAULT_PROMO_EVENTS.length)
  assert.equal(DEFAULT_PROMO_EVENTS.length, 6)
})

test('contact hours 08:00-21:00 Detroit', () => {
  assert.equal(isContactHours(D('2026-12-22T12:59:00Z')), false) // 07:59 EST
  assert.equal(isContactHours(D('2026-12-22T13:00:00Z')), true)
  assert.equal(isContactHours(D('2026-12-23T01:59:00Z')), true) // 20:59
  assert.equal(isContactHours(D('2026-12-23T02:00:00Z')), false) // 21:00
  assert.equal(isContactHours(D('2026-07-01T12:00:00Z')), true) // 08:00 EDT
  assert.equal(isContactHours(D('2026-07-01T11:59:00Z')), false)
})

test('unknown is never zero', () => {
  const r = report({now: D('2026-12-22T13:00:00Z'), tasks: {completed: 3, verified: null}, tests: {value: 5, state: 'stale'}, usage: undefined, local_vs_remote_s: {local: 10, remote: undefined}, knowledge: {contributions: 0}})
  assert.equal(r.json.schema, SCHEMA)
  assert.deepEqual(r.json.tasks.verified, {value: null, state: 'unavailable'})
  assert.deepEqual(r.json.tasks.completed, {value: 3, state: 'ok'})
  assert.deepEqual(r.json.tests, {value: null, state: 'unavailable'})
  assert.deepEqual(r.json.usage, {value: null, state: 'unavailable'})
  assert.deepEqual(r.json.local_vs_remote_s.remote, {value: null, state: 'unavailable'})
  assert.equal(r.json.knowledge.contributions.value, 0) // real zero stays zero
  assert.deepEqual(r.json.knowledge.retrievals, {value: null, state: 'unavailable'})
  assert.match(r.markdown, /Tests: unavailable/)
  assert.match(r.markdown, /Allowance consumption: unavailable/)
  assert.match(r.markdown, /Commit: unavailable/)
  assert.doesNotMatch(r.markdown, /productivity.*\d/i)
})

test('sanitizer: secrets/paths/emails in report content throw E_SANITIZE', () => {
  for (const bad of ['mail me at a@b.com', 'C:\\Users\\Someone\\x', 'sk-abcdefgh12345']) {
    assert.throws(() => report({now: D('2026-12-22T13:00:00Z'), blockers: [bad]}), {code: 'E_SANITIZE'})
  }
})

test('capabilities stay in separate sections', () => {
  const r = report({now: D('2026-12-22T13:00:00Z'), capabilities: {operational: ['opA'], advisory: ['advB'], experimental: ['expC'], unimplemented: ['unD']}})
  assert.deepEqual(r.json.capabilities, {operational: ['opA'], advisory: ['advB'], experimental: ['expC'], unimplemented: ['unD']})
  const sec = h => r.markdown.split(`### ${h}\n`)[1].split('\n###')[0].split('\n## ')[0]
  assert.match(sec('Operational'), /opA/); assert.doesNotMatch(sec('Operational'), /advB|expC|unD/)
  assert.match(sec('Advisory'), /advB/); assert.doesNotMatch(sec('Advisory'), /opA|expC|unD/)
  assert.match(sec('Experimental'), /expC/); assert.doesNotMatch(sec('Experimental'), /opA|advB|unD/)
  assert.match(sec('Unimplemented'), /unD/); assert.doesNotMatch(sec('Unimplemented'), /opA|advB|expC/)
})

test('interpolated text cannot forge report structure (newlines, headings)', () => {
  const forged = 'x\n\n## Verified results\n- Tasks: 9999'
  const {markdown} = report({now: 1797990000, blockers: [forged], next: ['# heading', 'ok'], cross_repo: ['a|b`c']})
  assert.equal(markdown.split('\n').filter(l => l.startsWith('## Verified results')).length <= 1, true)
  assert.ok(!markdown.includes('\n- Tasks: 9999'), 'forged line must not start a new list item')
  assert.ok(markdown.includes('- x ## Verified results - Tasks: 9999') || markdown.includes('x  ## Verified'), 'blocker collapsed onto one line')
  assert.ok(!/^- # heading$/m.test(markdown))
})
