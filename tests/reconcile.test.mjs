import {test} from 'node:test'
import assert from 'node:assert/strict'
import {reconcile, healthReport, measured, CODES} from '../lib/reconcile.mjs'
import {sanitize} from '../lib/channel.mjs'

const NOW = 1_000_000
const P = (id, extra = {}) => ({id, status: 'APPROVED', last_active: null, ...extra})
const S = (project, seen, extra = {}) => ({project, id: 's-' + project + seen, pool: 'claude', client: 'cli', seen, ended: null, ...extra})
const run = o => reconcile({now: NOW, projects: [], sessions: [], keepers: [], councils: {}, events: [], workloads: [], ...o})
const codes = (r, id) => r.discrepancies.filter(d => d.project === id).map(d => d.code)
const fresh = {t: NOW - 60}

test('ACTIVE_WITHOUT_SESSION', () => {
  const r = run({projects: [P('a', {last_active: NOW - 100})]})
  assert.ok(codes(r, 'a').includes('ACTIVE_WITHOUT_SESSION'))
  assert.ok(!codes(run({projects: [P('a', {last_active: NOW - 100})], sessions: [S('a', NOW - 10)]}), 'a').includes('ACTIVE_WITHOUT_SESSION'))
})
test('SESSION_WITHOUT_SEAT', () => {
  const r = run({projects: [P('a')], sessions: [S('a', NOW - 10)]})
  assert.ok(codes(r, 'a').includes('SESSION_WITHOUT_SEAT'))
  const ok = run({projects: [P('a')], sessions: [S('a', NOW - 10)], councils: {claude: {roster: {a: {}}}}})
  assert.ok(!codes(ok, 'a').includes('SESSION_WITHOUT_SEAT'))
})
test('SEAT_WITHOUT_SESSION', () => {
  const r = run({projects: [P('a')], councils: {claude: {roster: {a: {}}}}})
  assert.ok(codes(r, 'a').includes('SEAT_WITHOUT_SESSION'))
  assert.equal(r.projects[0].council_seated, true)
})
test('STALE_SESSION', () => {
  const r = run({projects: [P('a')], sessions: [S('a', NOW - 5000)]})
  assert.ok(codes(r, 'a').includes('STALE_SESSION'))
  assert.equal(r.projects[0].ai_session_active, false)
  assert.ok(!codes(run({projects: [P('a')], sessions: [S('a', NOW - 5000, {ended: NOW - 4000})]}), 'a').includes('STALE_SESSION'))
})
test('NO_PRODUCTIVITY_REPORTS', () => {
  assert.ok(codes(run({projects: [P('a')]}), 'a').includes('NO_PRODUCTIVITY_REPORTS'))
  const r = run({projects: [P('a')], events: [{project: 'a', t: NOW - 3600}]})
  assert.ok(!codes(r, 'a').includes('NO_PRODUCTIVITY_REPORTS'))
  assert.equal(r.projects[0].productivity_reporting, true)
  assert.equal(r.projects[0].workload_executing, false) // older than 15 min
})
test('KEEPER_ONLY: keeper alive is never an active AI session, workload or seat', () => {
  const r = run({projects: [P('a', {last_active: NOW - 10})], keepers: [{project: 'a', seen: NOW - 5}], sessions: [S('a', NOW - 5, {client: 'mrm-keeper'})]})
  const p = r.projects[0]
  assert.equal(p.keeper_reachable, true)
  assert.equal(p.ai_session_active, false)
  assert.equal(p.workload_executing, false)
  assert.equal(p.council_seated, false)
  assert.ok(codes(r, 'a').includes('KEEPER_ONLY'))
  assert.ok(codes(r, 'a').includes('ACTIVE_WITHOUT_SESSION'))
})
test('workload via lease or recent event', () => {
  assert.equal(run({projects: [P('a')], workloads: [{project: 'a', active: true}]}).projects[0].workload_executing, true)
  assert.equal(run({projects: [P('a')], workloads: [{project: 'a', active: true, expires: NOW - 1}]}).projects[0].workload_executing, false)
  assert.equal(run({projects: [P('a')], events: [{project: 'a', t: NOW - 600}]}).projects[0].workload_executing, true)
})
test('unapproved project gets no SESSION_WITHOUT_SEAT / NO_PRODUCTIVITY', () => {
  const r = run({projects: [P('a', {status: 'PENDING'})], sessions: [S('a', NOW - 5)]})
  assert.deepEqual(codes(r, 'a'), [])
})
test('deterministic ordering regardless of input order', () => {
  const input = {projects: [P('c', {last_active: NOW}), P('a', {last_active: NOW}), P('b')], keepers: [{project: 'b', seen: NOW}]}
  const rev = {projects: [...input.projects].reverse(), keepers: input.keepers}
  assert.deepEqual(run(input), run(rev))
  assert.deepEqual(run(input).projects.map(p => p.project), ['a', 'b', 'c'])
  const d = run(input).discrepancies
  assert.deepEqual(d, [...d].sort((x, y) => x.project.localeCompare(y.project) || CODES.indexOf(x.code) - CODES.indexOf(y.code)))
  const h = () => healthReport({reconciliation: run(input), usage: {windows: {seven_day: {used: 1, state: 'ok', elapsed: 2}, five_hour: {used: 5.4, state: 'ok', elapsed: 12.9}}}})
  assert.equal(h().markdown, h().markdown)
  assert.ok(h().markdown.indexOf('five_hour') < h().markdown.indexOf('seven_day'))
})
test('measured: unknown is unavailable, real zero stays 0', () => {
  assert.deepEqual(measured(0, 'unknown'), {value: null, state: 'unavailable'})
  assert.deepEqual(measured(0, 'stale'), {value: null, state: 'unavailable'})
  assert.deepEqual(measured(undefined), {value: null, state: 'unavailable'})
  assert.deepEqual(measured(0, 'ok'), {value: 0, state: 'ok'})
})
test('health report: unknown never rendered as 0, actual zeros shown as 0, sanitize passes', () => {
  const rec = run({projects: [P('a'), P('b')]})
  const rep = healthReport({reconciliation: rec,
    usage: {windows: {five_hour: {used: 0, state: 'unknown', elapsed: 12.9}, seven_day: {used: 0, state: 'ok', elapsed: 3}}},
    councils: {convened: 3, proposals: 0, votes: 0, transfers: 0}, leases: {active: undefined}})
  const md = rep.markdown
  assert.match(md, /- five_hour: used unavailable, elapsed 12\.9%/)
  assert.match(md, /- seven_day: used 0%, elapsed 3%/)
  assert.match(md, /- proposals: 0\n/); assert.match(md, /- votes: 0\n/); assert.match(md, /- transfers: 0\n/)
  assert.match(md, /- active: unavailable/)
  assert.equal(rep.json.usage[0].used.value, null)
  assert.equal(rep.json.council.proposals.value, 0)
  assert.equal(sanitize(md).ok, true)
  assert.match(md, /- approved: 2/)
})
