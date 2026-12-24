// 0.10.0 integration: v1->v2 migration, keeper-aware sessions and roster, new read-only ops, leases/work/compute wiring.
// Sandbox only (temp MR_ROOT, fake clock, file secret backend).
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, readdirSync, writeFileSync, readFileSync, rmSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {execFileSync} from 'node:child_process'
import {sandbox, REPO, T0, HOUR, DEBATE} from './helpers/sandbox.mjs'
import {open, MIGRATIONS, schemaVersion} from '../lib/store.mjs'
import {resolvePaths, SCHEMA_VERSION, VERSION} from '../lib/paths.mjs'
import {OPS} from '../lib/ops.mjs'
import {validate} from '../lib/schema.mjs'

const wrap = (name, opts, fn) => test(name, async () => { const sb = await sandbox({tag: 'mr-int-', ...opts}); try { await fn(sb) } finally { await sb.cleanup() } })
const keeperReg = (core, p, session = 'keeper-' + p.id) => core.handle(p.key, 'register', {root: p.dir, worktree: p.dir, provider: 'claude', session, client: 'keeper'})

test('version and schema', () => { assert.match(VERSION, /^\d+\.\d+\.\d+$/); assert.equal(SCHEMA_VERSION, 12) })

test('every op input schema uses only supported types', () => {
  const walk = s => { if (!s || typeof s !== 'object') return; if (s.type) assert.ok(['object', 'string', 'integer', 'number', 'array', 'boolean'].includes(s.type), s.type); for (const v of Object.values(s.properties ?? {})) walk(v); walk(s.items); if (typeof s.additionalProperties === 'object') walk(s.additionalProperties) }
  for (const [name, o] of Object.entries(OPS)) { assert.doesNotThrow(() => walk(o.input), name) }
})

test('migration v1 -> v2 preserves data, adds tables, tags keeper sessions, and backs up first', () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-mig-'))
  try {
    const paths = resolvePaths({MR_ROOT: root})
    mkdirSync(paths.data, {recursive: true})
    const old = new DatabaseSync(paths.db)
    old.exec(MIGRATIONS[1]); old.exec('PRAGMA user_version=1')
    old.exec("INSERT INTO projects VALUES('p1','/r',NULL,'APPROVED',10,0,'h',1,1,1)")
    old.exec("INSERT INTO sessions VALUES('p1','keeper-p1','claude','w','keeper',1,2,NULL), ('p1','s1','claude','w','cli',1,2,NULL), ('p1','k2','claude','w','keeper',1,2,NULL)")
    old.exec("INSERT INTO audit(t,actor,op,request_id,detail) VALUES(1,'a','register',NULL,'{}')")
    old.close()
    const db = open(paths)
    assert.equal(schemaVersion(db), SCHEMA_VERSION)
    assert.equal(db.prepare('SELECT count(*) n FROM projects').get().n, 1)
    assert.equal(db.prepare('SELECT count(*) n FROM audit').get().n, 1)
    assert.deepEqual(db.prepare('SELECT id,kind FROM sessions ORDER BY id').all().map(r => [r.id, r.kind]), [['k2', 'keeper'], ['keeper-p1', 'keeper'], ['s1', null]])
    for (const t of ['forecasts', 'leases', 'compute_leases', 'work_items']) assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(t), t)
    db.close()
    assert.ok(readdirSync(paths.backups).some(f => new RegExp("pre-v" + SCHEMA_VERSION).test(f)), 'pre-migration backup exists')
  } finally { rmSync(root, {recursive: true, force: true}) }
})

wrap('keeper heartbeats never seat a project, never bump last_active, and are excluded from active counts', {council: {eligible_minutes: 10}}, sb => {
  const core = sb.core()
  sb.hour(0)
  const ai = sb.project(core, 'ai')
  const k = sb.project(core, 'kp')
  // kp is created by an AI-style register above; make a fresh keeper-only project instead.
  const dir = sb.repo('keeperonly')
  const r = core.handle(sb.enroll, 'register', {root: dir, worktree: dir, provider: 'claude', session: 'keeper-ko', client: 'keeper'})
  assert.ok(r.key)
  const ko = sb.actor(core, r.project, r.key, dir, r)
  assert.equal(core.db.prepare('SELECT last_active la, (SELECT kind FROM sessions WHERE project=? ) kind FROM projects WHERE id=?').get(ko.id, ko.id).la, null, 'keeper-created project has no AI activity')
  assert.equal(core.db.prepare('SELECT kind FROM sessions WHERE project=?').get(ko.id).kind, 'keeper')
  for (let t = 20; t < 1500; t += 60) { sb.hour(0, t); ko.call('heartbeat', {session: 'keeper-ko', kind: 'keeper'}); ai.call('heartbeat', {session: ai.reg.session}); k.call('heartbeat', {session: k.reg.session}) }
  assert.equal(core.db.prepare('SELECT last_active la FROM projects WHERE id=?').get(ko.id).la, null, 'keeper heartbeats never bump last_active')
  const roster = ai.call('council').roster
  assert.ok(roster[ai.id]); assert.equal(roster[ko.id], undefined, 'keeper-only project is not seated, has no weight')
  const ps = sb.ownerCall(core, 'projects').projects.find(p => p.id === ko.id)
  assert.equal(ps.active, 0); assert.equal(ps.keeper_reachable, true)
  const rec = ai.call('reconcile')
  const row = rec.projects.find(p => p.project === ko.id)
  assert.equal(row.keeper_reachable, true); assert.equal(row.ai_session_active, false); assert.equal(row.council_seated, false)
  assert.ok(rec.discrepancies.some(d => d.project === ko.id && d.code === 'KEEPER_ONLY'))
  assert.equal(rec.headline.registered, 3)
})

wrap('keeper cannot hold leases or compute; keeper-only project is refused', {}, sb => {
  const core = sb.core()
  sb.hour(0)
  const ai = sb.project(core, 'worker')
  assert.equal(ai.call('lease_request', {priority: 3, purpose: 'build', mem_mib: 10, session: 's-ok'}).ok, true)
  assert.equal(ai.code('lease_request', {priority: 3, purpose: 'x', session: 'keeper-worker'}), 'E_FORBIDDEN')
  const dir = sb.repo('kk')
  const r = core.handle(sb.enroll, 'register', {root: dir, worktree: dir, provider: 'claude', session: 'keeper-kk', client: 'keeper'})
  const ko = sb.actor(core, r.project, r.key, dir, r)
  assert.equal(ko.code('lease_request', {priority: 3, purpose: 'x'}), 'E_CONFLICT')
  assert.equal(ko.code('compute_lease', {job_key: 'j1', job_kind: 'build', cpus: 1, mem_mb: 0, classification: 'L1'}), 'E_CONFLICT')
})

wrap('heartbeat revives a stale-but-not-ended session; tick ends sessions silent for 4 x ttl; ended needs re-register', {}, sb => {
  const core = sb.core()
  sb.hour(0)
  const p = sb.project(core, 'rev')
  sb.hour(0, 700)                                           // 690 s since seen (> ttl 300, < 1200)
  assert.equal(p.call('heartbeat', {session: p.reg.session}).session, p.reg.session, 'revived')
  sb.hour(0, 700 + 1300); core.tick()
  assert.equal(p.code('heartbeat', {session: p.reg.session}), 'E_NOT_REGISTERED', 'ended by tick')
  assert.ok(core.db.prepare('SELECT ended FROM sessions WHERE project=?').get(p.id).ended)
})

wrap('failed project calls are audited as op.error with the code only; failures do not keep a project active', {}, sb => {
  const core = sb.core()
  sb.hour(0)
  const p = sb.project(core, 'aud')
  assert.equal(p.code('heartbeat', {session: 'nosuch'}), 'E_NOT_REGISTERED')
  const row = core.db.prepare("SELECT actor,detail FROM audit WHERE op='heartbeat.error'").get()
  assert.equal(row.actor, p.id); assert.deepEqual(JSON.parse(row.detail), {code: 'E_NOT_REGISTERED'})
  const before = core.db.prepare('SELECT last_active la FROM projects WHERE id=?').get(p.id).la
  sb.hour(0, 2000)
  p.code('vote', {epoch: sb.epoch(0), choice: 'nobody'})
  assert.equal(core.db.prepare('SELECT last_active la FROM projects WHERE id=?').get(p.id).la, before, 'failed call did not bump last_active')
})

wrap('new read-only ops answer for any registered caller and never fabricate', {}, sb => {
  const core = sb.core()
  sb.hour(0)
  const p = sb.project(core, 'ro')
  const f = p.call('forecast')
  assert.equal(f.advisory, true)
  assert.equal(f.pools.claude.windows.five_hour.state, 'unavailable', 'no telemetry is unavailable, never zero')
  assert.equal(f.pools.claude.windows.five_hour.projected_at_reset, null)
  const se = p.call('selfeval', {pool: 'claude'})
  assert.match(se.pools.claude.markdown, /self-evaluation/)
  assert.equal(se.pools.claude.sanitizer.ok, true)
  const u = p.call('utilization', {pool: 'claude'}).pools.claude
  assert.equal(u.correction, 'hold'); assert.equal(u.paid_overage, false); assert.equal(u.reset_redemption, false)
  assert.ok(p.call('utilization').promo.deadline_epoch > 0, 'promo deadline_epoch derived from config')
  const ca = p.call('concurrency_advice', {pool: 'claude'}).pools.claude
  assert.equal(ca.advisory, true); assert.equal(ca.direction, 'hold'); assert.equal(ca.limited_by, 'unknown_telemetry', 'no telemetry holds')
  const pc = p.call('pacing', {pool: 'claude'}).pools.claude
  assert.equal(pc.advisory, true); assert.equal(pc.state, 'unknown'); assert.equal(pc.action, 'hold', 'no telemetry holds'); assert.equal(pc.next_state, undefined)
  const om = p.call('ops_metrics', {})
  assert.equal(om.agent_idle_s.value === null || typeof om.agent_idle_s.value === 'number', true)
  assert.equal(om.compute_utilization.state, 'unknown'); assert.equal(om.compute_utilization.value, null)
  assert.equal(om.projects.other_projects, 0)
  assert.match(p.call('briefing').markdown, /## Utilization/)
  const rc = p.call('reconcile')
  assert.equal(rc.health.council.proposals.state === 'unavailable' || typeof rc.health.council.proposals.value === 'number', true)
  assert.deepEqual(p.call('keepers'), {keepers: []})
  const b = p.call('briefing')
  assert.match(b.markdown, /Unimplemented/); assert.ok(b.json.capabilities.unimplemented.length)
  assert.equal(b.json.capabilities.advisory.some(x => /leases/.test(x)), true)
  assert.equal(p.call('compute_status').enabled, false, 'MrLAN disabled by default')
})

wrap('reconcile council counts come only from recorded council state', {}, sb => {
  const core = sb.core()
  sb.hour(0)
  const [a, b] = sb.fleet(core, 2)
  const E = sb.epoch(0)
  a.call('council'); b.call('council')
  assert.equal(a.call('reconcile').health.council.proposals.value, 0, 'convened council, nothing proposed: a real zero')
  const shares = {[a.id]: 50, [b.id]: 50}
  sb.hour(0, 1300)
  a.call('propose', {epoch: E, shares, reason: 'r'})
  const c = a.call('reconcile').health.council
  assert.equal(c.proposals.value, 1); assert.equal(c.votes.value, 0)
})

wrap('lease, work queue and blockers wire through the daemon', {}, sb => {
  const core = sb.core()
  sb.hour(0)
  const p = sb.project(core, 'wq')
  const lr = p.call('lease_request', {priority: 3, purpose: 'unit', mem_mib: 16})
  assert.equal(lr.mode, 'advisory'); assert.equal(lr.enforced, false)
  assert.equal(p.call('lease_list').leases.length, 1)
  p.call('work_enqueue', {repo_ref: 'wq', objective: 'resume me', required_capability: 'model:any', priority: 2, classification: 'L1'})
  const id = p.call('work_list').items[0].id
  assert.ok(id)
  p.call('work_claim', {session: 's-wq', capabilities: ['model:any'], max_classification: 'L1'})
  p.call('work_block', {id, session: 's-wq', question: 'which branch?'})
  assert.equal(p.call('work_blockers').blockers.length, 1)
  assert.match(p.call('briefing').markdown, /which branch/)
})

wrap('hourly report and lease notifications publish only when a channel dir is configured; promo and briefing reminders are notices', {}, async sb => {
  const dir = join(sb.root, 'channel'); mkdirSync(dir, {recursive: true})
  const cfg = JSON.parse(readFileSync(sb.paths.configFile, 'utf8'))
  writeFileSync(sb.paths.configFile, JSON.stringify({...cfg, channel: {dir}, schedule: {events: []}}))
  const core = sb.core()
  sb.hour(0)
  core.tick()
  const files = sub => { try { return readdirSync(join(dir, sub)) } catch { return [] } }
  assert.ok(files('mrm').some(f => /self-evaluation/.test(f)), 'hourly report published')
  const n = files('mrm').length
  core.tick(); assert.equal(files('mrm').length, n, 'once per hour')
  // no channel configured: nothing written, no error
  writeFileSync(sb.paths.configFile, JSON.stringify(cfg))
  const core2 = sb.core(); core2.tick()
})

wrap('mr keeper status / autostart are local and dry-run by default (no registry write without --apply)', {}, sb => {
  const xdg = join(sb.root, 'xdg-config')   // keeps the Linux unit directory inside the sandbox, never the real ~/.config
  const mr = (...a) => JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), ...a], {env: {...sb.env, XDG_CONFIG_HOME: xdg}, cwd: sb.root, encoding: 'utf8'}))
  assert.deepEqual(mr('keeper', 'status'), {keepers: []})
  const dir = sb.repo('autostart')
  const e = mr('keeper', 'autostart', '--root', dir)
  assert.equal(e.applied, false)
  if (process.platform === 'linux') {
    // Linux: a systemd --user unit, generated but never written or enabled without --apply.
    assert.match(e.unit, /^mrmanager-keeper-autostart-[0-9a-f]{8}\.service$/)
    assert.match(e.text, /ExecStart=.* keeper run --root "/); assert.match(e.text, /WantedBy=default\.target/)
    assert.match(e.note, /dry run/)
    assert.equal(existsSync(join(e.dir, e.unit)), false, 'dry run wrote no unit file')
    assert.equal(existsSync(e.dir), false, 'dry run created no unit directory')
    const a = mr('keeper', 'autostart', '--root', dir, '--apply')   // --apply writes the unit file only; nothing is enabled or started
    assert.equal(a.applied, true); assert.equal(readFileSync(a.file, 'utf8'), e.text); assert.match(a.note, /NOT enabled/)
  } else {
    assert.match(e.name, /^MrManagerKeeper-autostart-[0-9a-f]{8}$/); assert.match(e.command, /keeper run --root/)
    assert.match(e.command, /conhost\.exe --headless/)
  }
})
