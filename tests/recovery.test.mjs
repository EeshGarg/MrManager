// Provider exhaustion / recovery state machine. Sandbox only: temp MR_ROOT, fake clock file, no model calls.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, readdirSync, existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {sandbox} from './helpers/sandbox.mjs'
import {stepProviderState} from '../lib/daemon.mjs'

const wrap = (name, fn) => test(name, async () => { const sb = await sandbox({tag: 'mr-rec-'}); try { await fn(sb) } finally { await sb.cleanup() } })
const win = (t, used, resetIn) => ({used_percentage: used, captured_at: t, resets_at: t + resetIn})
const cache = (sb, t, five, seven = 10) => sb.writeClaudeCache({windows: {five_hour: win(t, five, 3 * 3600), seven_day: win(t, seven, 100 * 3600)}})
const state = (sb, core) => core.handle(sb.owner, 'status', {}).telemetry.claude.provider_state
const notices = sb => { const d = join(sb.root, 'rapid fire', 'mrm'); return existsSync(d) ? readdirSync(d).filter(f => f.includes('provider-recovery') || readFileSync(join(d, f), 'utf8').includes('kind: provider-recovery')) : [] }

wrap('unknown telemetry stays unknown; fresh reading makes available', async sb => {
  const core = sb.core()
  sb.setClock(sb.T0 + 10)
  core.tick()
  assert.equal(state(sb, core).state, 'unknown')
  cache(sb, sb.T0 + 10, 20)
  core.tick()
  assert.equal(state(sb, core).state, 'available')
  sb.setClock(sb.T0 + 10 + 600)   // reading is now stale: back to unknown, never zero/available by inference
  core.tick()
  assert.equal(state(sb, core).state, 'unknown')
})

wrap('exhaustion detected, no recovery from the clock alone, recovery on fresh reading, single notice', async sb => {
  mkdirSync(join(sb.root, 'rapid fire'), {recursive: true})
  const core = sb.core()
  const a = sb.project(core, 'app1')
  a.call('work_enqueue', {repo_ref: 'r', objective: 'SECRET objective text', required_capability: 'model:any', priority: 1, classification: 'L1'})
  a.call('work_enqueue', {repo_ref: 'r', objective: 'det', required_capability: 'deterministic', priority: 2, classification: 'L1'})
  let t = sb.T0 + 10
  sb.setClock(t); cache(sb, t, 40); core.tick()
  assert.equal(state(sb, core).state, 'available')
  t += 60; sb.setClock(t); cache(sb, t, 99.6); core.tick()
  let s = state(sb, core)
  assert.equal(s.state, 'exhausted'); assert.equal(s.since, t); assert.equal(s.evidence.windows[0].window, 'five_hour')
  assert.equal(core.handle(sb.owner, 'utilization', {}).pools.claude.provider_state.state, 'exhausted')
  // exhausted: model work is not claimed unless the caller says otherwise; deterministic stays claimable
  const claim = a.call('work_claim', {session: 's-app1', capabilities: ['model:any', 'deterministic'], max_classification: 'L1'})
  assert.equal(claim.item.required_capability, 'deterministic')
  // reset passes on the clock but telemetry is stale -> recovering, not available
  t += 4 * 3600; sb.setClock(t); core.tick()
  assert.equal(state(sb, core).state, 'recovering')
  t += 600; sb.setClock(t); core.tick()
  assert.equal(state(sb, core).state, 'recovering')
  assert.equal(notices(sb).length, 0)
  // a fresh reading confirms
  cache(sb, t, 5); core.tick()
  assert.equal(state(sb, core).state, 'available')
  assert.equal(notices(sb).length, 1)
  const body = readFileSync(join(sb.root, 'rapid fire', 'mrm', notices(sb)[0]), 'utf8')
  assert.match(body, /app1|[0-9a-f]/); assert.doesNotMatch(body, /SECRET/)
  assert.match(body, /2 resumable items/)
  // later ticks never notify again
  t += 60; sb.setClock(t); cache(sb, t, 6); core.tick(); core.tick()
  assert.equal(notices(sb).length, 1)
})

test('state machine: used drop recovers only with fresh reading; limited status exhausts; stale never changes exhausted', () => {
  const w = (used, at, reset, st = 'current') => ({five_hour: {used, at, reset, state: st}})
  let s = stepProviderState(null, {windows: w(10, 100, 9000), status: 'limited'}, 100)
  assert.equal(s.state, 'exhausted'); assert.equal(s.evidence.reason, 'provider_status_limited')
  s = stepProviderState(s, {windows: w(10, 110, 9000), status: 'completed'}, 110)
  assert.equal(s.state, 'recovering')
  assert.equal(stepProviderState(s, {windows: w(10, 100, 9000, 'stale'), status: 'completed'}, 700).state, 'recovering')
  assert.equal(stepProviderState(s, {windows: w(10, 120, 9000), status: 'completed'}, 120).state, 'available')
  const ex = stepProviderState(null, {windows: w(99.7, 100, 9000)}, 100)
  assert.equal(stepProviderState(ex, {windows: w(99.7, 100, 9000, 'stale')}, 700).state, 'exhausted')
  assert.equal(stepProviderState(ex, {windows: {five_hour: {state: 'unknown'}}}, 700).state, 'exhausted')
})
