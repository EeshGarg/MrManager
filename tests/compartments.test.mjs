// Knowledge authorization doctrine: read-only is an operation permission, not a classification clearance.
// Restricted projects (the default) are invisible to other projects: opaque pseudonyms only, no paths/names/text, uniform errors.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {OPS} from '../lib/ops.mjs'
import {PSEUDO} from '../lib/compartments.mjs'
import {sandbox} from './helpers/sandbox.mjs'

const SECRET_TEXT = 'ZEBRA-CLASSIFIED-STATEMENT'

async function world() {
  const sb = await sandbox({tag: 'mr-comp-', disclosure: 'restricted'})
  const d = await sb.startDaemon()
  const reg = async name => {
    const dir = sb.repo(name)
    const r = await d.api(sb.enroll, 'register', {root: dir, worktree: dir, provider: 'claude', session: 's-' + name})
    assert.equal(r.ok, true, JSON.stringify(r.json))
    return {name, dir, id: r.data.project, key: r.data.key, call: (op, a = {}) => d.api(r.data.key, op, a)}
  }
  const alpha = await reg('quokkasecret'), beta = await reg('plainbeta'), gamma = await reg('openpub')
  assert.equal((await d.api(sb.owner, 'project_disclosure', {project: gamma.id, disclosure: 'public'})).ok, true)
  const E = sb.epoch(0)
  await alpha.call('statement', {epoch: E, task: SECRET_TEXT})
  await alpha.call('checkpoint', {label: 'alphacp', summary: 'alpha private checkpoint ' + SECRET_TEXT})
  await alpha.call('work_enqueue', {repo_ref: 'x', objective: SECRET_TEXT, priority: 2}).catch(() => {})
  return {sb, d, alpha, beta, gamma, E}
}
const leaks = (text, alpha) => [alpha.id, alpha.dir, alpha.dir.replace(/\\/g, '/'), alpha.dir.replace(/\\/g, '\\\\'), 'quokkasecret', SECRET_TEXT].filter(s => text.toLowerCase().includes(s.toLowerCase()))

test('default is restricted; owner sees real ids and the disclosure level', async () => {
  const w = await world()
  try {
    const p = (await w.d.api(w.sb.owner, 'projects')).data.projects
    assert.equal(p.find(x => x.id === w.alpha.id).disclosure, 'restricted')
    assert.equal(p.find(x => x.id === w.gamma.id).disclosure, 'public')
    const rec = await w.d.api(w.sb.owner, 'reconcile')
    assert.ok(JSON.stringify(rec.data).includes(w.alpha.id), 'owner is not pseudonymized')
    const cap = await w.d.api(w.sb.owner, 'briefing')
    assert.equal(cap.ok, true)
  } finally { await w.sb.cleanup() }
})

test('no op leaks a restricted project to another project, the enrollment token or anonymous callers', async () => {
  const w = await world()
  try {
    const names = Object.keys(OPS).filter(n => OPS[n].auth !== 'owner' && n !== 'register' && n !== 'shutdown')
    for (const [who, token] of [['beta', w.beta.key], ['enroll', w.sb.enroll], ['gamma', w.gamma.key]]) {
      for (const op of names) {
        const r = await w.d.api(token, op, {})
        assert.deepEqual(leaks(r.json ? JSON.stringify(r.json) : '', w.alpha), [], `${op} as ${who} leaked`)
      }
    }
    // with arguments that name the restricted project directly
    for (const probe of [['request', {epoch: w.E, from: w.alpha.id, points: 1}], ['vote', {epoch: w.E, choice: w.alpha.id}], ['propose', {epoch: w.E, shares: {[w.alpha.id]: 100}, reason: 'x'}]]) {
      const r = await w.d.api(w.beta.key, probe[0], probe[1])
      assert.deepEqual(leaks(JSON.stringify(r.json), w.alpha), [], probe[0])
    }
    // a public project stays discoverable
    const c = await w.d.api(w.beta.key, 'council')
    assert.ok(JSON.stringify(c.data).includes(w.gamma.id), 'public project visible by real id')
    assert.ok(JSON.stringify(c.data).includes(w.beta.id), 'own id visible')
    // the leak scan is not vacuous: alpha sees its own data in its own view
    assert.ok(JSON.stringify((await w.alpha.call('council')).data).includes(SECRET_TEXT))
  } finally { await w.sb.cleanup() }
})

test('pseudonyms are opaque, stable across ops and calls, counts stay correct, statement text is withheld', async () => {
  const w = await world()
  try {
    const c1 = (await w.beta.call('council')).data, c2 = (await w.beta.call('council')).data
    const ids = Object.keys(c1.roster)
    assert.equal(ids.length, 3, 'counts remain correct')
    const pseudo = ids.filter(i => PSEUDO.test(i))
    assert.equal(pseudo.length, 1)
    assert.deepEqual(Object.keys(c2.roster).sort(), ids.sort(), 'stable across calls')
    assert.ok(!(c1.roster[pseudo[0]] === undefined))
    assert.ok(c1.statements[pseudo[0]], 'statement exists as a structural fact')
    assert.equal(c1.statements[pseudo[0]].task, undefined, 'statement text withheld')
    const st = (await w.beta.call('status')).data
    assert.ok(st.councils.claude.roster.includes(pseudo[0]), 'same pseudonym in status')
    const rec = (await w.beta.call('reconcile')).data
    assert.equal(rec.total, 3)
    assert.ok(rec.projects.some(p => p.project === pseudo[0]))
    // the pseudonym differs per project and is not derivable from the id alone
    assert.ok(!pseudo[0].includes(w.alpha.id.slice(0, 6)))
    // council actions work through pseudonyms
    const r = await w.beta.call('request', {epoch: w.E, from: pseudo[0], points: 1})
    assert.equal(r.ok, true, JSON.stringify(r.json))
    // the donor sees the requester as a pseudonym too (beta is restricted), and the id is not its real one
    const again = (await w.alpha.call('council')).data
    assert.match(Object.values(again.requests)[0].to, PSEUDO)
  } finally { await w.sb.cleanup() }
})

test('errors about a restricted project are indistinguishable from a nonexistent one', async () => {
  const w = await world()
  try {
    const same = async (op, real, fake) => {
      const a = await w.beta.call(op, real), b = await w.beta.call(op, fake)
      assert.equal(a.status, b.status, op)
      assert.equal(a.error?.code, b.error?.code, op)
      assert.equal(a.error?.message, b.error?.message, op)
    }
    await same('request', {epoch: w.E, from: w.alpha.id, points: 1}, {epoch: w.E, from: 'nosuch-aaaaaa', points: 1})
    await same('vote', {epoch: w.E, choice: w.alpha.id}, {epoch: w.E, choice: 'nosuch-aaaaaa'})
    // a transfer between two other projects looks exactly like a missing one
    assert.equal((await w.beta.call('request', {epoch: w.E, from: w.gamma.id, points: 1})).ok, true)
    const real = await w.alpha.call('respond', {epoch: w.E, id: '1', action: 'ACCEPT'}), none = await w.alpha.call('respond', {epoch: w.E, id: '99', action: 'ACCEPT'})
    assert.equal(real.error?.code, none.error?.code)
    assert.equal(real.error?.message, none.error?.message)
    // foreign lease ids and unknown ones answer alike
    const l = await w.alpha.call('lease_request', {priority: 0, purpose: 'x'})
    if (l.ok) {
      const a = await w.beta.call('lease_release', {id: l.data.lease?.id ?? 1}), b = await w.beta.call('lease_release', {id: 999999})
      assert.equal(a.error?.code, b.error?.code); assert.equal(a.error?.message, b.error?.message)
    }
  } finally { await w.sb.cleanup() }
})

test('lease_admit never names the project holding a blocking lease', async () => {
  const w = await world()
  try {
    const l = await w.alpha.call('lease_request', {priority: 0, purpose: 'heavy', cpu_pct: 10, mem_mib: 16})
    if (!l.ok) return   // hardware or hold prevented the lease on this machine; the generic scan above still covers lease_admit
    const adm = await w.beta.call('lease_admit', {priority: 3, heavy: true})
    assert.deepEqual(leaks(JSON.stringify(adm.json), w.alpha), [])
    if (adm.data?.blocking_lease) assert.match(adm.data.blocking_lease.project, PSEUDO)
  } finally { await w.sb.cleanup() }
})

test('knowledge is project-scoped; the owner token is not a clearance; org compartment needs deliberate publish and owner approval', async () => {
  const w = await world()
  try {
    const ko = await w.d.api(w.sb.owner, 'knowledge')
    assert.equal(ko.ok, false, 'owner token cannot read any project knowledge')
    assert.ok(['E_NOT_REGISTERED', 'E_FORBIDDEN'].includes(ko.error.code))
    const kb = (await w.beta.call('knowledge')).data
    assert.equal(kb.project, w.beta.id)
    assert.ok(!JSON.stringify(kb).includes('alphacp'), 'other project checkpoints never exported')
    assert.deepEqual(kb.org_shared, [])
    const pub = await w.alpha.call('knowledge_publish', {label: 'tip', summary: 'deliberately shared advice'})
    assert.equal(pub.data.state, 'pending')
    assert.deepEqual((await w.beta.call('knowledge')).data.org_shared, [], 'pending contributions are not discoverable')
    assert.equal((await w.d.api(w.sb.owner, 'org_approve', {id: pub.data.id})).ok, true)
    const seen = (await w.beta.call('knowledge')).data.org_shared
    assert.equal(seen.length, 1)
    assert.match(seen[0].project, PSEUDO, 'author stays pseudonymous while restricted')
    assert.equal(seen[0].summary, 'deliberately shared advice')
    // only the author can revoke; to anyone else it is simply not found
    assert.equal((await w.beta.call('knowledge_revoke', {id: pub.data.id})).error.code, 'E_NOT_FOUND')
    assert.equal((await w.alpha.call('knowledge_revoke', {id: pub.data.id})).ok, true)
    assert.deepEqual((await w.beta.call('knowledge')).data.org_shared, [])
  } finally { await w.sb.cleanup() }
})

test('making a project public reveals its real id; making it restricted again hides it', async () => {
  const w = await world()
  try {
    await w.d.api(w.sb.owner, 'approve', {project: w.alpha.id, disclosure: 'public'})
    assert.ok(JSON.stringify((await w.beta.call('council')).data).includes(w.alpha.id))
    await w.d.api(w.sb.owner, 'project_disclosure', {project: w.alpha.id, disclosure: 'restricted'})
    assert.deepEqual(leaks(JSON.stringify((await w.beta.call('council')).data), w.alpha).filter(s => s === w.alpha.id), [])
  } finally { await w.sb.cleanup() }
})
