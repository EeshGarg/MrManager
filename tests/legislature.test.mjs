// Legislature wired into the daemon (sandbox, injected clock file): authentication of representatives, keepers and the service,
// multi-repository participation with restricted projects (pseudonyms only), concurrent ballots on two connections, restart
// recovery, a representative reconnecting over HTTP and reading its inbox, and refused authority escalation.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {sandbox, codeOf} from './helpers/sandbox.mjs'
import {sessionId} from '../lib/legislature.mjs'
import {mcpTools, OPS} from '../lib/ops.mjs'
import {PSEUDO} from '../lib/compartments.mjs'
import {readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync} from 'node:fs'
import {join} from 'node:path'

const SECRET = 'ZEBRA-CLASSIFIED-RATIONALE'
const P = (over = {}) => ({type: 'coordination', scope: {level: 'organization'}, duration_s: 900, implementation: {mechanism: 'advisory_record', owner_action_required: false}, rationale: 'stagger the regression runs', ...over})
const rep = p => (op, a = {}) => p.call(op, {rep_session: p.reg.session, ...a})
const rows = (core, kind) => core.db.prepare('SELECT * FROM leg_records WHERE kind=? ORDER BY seq').all(kind).map(r => ({...r, body: JSON.parse(r.body)}))

// Five repositories: three restricted (default), two public.
async function world() {
  const sb = await sandbox({tag: 'mr-leg-', disclosure: 'restricted'})
  const core = sb.core()
  const ps = ['quokkasecret', 'restrictedtwo', 'restrictedthree', 'publicfour', 'publicfive'].map(n => sb.project(core, n))
  for (const p of ps.slice(3)) sb.ownerCall(core, 'project_disclosure', {project: p.id, disclosure: 'public'})
  return {sb, core, ps, S: sb.T0 + 900}
}

test('authentication: only an authenticated representative session votes; enroll, owner (service), keeper and unknown sessions cannot', async () => {
  const w = await world()
  try {
    const [a, b, c, d, e] = w.ps
    const {item} = rep(a)('legislature_propose', P({rationale: SECRET + ' plan'}))
    assert.equal(item, sessionId(w.S) + '#1')
    w.sb.setClock(w.S + 1)
    const sid = sessionId(w.S)
    // a keeper session for e: liveness only
    e.call('register', {root: e.dir, worktree: e.dir, provider: 'claude', session: 'keeper-e', client: 'keeper'})
    w.sb.setClock(w.S + 480)
    const args = {rep_session: 's-x', session: sid, item, choice: 'yes'}
    assert.equal(codeOf(() => w.core.handle(w.sb.enroll, 'legislature_ballot', args)), 'E_NOT_REGISTERED')
    assert.equal(codeOf(() => w.core.handle(w.sb.owner, 'legislature_ballot', args)), 'E_NOT_REGISTERED')      // the service/owner never votes
    assert.equal(codeOf(() => w.core.handle(null, 'legislature_ballot', args)), 'E_AUTH')
    assert.equal(e.code('legislature_ballot', {...args, rep_session: 'keeper-e'}), 'E_FORBIDDEN')
    assert.equal(e.code('legislature_ballot', {...args, rep_session: 'never-registered'}), 'E_FORBIDDEN')
    for (const p of [a, b, c, d]) rep(p)('legislature_ballot', {session: sid, item, choice: 'yes'})
    w.sb.setClock(w.S + 780)
    const out = a.call('legislature_session', {session: sid})
    assert.equal(out.status, 'closed')
    const res = out.items[0].result
    assert.equal(res.outcome, 'passed'); assert.deepEqual(res.tally, {yes: 4, no: 0, abstain: 0, missing: 1})
    assert.deepEqual([res.threshold.need_heads, res.threshold.headcount_roster], [3, 5])
    const missed = rows(w.core, 'missed').filter(m => m.session === sid)
    assert.deepEqual(missed.map(m => [m.actor, m.body.cause]), [[e.id, 'authentication_failure']])
    // only the representatives' own ballots exist; nothing was cast by the service, owner or keeper
    assert.deepEqual(rows(w.core, 'ballot').map(r => r.actor).sort(), [a, b, c, d].map(p => p.id).sort())
    assert.ok(!rows(w.core, 'ballot').some(r => /keeper/.test(r.body.rep_session)))
    // owner-only chain verification
    assert.equal(w.sb.ownerCall(w.core, 'legislature_verify').ok, true)
    assert.equal(a.code('legislature_verify'), 'E_FORBIDDEN')
    assert.ok(!mcpTools().some(t => t.name === 'legislature_verify'))
    assert.ok(Object.keys(OPS).filter(n => n.startsWith('legislature_') && n !== 'legislature_verify').every(n => mcpTools().some(t => t.name === n)))
  } finally { await w.sb.cleanup() }
})

test('multi-repository participation: five projects incl. restricted ones; others see pseudonyms only and no restricted text', async () => {
  const w = await world()
  try {
    const [a, b, c, d, e] = w.ps
    rep(a)('legislature_propose', P({rationale: SECRET + ' because', basis: {priority: 'P1', workload: 'release'}, scope: {level: 'projects', projects: [a.id, d.id]}}))
    const pa0 = d.call('legislature_session', {session: sessionId(w.S)}).items[0].author       // scheduled session: agenda visible
    assert.equal(d.code('legislature_propose', {...P({terms: {pool: 'claude', from: d.id, to: a.id, points: 5}}), rep_session: d.reg.session}), 'E_NOT_FOUND')
    rep(d)('legislature_propose', P({rationale: 'public reasoning text', terms: {pool: 'claude', from: d.id, to: pa0, points: 5}, type: 'surplus_transfer'}))
    w.sb.setClock(w.S + 2)
    const sid = sessionId(w.S)
    // b addresses a by pseudonym only (a's real id is treated as unknown)
    const bView = b.call('legislature_session', {session: sid})
    const pa = bView.items[0].author
    assert.match(pa, PSEUDO)
    assert.equal(bView.items[0].rationale, null)
    assert.equal(bView.items[0].basis, null)                                // basis is opt-in per field
    assert.equal(bView.items[1].rationale, 'public reasoning text')          // public author: text visible
    assert.equal(bView.items[1].terms.to, pa)
    assert.deepEqual(bView.items[0].scope.projects, [pa, d.id])
    assert.equal(rep(b)('legislature_propose', P({scope: {level: 'projects', projects: [pa]}})).session, sessionId(w.S + 900))
    assert.equal(b.code('legislature_propose', {...P({scope: {level: 'projects', projects: [a.id]}}), rep_session: b.reg.session}), 'E_NOT_FOUND')
    a.call('council_metadata_policy', {fields: ['priority']})
    assert.deepEqual(b.call('legislature_session', {session: sid}).items[0].basis, {priority: 'P1'})
    w.sb.setClock(w.S + 480)
    const choices = {[a.id]: 'yes', [b.id]: 'yes', [c.id]: 'no', [d.id]: 'abstain', [e.id]: 'yes'}
    for (const p of w.ps) for (const it of ['#1', '#2']) rep(p)('legislature_ballot', {session: sid, item: sid + it, choice: choices[p.id]})
    w.sb.setClock(w.S + 780)
    const fin = b.call('legislature_session', {session: sid})
    assert.deepEqual(fin.items.map(i => i.result.outcome), ['passed', 'passed'])
    assert.equal(fin.attendance.filter(x => x.present).length, 5)
    const txt = JSON.stringify([fin, b.call('legislature_agenda'), b.call('legislature_history'), b.call('legislature_attendance'), b.call('legislature_inbox'), w.core.handle(w.sb.enroll, 'legislature_session', {session: sid})])
    for (const s of [a.id, c.id, SECRET, a.dir, a.dir.replace(/\\/g, '/'), 's-quokkasecret']) assert.ok(!txt.includes(s), 'leaked ' + s)
    assert.ok(txt.includes(d.id), 'public projects stay identifiable')
    // the author sees its own text; the owner sees everything
    assert.match(JSON.stringify(a.call('legislature_session', {session: sid})), new RegExp(SECRET))
    assert.match(JSON.stringify(w.sb.ownerCall(w.core, 'legislature_session', {session: sid})), new RegExp(a.id))
    const att = w.sb.ownerCall(w.core, 'legislature_attendance', {from: w.S + 700, to: w.S + 900})
    assert.equal(att.participation_rate, 1); assert.equal(att.representatives.length, 5)
  } finally { await w.sb.cleanup() }
})

test('unauthorized authority escalation is refused: self-weight changes, unknown powers, service voting, off-roster ballots', async () => {
  const w = await world()
  try {
    const [a, b] = w.ps
    assert.equal(a.code('approve', {project: a.id, weight: 1000}), 'E_FORBIDDEN')
    assert.equal(a.code('legislature_propose', {...P({terms: {pool: 'claude', to: a.id, points: 5, weight: 1000}}), rep_session: a.reg.session}), 'E_INVALID')
    assert.equal(a.code('legislature_propose', {...P({type: 'weight_change'}), rep_session: a.reg.session}), 'E_INVALID')
    assert.equal(a.code('legislature_propose', {...P(), weight: 1000, rep_session: a.reg.session}), 'E_INVALID')
    assert.equal(a.code('legislature_ballot', {rep_session: a.reg.session, session: sessionId(w.S), item: sessionId(w.S) + '#1', choice: 'yes', weight: 9}), 'E_INVALID')
    assert.equal(codeOf(() => w.sb.ownerCall(w.core, 'legislature_propose', {...P(), rep_session: 's'})), 'E_NOT_REGISTERED')
    // a project enrolled after the roster froze (here: at open, because the agenda was filed) cannot vote in that session
    const {item} = rep(a)('legislature_propose', P())
    w.sb.setClock(w.S + 1)
    a.call('legislature_agenda')
    const late = w.sb.project(w.core, 'latecomer')
    w.sb.setClock(w.S + 480)
    assert.equal(late.code('legislature_ballot', {rep_session: late.reg.session, session: sessionId(w.S), item, choice: 'yes'}), 'E_FORBIDDEN')
    // owner weight change mid-session does not move the frozen roster weights
    w.sb.ownerCall(w.core, 'approve', {project: b.id, weight: 900})
    const v = w.sb.ownerCall(w.core, 'legislature_session', {session: sessionId(w.S)})
    assert.equal(v.roster.find(r => r.id === b.id).weight, 10)
    assert.equal(v.roster_heads, 5)
  } finally { await w.sb.cleanup() }
})

test('concurrent ballots on two connections are counted once; both cores ticking open and close a session once', async () => {
  const w = await world()
  try {
    const core2 = w.sb.core()
    const [a, b, c] = w.ps
    const {item} = rep(a)('legislature_propose', P())
    w.sb.setClock(w.S + 1)
    w.core.legislatureTick(); core2.legislatureTick(); w.core.legislatureTick()
    assert.equal(rows(w.core, 'session_open').filter(o => o.session === sessionId(w.S)).length, 1)
    w.sb.setClock(w.S + 480)
    const a2 = w.sb.actor(core2, a.id, a.key, a.dir, a.reg)
    const args = {session: sessionId(w.S), item, choice: 'yes'}
    const codes = [codeOf(() => rep(a)('legislature_ballot', args)), codeOf(() => rep(a2)('legislature_ballot', args)), codeOf(() => rep(a)('legislature_ballot', {...args, choice: 'no'}))]
    assert.deepEqual(codes, [null, 'E_CONFLICT', 'E_CONFLICT'])
    // interleaved distinct representatives across both connections
    rep(w.sb.actor(core2, b.id, b.key, b.dir, b.reg))('legislature_ballot', args)
    rep(c)('legislature_ballot', args)
    w.sb.setClock(w.S + 780)
    core2.legislatureTick(); w.core.legislatureTick()
    assert.equal(rows(w.core, 'session_close').filter(o => o.session === sessionId(w.S)).length, 1)
    const res = rows(w.core, 'result').find(r => r.item === item).body
    assert.equal(res.tally.yes, 3); assert.equal(res.outcome, 'passed')
    assert.equal(w.sb.ownerCall(core2, 'legislature_verify').ok, true)
  } finally { await w.sb.cleanup() }
})

test('restart mid-session: a new daemon core closes the overdue session with its real close time and records what it cannot know', async () => {
  const w = await world()
  try {
    const [a, b] = w.ps
    const {item} = rep(a)('legislature_propose', P())
    w.sb.setClock(w.S + 1); w.core.legislatureTick()
    w.sb.setClock(w.S + 500)
    rep(a)('legislature_ballot', {session: sessionId(w.S), item, choice: 'yes'})
    const cursor = b.call('legislature_inbox').cursor
    w.sb.closeCore(w.core)                             // service stops during the ballot window
    const t = w.S + 3 * 900 + 120
    w.sb.setClock(t)
    const core2 = w.sb.core()
    core2.legislatureTick()
    const close = rows(core2, 'session_close').find(c => c.session === sessionId(w.S))
    assert.equal(close.body.closed_at, t); assert.ok(close.body.late_by_s > 0)
    assert.deepEqual(rows(core2, 'not_held').map(r => r.session), [sessionId(w.S + 900), sessionId(w.S + 1800)])
    const missed = rows(core2, 'missed').filter(m => m.session === sessionId(w.S))
    assert.equal(missed.length, 4)
    assert.ok(missed.every(m => m.body.cause === 'scheduling_failure' && m.body.evidence === 'service_restarted_after_ballot_window_began'))
    assert.equal(rows(core2, 'ballot').length, 1); assert.equal(rows(core2, 'ballot')[0].t, w.S + 500)
    // the representative reads what it missed from the durable inbox through the new core
    const b2 = w.sb.actor(core2, b.id, b.key, b.dir, b.reg)
    const ev = b2.call('legislature_inbox', {after: cursor}).events
    assert.ok(ev.some(e => e.event === 'result' && e.session === sessionId(w.S)))
    assert.equal(w.sb.ownerCall(core2, 'legislature_verify').ok, true)
  } finally { await w.sb.cleanup() }
})

test('network interruption: a representative offline over HTTP reconnects, reads its inbox from its cursor and still votes in time', async () => {
  const sb = await sandbox({tag: 'mr-legnet-', disclosure: 'restricted'})
  try {
    const d = await sb.startDaemon()
    const reg = async name => {
      const dir = sb.repo(name)
      const r = await d.api(sb.enroll, 'register', {root: dir, worktree: dir, provider: 'claude', session: 's-' + name})
      assert.equal(r.ok, true, JSON.stringify(r.json))
      return {id: r.data.project, call: (op, a = {}) => d.api(r.data.key, op, a), rs: 's-' + name}
    }
    const a = await reg('netalpha'), b = await reg('netbeta')
    const S = sb.T0 + 900
    const cursor = (await b.call('legislature_inbox')).data.cursor
    const prop = await a.call('legislature_propose', {...P(), rep_session: a.rs})
    assert.equal(prop.ok, true, JSON.stringify(prop.json))
    // b is unreachable from here on; a keeps working, which drives the session forward
    sb.setClock(S + 2); await a.call('legislature_agenda')
    sb.setClock(S + 485); await a.call('legislature_ballot', {rep_session: a.rs, session: sessionId(S), item: prop.data.item, choice: 'yes'})
    sb.setClock(S + 600)
    const box = await b.call('legislature_inbox', {after: cursor})
    assert.equal(box.ok, true)
    assert.deepEqual(box.data.events.filter(e => e.session === sessionId(S)).map(e => e.event), ['agenda_published', 'ballot_window_open'])
    const bal = await b.call('legislature_ballot', {rep_session: b.rs, session: sessionId(S), item: prop.data.item, choice: 'yes'})
    assert.equal(bal.ok, true, JSON.stringify(bal.json))
    assert.deepEqual(bal.data.obligations.ballots_needed, [])
    sb.setClock(S + 790)
    const s = await b.call('legislature_session', {session: sessionId(S)})
    assert.equal(s.data.status, 'closed'); assert.equal(s.data.attendance.filter(x => x.present).length, 2)
    assert.equal(s.data.items[0].result.outcome, 'passed')
  } finally { await sb.cleanup() }
})

test('channel: only major and extraordinary results are published, as sanitized counts and outcomes without ids or text', async () => {
  const sb = await sandbox({tag: 'mr-legch-', disclosure: 'restricted'})
  try {
    const dir = join(sb.root, 'channel')
    mkdirSync(dir, {recursive: true})
    const cfgFile = join(sb.root, 'config', 'config.json')
    writeFileSync(cfgFile, JSON.stringify({...JSON.parse(readFileSync(cfgFile, 'utf8')), channel: {dir}}))
    const core = sb.core()
    const a = sb.project(core, 'quokkasecret'), b = sb.project(core, 'chanbeta')
    const texts = () => existsSync(join(dir, 'mrm')) ? readdirSync(join(dir, 'mrm')).map(f => readFileSync(join(dir, 'mrm', f), 'utf8')).filter(t => /legislature-result/.test(t)) : []
    const M = sb.T0 + 3600, m = sb.T0 + 900
    sb.setClock(m - 100); rep(a)('legislature_propose', P({rationale: SECRET, target: sessionId(m)}))
    sb.setClock(m + 480); core.legislatureTick()
    for (const p of [a, b]) rep(p)('legislature_ballot', {session: sessionId(m), item: sessionId(m) + '#1', choice: 'yes'})
    sb.setClock(m + 780); core.legislatureTick()
    const minis = texts().filter(t => /"kind": ?"mini"/.test(t))
    sb.setClock(M - 100); rep(a)('legislature_propose', P({type: 'policy', duration_s: 86400, rationale: SECRET}))
    sb.setClock(M + 480); core.legislatureTick()
    for (const p of [a, b]) rep(p)('legislature_ballot', {session: sessionId(M), item: sessionId(M) + '#1', choice: 'yes'})
    sb.setClock(M + 780); core.legislatureTick()
    const pub = texts()
    assert.equal(minis.length, 0, 'mini results are not published')
    const major = pub.find(t => /"kind": ?"major"/.test(t) && /"outcome": ?"passed"/.test(t))
    assert.ok(major, 'passed major result published: ' + pub.join('\n---\n').slice(0, 2000))
    for (const s of [a.id, b.id, SECRET, a.dir]) assert.ok(!pub.join('').includes(s), 'published ' + s)
  } finally { await sb.cleanup() }
})
test('constitution 4.2 with real enrollment: a repository enrolled after open but before the first record is seated; one enrolled after is not', async () => {
  const w = await world()
  try {
    const [a] = w.ps
    const sid = sessionId(w.S), CAP = {compute: 'available', surplus_deficit: 'balanced', bottleneck: 'none'}
    w.sb.setClock(w.S + 1)
    assert.equal(a.call('legislature_session', {session: sid}).roster_frozen, false)
    w.sb.setClock(w.S + 20)
    const early = w.sb.project(w.core, 'seatedlate')                  // enrolls after open, before any record
    w.sb.setClock(w.S + 30)
    assert.equal(rep(a)('legislature_ack', {session: sid, capacity: CAP}).recorded, true)
    const v = w.sb.ownerCall(w.core, 'legislature_session', {session: sid})
    assert.equal(v.roster_frozen, true); assert.equal(v.roster_freeze_trigger, 'acknowledgment'); assert.equal(v.roster_frozen_at, w.S + 30)
    assert.ok(v.roster.some(m => m.id === early.id)); assert.equal(v.roster_heads, 6)
    w.sb.setClock(w.S + 40)
    const late = w.sb.project(w.core, 'enrolledafter')               // enrolls after the first record
    assert.equal(late.code('legislature_ack', {rep_session: late.reg.session, session: sid, capacity: CAP}), 'E_FORBIDDEN')
    assert.equal(rep(early)('legislature_ack', {session: sid, capacity: CAP}).recorded, true)
    w.sb.setClock(w.S + 780)
    const fin = w.sb.ownerCall(w.core, 'legislature_session', {session: sid})
    assert.equal(fin.status, 'closed')
    assert.ok(fin.attendance.find(x => x.id === early.id).present)
    assert.ok(!fin.attendance.some(x => x.id === late.id))
    assert.ok(!fin.missed.some(m => m.actor === late.id))
    assert.equal(w.sb.ownerCall(w.core, 'legislature_verify').ok, true)
  } finally { await w.sb.cleanup() }
})
test('missed-participation cause: a keeper-only or off-roster refusal is not an authentication failure; an unknown session is', async () => {
  const w = await world()
  try {
    const [a, b, c, d, e] = w.ps
    const {item} = rep(a)('legislature_propose', P())
    w.sb.setClock(w.S + 1)
    const sid = sessionId(w.S)
    e.call('register', {root: e.dir, worktree: e.dir, provider: 'claude', session: 'keeper-e', client: 'keeper'})
    w.sb.setClock(w.S + 480)
    assert.equal(e.code('legislature_ballot', {rep_session: 'keeper-e', session: sid, item, choice: 'yes'}), 'E_FORBIDDEN')   // keeper refusal only
    for (const p of [a, b, c, d]) rep(p)('legislature_ballot', {session: sid, item, choice: 'yes'})
    w.sb.setClock(w.S + 780)
    a.call('legislature_session', {session: sid})
    const missed = rows(w.core, 'missed').filter(m => m.session === sid)
    assert.deepEqual(missed.map(m => m.actor), [e.id])
    assert.notEqual(missed[0].body.cause, 'authentication_failure')
    const detail = w.core.db.prepare("SELECT detail FROM audit WHERE actor=? AND op='legislature_ballot.error'").all(e.id).map(r => r.detail)
    assert.ok(detail.length && detail.every(x => !x.includes('credential')))
  } finally { await w.sb.cleanup() }
})
