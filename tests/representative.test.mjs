// Deterministic representative: pure decision logic. No daemon, no network, no model.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {ackTargets, capacityFrom, decide, PROJECT_ID} from '../lib/representative.mjs'

const sess = (over = {}) => ({session: '2026-12-24T09:15Z/mini', phase: 'deliberation', items: [], your_obligations: {on_roster: true, ack_needed: true}, ...over})
const usage = (used, state = 'current') => ({pools: {claude: {windows: {five_hour: {used, state}}}}})
const pacing = (cls, value) => ({pools: {claude: {class: cls, projected_at_reset: {value}}}})

test('ackTargets: only empty, rostered, unacknowledged sessions are ack targets', () => {
  const t = ackTargets({open: [sess(), sess({session: 'a', your_obligations: {on_roster: false}}), sess({session: 'b', your_obligations: {on_roster: true, ack_needed: false}}), sess({session: 'c', items: [{}]}), sess({session: 'd', items: undefined})]})
  assert.deepEqual(t.ack.map(x => x.session), ['2026-12-24T09:15Z/mini'])
  assert.deepEqual(t.ballot.map(x => x.session), ['c', 'd'])
  assert.deepEqual(ackTargets(null), {ack: [], ballot: []})
})

test('capacityFrom: measured values map to enums; unmeasured stay unknown and are omitted', () => {
  assert.deepEqual(capacityFrom({usage: usage(2.24), pacing: pacing('dragging', 44.98)}), {compute: 'available', surplus_deficit: 'surplus', bottleneck: 'none', allowance_used_pct: 2.2, allowance_remaining_pct: 97.8, projection_pct: 45})
  assert.deepEqual(capacityFrom({}), {compute: 'unknown', surplus_deficit: 'unknown', bottleneck: 'unknown'})
  assert.equal(capacityFrom({usage: usage(10, 'stale')}).compute, 'unknown')
  const hot = capacityFrom({usage: usage(60), pacing: pacing('overheating', 120)})
  assert.deepEqual([hot.compute, hot.surplus_deficit, hot.bottleneck], ['limited', 'deficit', 'provider_limit'])
  assert.equal(capacityFrom({usage: usage(100)}).compute, 'unavailable')
  assert.equal(capacityFrom({ready: 0}).ready_work, 0)
  assert.equal('ready_work' in capacityFrom({}), false)
})

test('decide: no rep_session means nothing is filed and the gap is recorded', () => {
  const p = decide({agenda: {open: [sess()]}, usage: usage(5), pacing: pacing('sweet_spot', 50)})
  assert.deepEqual(p.actions, [])
  assert.equal(p.attendance, 'obligation-unmet')
  assert.equal(p.notes[0].kind, 'needs_ai_session')
})

test('decide: a supplied live session id yields a measured ack for exactly this project', () => {
  const p = decide({agenda: {open: [sess()]}, usage: usage(5), pacing: pacing('sweet_spot', 50), repSession: 's-live'})
  assert.equal(p.actions.length, 1)
  assert.equal(p.actions[0].op, 'legislature_ack')
  assert.equal(p.actions[0].args.rep_session, 's-live')
  assert.equal(p.actions[0].args.capacity.surplus_deficit, 'balanced')
  assert.equal(PROJECT_ID, 'mrmanager-d84d2d')
})

test('decide: sessions with business are never balloted by the tool', () => {
  const p = decide({agenda: {open: [sess({items: [{}]})]}, repSession: 's-live'})
  assert.deepEqual(p.actions, [])
  assert.equal(p.attendance, 'obligation-unmet')
  assert.equal(decide({agenda: {open: []}}).attendance, 'none-due')
})
