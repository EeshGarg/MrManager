// Owner decision queue: request / list / resolve / withdraw, dedupe, ownership, expiry, audit, redaction. Injected clock via the sandbox.
import test from 'node:test'
import assert from 'node:assert/strict'
import {sandbox, T0} from './helpers/sandbox.mjs'
import {OPS} from '../lib/ops.mjs'

const wrap = (name, fn, opts) => test(name, async () => { const sb = await sandbox({tag: 'mr-dec-', ...opts}); try { await fn(sb) } finally { await sb.cleanup() } })
const audits = (core, op) => core.db.prepare('SELECT actor,detail FROM audit WHERE op=? ORDER BY seq').all(op)

wrap('request -> owner list -> resolve -> requester sees the outcome', async sb => {
  const core = sb.core(), a = sb.project(core, 'alpha')
  const r = a.call('decision_request', {title: 'Pick a database', detail: 'sqlite or files', options: ['sqlite', 'files'], urgency: 'high', blocks: ['storage work']})
  assert.equal(r.deduped, false)
  const l = sb.ownerCall(core, 'decision_list', {state: 'open'})
  assert.equal(l.count, 1)
  assert.equal(l.decisions[0].urgency, 'high')
  assert.deepEqual(l.decisions[0].blocks, ['storage work'])
  const res = sb.ownerCall(core, 'decision_resolve', {id: r.id, option: 2, note: 'files it is'})
  assert.equal(res.chosen_option, 'files')
  const mine = a.call('decision_list')
  assert.equal(mine.decisions[0].state, 'resolved')
  assert.equal(mine.decisions[0].chosen_option, 'files')
  assert.equal(mine.decisions[0].note, 'files it is')
  assert.equal(sb.ownerCall(core, 'decision_list', {state: 'open'}).count, 0)
  assert.equal(audits(core, 'decision.request').length, 1)
  assert.equal(audits(core, 'decision.resolve')[0].actor, 'owner')
})

wrap('identical open title from the same project is deduped; other projects are independent', async sb => {
  const core = sb.core(), a = sb.project(core, 'alpha'), b = sb.project(core, 'beta')
  const x = a.call('decision_request', {title: 'Ship it?'})
  const y = a.call('decision_request', {title: '  ship IT? '})
  assert.equal(y.id, x.id); assert.equal(y.deduped, true)
  assert.notEqual(b.call('decision_request', {title: 'Ship it?'}).id, x.id)
  assert.equal(sb.ownerCall(core, 'decision_list').count, 2)
  // once resolved, the same title may be asked again
  sb.ownerCall(core, 'decision_resolve', {id: x.id})
  assert.notEqual(a.call('decision_request', {title: 'Ship it?'}).id, x.id)
})

wrap('a project lists only its own decisions; others cannot resolve or withdraw them', async sb => {
  const core = sb.core(), a = sb.project(core, 'alpha'), b = sb.project(core, 'beta')
  const x = a.call('decision_request', {title: 'Private question'})
  assert.equal(b.call('decision_list').count, 0)
  assert.equal(b.code('decision_withdraw', {id: x.id}), 'E_NOT_FOUND')
  assert.equal(b.code('decision_resolve', {id: x.id}), 'E_FORBIDDEN')
  assert.equal(codeOfEnroll(sb, core), 'E_FORBIDDEN')
  assert.equal(a.call('decision_withdraw', {id: x.id}).state, 'withdrawn')
})

function codeOfEnroll(sb, core) { try { core.handle(sb.enroll, 'decision_list', {}); return null } catch (e) { return e.code } }

wrap('resolve validates option, state and existence', async sb => {
  const core = sb.core(), a = sb.project(core, 'alpha')
  const x = a.call('decision_request', {title: 'Q', options: ['a', 'b']})
  const code = args => { try { sb.ownerCall(core, 'decision_resolve', args); return null } catch (e) { return e.code } }
  assert.equal(code({id: x.id}), 'E_INVALID')
  assert.equal(code({id: x.id, option: 3}), 'E_INVALID')
  assert.equal(code({id: 9999, option: 1}), 'E_NOT_FOUND')
  assert.equal(code({id: x.id, option: 1}), null)
  assert.equal(code({id: x.id, option: 1}), 'E_CONFLICT')
  assert.equal(a.code('decision_withdraw', {id: x.id}), 'E_CONFLICT')
})

wrap('limits: title, options, urgency, empty title and per-project open cap', async sb => {
  const core = sb.core(), a = sb.project(core, 'alpha')
  assert.equal(a.code('decision_request', {title: 'x'.repeat(121)}), 'E_INVALID')
  assert.equal(a.code('decision_request', {title: '   '}), 'E_INVALID')
  assert.equal(a.code('decision_request', {title: 'ok', options: ['1', '2', '3', '4', '5', '6', '7']}), 'E_INVALID')
  assert.equal(a.code('decision_request', {title: 'ok', urgency: 'whenever'}), 'E_INVALID')
  assert.equal(a.code('decision_request', {title: 'ok', detail: 'd'.repeat(2001)}), 'E_INVALID')
  for (let i = 0; i < 25; i++) a.call('decision_request', {title: 'q' + i})
  assert.equal(a.code('decision_request', {title: 'one too many'}), 'E_CONFLICT')
})

wrap('expiry: open rows past expires_at read as expired and cannot be resolved', async sb => {
  const core = sb.core(), a = sb.project(core, 'alpha')
  const x = a.call('decision_request', {title: 'Timed', expires_at: T0 + 60})
  assert.equal(a.code('decision_request', {title: 'Past', expires_at: 1}), 'E_INVALID')
  assert.equal(sb.ownerCall(core, 'decision_list', {state: 'open'}).count, 1)
  sb.setClock(T0 + 120)
  assert.equal(sb.ownerCall(core, 'decision_list', {state: 'open'}).count, 0)
  assert.equal(sb.ownerCall(core, 'decision_list', {state: 'expired'}).decisions[0].id, x.id)
  assert.equal(a.call('decision_list').decisions[0].state, 'expired')
  assert.throws(() => sb.ownerCall(core, 'decision_resolve', {id: x.id}), e => e.code === 'E_CONFLICT')
})

wrap('a request needs a live (non-ended) session', async sb => {
  const core = sb.core(), a = sb.project(core, 'alpha')
  a.call('deregister', {session: 's-alpha'})
  assert.equal(a.code('decision_request', {title: 'Nobody home'}), 'E_FORBIDDEN')
})

wrap('owner list orders by urgency (restricted disclosure)', async sb => {
  const core = sb.core(), a = sb.project(core, 'alpha')
  a.call('decision_request', {title: 'low one', urgency: 'low'})
  a.call('decision_request', {title: 'blocker', urgency: 'blocking'})
  assert.deepEqual(sb.ownerCall(core, 'decision_list', {state: 'open'}).decisions.map(d => d.urgency), ['blocking', 'low'])
}, {disclosure: 'restricted'})

test('decision ops are registered, owner ops stay off MCP', () => {
  for (const op of ['decision_request', 'decision_list', 'decision_resolve', 'decision_withdraw', 'briefing_now']) assert.ok(OPS[op], op)
  assert.equal(OPS.decision_resolve.auth, 'owner')
  assert.equal(OPS.briefing_now.auth, 'owner')
})
