// Owner-directed classification tiers (strict / elevated / standard). Placeholder names only: real names live in the owner's local config.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {sandbox} from './helpers/sandbox.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import {resolveTier, normalizeTiers, workFloor, tierPatternHealth, tierHealthView, tierHealthMarkdown} from '../lib/tiers.mjs'
import {BASIS_FIELDS} from '../lib/basis.mjs'
import * as M from '../lib/mrlan.mjs'
import {defaultConfig} from '../lib/config.mjs'

const TIERS = {strict: ['vaultco*', 'Locked-Id'], elevated: ['*-glass', 'glasshouse', 'Locked-Id']}   // 'Locked-Id' is in both lists: strict must win
const SECRET = 'ZEBRA-TIER-SECRET'

async function world(extra = {}) {
  const sb = await sandbox({tag: 'mr-tier-', disclosure: 'public', config: {classification_tiers: TIERS, ...extra}})
  const core = sb.core()
  const strict = sb.project(core, 'vaultco-core'), elev = sb.project(core, 'glasshouse-app'), std = sb.project(core, 'plainfolk'), std2 = sb.project(core, 'openpub')
  return {sb, core, strict, elev, std, std2, owner: (op, a = {}) => core.handle(sb.owner, op, a)}
}
const code = fn => { try { fn(); return null } catch (e) { return e.code ?? 'THROWN:' + e.message } }

test('resolution: strict wins, case-insensitive prefix, basename glob, unmatched is standard, garbage ignored', () => {
  const cfg = {classification_tiers: TIERS}
  const t = (id, root = null, remote = null) => resolveTier(cfg, {id, root, remote})
  assert.equal(t('vaultco-core-a1b2c3'), 'standard')                       // a glob is matched against repo basenames, not ids
  assert.equal(t('vaultco-core-a1b2c3', 'C:\\\\r\\\\VaultCo-Core'), 'strict')   // basename glob 'vaultco*' (case-insensitive)
  assert.equal(t('locked-id-9f9f9f'), 'strict')                            // listed under both -> strict wins
  assert.equal(t('GLASSHOUSE-app-000000'), 'elevated')                     // case-insensitive prefix
  assert.equal(t('zzz-111111', 'C:\\work\\Some-Glass'), 'elevated')        // basename glob '*-glass' on root
  assert.equal(t('zzz-111111', '/srv/x', 'https://host/org/VaultCo-Tools.git'), 'strict')   // basename of remote, .git stripped
  assert.equal(t('plainfolk-abcdef', 'C:\\work\\plainfolk'), 'standard')
  assert.equal(t('anything', null, null), 'standard')
  assert.equal(resolveTier({}, {id: 'vaultco-x'}), 'standard')              // default config: empty lists
  assert.deepEqual(normalizeTiers({classification_tiers: {strict: ['', '  ', 5, null, 'A', 'a'], elevated: 'nope'}}), {strict: ['a'], elevated: []})
  assert.deepEqual(defaultConfig({data: 'x'}).classification_tiers, {strict: [], elevated: []})
  assert.equal(workFloor('strict', 'L0'), 'L4'); assert.equal(workFloor('elevated', 'L1'), 'L3'); assert.equal(workFloor('elevated', 'L4'), 'L4'); assert.equal(workFloor('standard', 'L0'), 'L0')
})

test('owner reads resolved tiers (including projects that enroll later); the op is owner-only and never on MCP', async () => {
  const w = await world()
  try {
    let r = w.owner('classification_tiers')
    const tier = id => r.projects.find(p => p.project === id).tier
    assert.deepEqual([tier(w.strict.id), tier(w.elev.id), tier(w.std.id)], ['strict', 'elevated', 'standard'])
    const later = w.sb.project(w.core, 'vaultco-later')           // enrolls after the daemon started: tier applies at once
    r = w.owner('classification_tiers')
    assert.equal(tier(later.id), 'strict')
    assert.equal(OPS.classification_tiers.auth, 'owner')
    assert.ok(!mcpTools().some(t => t.name === 'classification_tiers'))
    assert.equal(OPS.classification_tiers.mutation, undefined, 'no write op: tiers change only in the owner config file')
  } finally { await w.sb.cleanup() }
})

test('strict disclosure is forced restricted; public is refused even for the owner; elevated needs an audited override', async () => {
  const w = await world()
  try {
    assert.equal(code(() => w.owner('project_disclosure', {project: w.strict.id, disclosure: 'public'})), 'E_FORBIDDEN')
    assert.equal(code(() => w.owner('project_disclosure', {project: w.strict.id, disclosure: 'public', override_tier: true})), 'E_FORBIDDEN', 'override does not lift strict')
    assert.equal(code(() => w.owner('approve', {project: w.strict.id, disclosure: 'public'})), 'E_FORBIDDEN')
    assert.equal(code(() => w.owner('project_disclosure', {project: w.elev.id, disclosure: 'public'})), 'E_FORBIDDEN')
    assert.equal(w.core.db.prepare("SELECT count(*) n FROM audit WHERE op='tier_override'").get().n, 0)
    assert.equal(w.owner('project_disclosure', {project: w.elev.id, disclosure: 'public', override_tier: true}).disclosure, 'public')
    const aud = w.core.db.prepare("SELECT actor,detail FROM audit WHERE op='tier_override'").all()
    assert.equal(aud.length, 1); assert.equal(aud[0].actor, 'owner'); assert.equal(JSON.parse(aud[0].detail).project, w.elev.id)
    assert.equal(w.owner('project_disclosure', {project: w.std.id, disclosure: 'public'}).disclosure, 'public', 'standard unchanged')
    assert.equal(w.owner('project_disclosure', {project: w.elev.id, disclosure: 'restricted'}).disclosure, 'restricted', 'tightening needs no override')
    // the sandbox default is PUBLIC, yet strict stays a pseudonym and elevated (no explicit row now) too
    const ids = Object.keys(w.std2.call('council').roster)
    assert.ok(!ids.includes(w.strict.id) && !ids.includes(w.elev.id), 'tiered projects are pseudonyms despite a public default')
    assert.ok(ids.includes(w.std.id), 'standard follows the existing disclosure')
    const row = w.owner('projects').projects
    assert.equal(row.find(p => p.id === w.strict.id).disclosure, 'restricted')
    // a stale stored public row for a strict project (tier added later) is neutralized and reported as a finding
    w.core.db.prepare('INSERT OR REPLACE INTO project_disclosure VALUES(?,?,?)').run(w.strict.id, 'public', 1)
    assert.ok(!Object.keys(w.std2.call('council').roster).includes(w.strict.id))
    assert.ok(w.owner('classification_tiers').findings.some(f => f.project === w.strict.id && f.finding === 'strict_project_marked_public'))
  } finally { await w.sb.cleanup() }
})

test('knowledge: strict cannot publish or be approved or listed; elevated stays pending until owner approval', async () => {
  const w = await world()
  try {
    assert.equal(code(() => w.strict.call('knowledge_publish', {label: 'x', summary: SECRET})), 'E_FORBIDDEN')
    const e = w.elev.call('knowledge_publish', {label: 'e', summary: 'elevated note'})
    assert.equal(e.state, 'pending')
    assert.equal(w.std.call('knowledge').org_shared.length, 0, 'not visible before approval')
    w.owner('org_approve', {id: e.id})
    assert.equal(w.std.call('knowledge').org_shared.length, 1)
    // a contribution that predates the tier config cannot be approved, and an approved one is not listed
    w.core.db.prepare("INSERT INTO org_shared(project,t,label,summary,expires,state) VALUES(?,?,?,?,?,'pending')").run(w.strict.id, 1, 'old', SECRET, 9e9)
    assert.equal(code(() => w.owner('org_approve', {id: 2})), 'E_FORBIDDEN')
    w.core.db.prepare("UPDATE org_shared SET state='approved' WHERE id=2").run()
    const view = JSON.stringify(w.std.call('knowledge'))
    assert.ok(!view.includes(SECRET) && !view.includes(w.strict.id))
    assert.ok(w.owner('classification_tiers').findings.some(f => f.finding === 'strict_project_org_shared'))
    const s = w.std.call('knowledge_publish', {label: 's', summary: 'ok'}); assert.equal(s.state, 'pending', 'standard unchanged')
  } finally { await w.sb.cleanup() }
})

test('council basis policy: strict is limited to priority and blocked_on; others unchanged', async () => {
  const w = await world()
  try {
    assert.deepEqual(w.strict.call('council_metadata_policy', {fields: BASIS_FIELDS}).fields, ['priority', 'blocked_on'])
    assert.deepEqual(w.strict.call('council_metadata_policy', {}).fields, ['priority', 'blocked_on'])
    assert.deepEqual(w.owner('council_metadata_policy', {project: w.strict.id, fields: ['workload', 'priority']}).fields, ['priority'])
    assert.equal(w.std.call('council_metadata_policy', {fields: BASIS_FIELDS}).fields.length, BASIS_FIELDS.length)
    assert.equal(w.elev.call('council_metadata_policy', {fields: BASIS_FIELDS}).fields.length, BASIS_FIELDS.length)
    // stored wider policy (predating the tier) is clipped when others view the council
    w.core.db.prepare('UPDATE council_metadata_policy SET fields=? WHERE project=?').run(JSON.stringify(BASIS_FIELDS), w.strict.id)
    const E = w.sb.epoch(0), BASIS = {priority: 'P1', workload: 'regression', blocked_on: 'none', confidence: 'high'}
    w.strict.call('statement', {epoch: E, task: SECRET, basis: BASIS})
    const seen = w.std.call('council').statements
    const mine = Object.values(seen).filter(s => s.basis)
    assert.equal(mine.length, 1)
    assert.deepEqual(Object.keys(mine[0].basis).sort(), ['blocked_on', 'priority'])
    assert.ok(!JSON.stringify(seen).includes(SECRET))
  } finally { await w.sb.cleanup() }
})

test('workqueue: classification floor L4 (strict) / L3 (elevated), never lowered; standard unchanged', async () => {
  const w = await world()
  try {
    const q = (p, classification) => p.call('work_enqueue', {repo_ref: 'r', objective: 'o', required_capability: 'deterministic', priority: 2, classification}).item.classification
    assert.equal(q(w.strict, 'L0'), 'L4'); assert.equal(q(w.strict, 'L2'), 'L4')
    assert.equal(q(w.elev, 'L1'), 'L3'); assert.equal(q(w.elev, 'L4'), 'L4')
    assert.equal(q(w.std, 'L1'), 'L1'); assert.equal(q(w.std, 'L0'), 'L0')
  } finally { await w.sb.cleanup() }
})

// ---- remote dispatch (pure library level, same harness style as mrlan.test.mjs) ----
const statfs = () => ({bavail: 1e9, bsize: 4096})
const status = o => JSON.stringify({LogicalProcessors: 48, CpuLoadPercent: 0, TotalMiB: 57000, AvailableMiB: 40000, DiskFreeGiB: 60, ...o})
const mkcfg = (workers, projects) => ({mrlan: {enabled: true, dispatch: 'auto', verified: true, job_kinds: ['build', 'test'], workers, projects}})
const KINDS = ['build', 'test']
async function lan(cfg) {
  const db = new DatabaseSync(':memory:'); db.exec(M.MIGRATION_SQL)
  const p = M.createProbe({db, cfg, now: () => 1000, runner: async () => status()})
  await p.refresh()
  return db
}
const lease = (db, cfg, project, tier) => M.acquireLease(db, {project, job_key: 'k-' + project + '-' + tier, job_kind: 'build', cpus: 2, mem_mb: 2048, classification: 'L1', now: 1000, ttl: 300, statfs, cfg, tier})

test('remote dispatch: strict never; elevated only on trusted_ip workers and never automatic without opt-in; standard unchanged', async () => {
  const remote = extra => ({remote: true, max_classification: 'L2', trusted_job_kinds: KINDS, ...extra})
  const cfg = mkcfg({trusted: {allowed_classification: 'L2', cpu_logical: 48, trusted_ip: true}, plain: {allowed_classification: 'L2', cpu_logical: 48}},
    {strictp: remote(), elevp: remote(), elevauto: remote({elevated_auto: true}), stdp: remote()})
  assert.equal(M.normalizeConfig(cfg).workers.plain.trusted_ip, false, 'trusted_ip defaults to false')
  const db = await lan(cfg)
  const g = (project, tier) => lease(db, cfg, project, tier)
  assert.equal(g('strictp', 'strict').reason, 'remote_not_authorized', 'strict is refused even though the project config enables remote')
  assert.equal(g('stdp', 'standard').ok, true, 'standard unchanged')
  const e = g('elevp', 'elevated')
  assert.equal(e.ok, true); assert.equal(e.lease.worker, 'trusted', 'elevated lands only on the trusted_ip worker')
  // untrusted-only fleet: elevated refused, standard allowed
  const cfg2 = mkcfg({plain: {allowed_classification: 'L2', cpu_logical: 48}}, {elevp: remote(), stdp: remote()})
  const db2 = await lan(cfg2)
  assert.equal(lease(db2, cfg2, 'elevp', 'elevated').reason, 'worker_not_trusted')
  assert.equal(lease(db2, cfg2, 'stdp', 'standard').ok, true)
  // automatic dispatch: strict never, elevated only with explicit project opt-in, standard as before
  const plan = (project, tier) => M.dispatchPlan({id: 1, project, worker: 'trusted', job_kind: 'build', job_key: 'k', classification: 'L1'}, cfg, null, null, tier).automatic_eligible
  assert.deepEqual([plan('stdp', 'standard'), plan('elevp', 'elevated'), plan('elevauto', 'elevated'), plan('strictp', 'strict')], [true, false, true, false])
  // snapshots: same gates
  const snap = (project, tier, worker) => M.createSnapshot(db, {project, classification: 'L1', bytes: 1048576, worker, now: 1000, cfg, statfs, tier})
  assert.equal(snap('strictp', 'strict', 'trusted').reason, 'remote_not_authorized')
  assert.equal(snap('elevp', 'elevated', 'plain').reason, 'worker_not_trusted')
  assert.equal(snap('elevp', 'elevated', 'trusted').ok, true)
  assert.equal(snap('stdp', 'standard', 'plain').ok, true)
})

test('remote dispatch through the daemon handlers resolves the tier from the owner config', async () => {
  const mrlan = {enabled: true, dispatch: 'manual', job_kinds: KINDS, workers: {w1: {allowed_classification: 'L2', cpu_logical: 48}}}
  const w = await world({mrlan})
  try {
    // projects are only known after registration: configure mrlan.projects by id through a second core with the same data
    const projects = Object.fromEntries([w.strict, w.elev, w.std].map(p => [p.id, {remote: true, max_classification: 'L2', trusted_job_kinds: KINDS}]))
    const cfgPath = w.sb.paths.configFile
    const fs = await import('node:fs')
    const c = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); c.mrlan = {...mrlan, projects}; fs.writeFileSync(cfgPath, JSON.stringify(c))
    const core2 = w.sb.core()
    const a = id => ({...w.sb.actor(core2, id, null, null), key: [w.strict, w.elev, w.std].find(p => p.id === id).key})
    const lease = id => core2.handle(a(id).key, 'compute_lease', {job_key: 'job-' + id.slice(0, 8), job_kind: 'build', cpus: 1, mem_mb: 512, classification: 'L1'})
    assert.equal(lease(w.strict.id).granted, false)
    assert.equal(lease(w.strict.id).reason, 'remote_not_authorized')
    assert.equal(lease(w.elev.id).granted, false, 'no trusted_ip worker and no probe data')
    // the finding surfaces: strict + remote enabled in mrlan.projects
    assert.ok(core2.handle(w.sb.owner, 'classification_tiers', {}).findings.some(f => f.project === w.strict.id && f.finding === 'strict_project_remote_enabled'))
  } finally { await w.sb.cleanup() }
})

test('non-owners never observe tiers: owner-only op, no tier field, leak scan over every non-owner op', async () => {
  const w = await world()
  try {
    for (const who of [w.std, w.strict, w.elev]) assert.equal(code(() => who.call('classification_tiers', {})), 'E_FORBIDDEN')
    assert.equal(code(() => w.core.handle(w.sb.enroll, 'classification_tiers', {})), 'E_FORBIDDEN')
    assert.equal(code(() => w.core.handle(null, 'classification_tiers', {})), 'E_AUTH')
    const names = Object.keys(OPS).filter(n => OPS[n].auth !== 'owner' && n !== 'register' && n !== 'shutdown')
    for (const [label, token] of [['std', w.std.key], ['std2', w.std2.key], ['enroll', w.sb.enroll]]) {
      for (const op of names) {
        let out
        try { out = JSON.stringify(w.core.handle(token, op, {})) } catch (e) { out = JSON.stringify({code: e.code, message: e.message}) }
        assert.ok(!/"tier"\s*:/.test(out), `${op} as ${label} exposes a tier field`)
        assert.ok(!out.includes(w.strict.id) && !out.includes(w.elev.id), `${op} as ${label} leaks a tiered project id`)
      }
    }
    // a refusal addressed to the owner does not reach non-owners; a non-owner naming a tiered project learns nothing new
    assert.equal(code(() => w.std.call('council_metadata_policy', {project: w.strict.id, fields: ['priority']})), 'E_NOT_FOUND')
  } finally { await w.sb.cleanup() }
})

test('workqueue: no op can write or lower a classification below the floor (work_update ignores/refuses classification; enqueue applies floor in the library)', async () => {
  const w = await world()
  try {
    const it = w.strict.call('work_enqueue', {repo_ref: 'r', objective: 'o', required_capability: 'deterministic', priority: 2, classification: 'L0'}).item
    assert.equal(it.classification, 'L4')
    assert.ok(w.strict.code('work_update', {id: it.id, classification: 'L0'}), 'classification is not an updatable field')
    assert.equal(w.strict.call('work_list', {}).items.find(x => x.id === it.id).classification, 'L4')
  } finally { await w.sb.cleanup() }
})

test('tier pattern health reports every strict/elevated pattern that matches no registered project', () => {
  const rows = [{id: 'alpha-1', root: '/w/Alpha-Folder'}, {id: 'beta', root: '/w/beta', remote: 'https://h/x/gamma-repo.git'}]
  const h = tierPatternHealth({classification_tiers: {strict: ['alpha*', 'oldcodename*'], elevated: ['alpha-folder', 'gamma-repo', 'nomatch']}}, rows)
  assert.deepEqual(h.unmatched, [{tier: 'strict', pattern: 'oldcodename*'}, {tier: 'elevated', pattern: 'nomatch'}])
  assert.equal(h.unmatched_count, 2); assert.match(h.warning, /^WARNING: 2 /)
  assert.deepEqual(tierHealthView(h, false), {unmatched_count: 2, warning: h.warning})
  assert.equal(tierHealthView(h, true), h)
  assert.ok(!tierHealthMarkdown(h).includes('oldcodename'))
  const ok = tierPatternHealth({classification_tiers: {strict: ['alpha*']}}, rows)
  assert.equal(ok.unmatched_count, 0); assert.equal(ok.warning, null); assert.equal(tierHealthMarkdown(ok), '')
  assert.equal(tierPatternHealth({}, []).unmatched_count, 0)
  assert.equal(tierPatternHealth({classification_tiers: {strict: ['x']}}, []).unmatched_count, 1)
})

test('health and classification_tiers surface dead patterns: owner sees the pattern, others only a count', async () => {
  const sb = await sandbox({tag: 'mr-tier-', disclosure: 'public', config: {classification_tiers: {strict: ['deadpattern*'], elevated: []}}})
  try {
    const core = sb.core(); sb.hour(0)
    const p = sb.project(core, 'alpha')
    const oh = core.handle(sb.owner, 'health', {})
    assert.deepEqual(oh.tier_patterns.unmatched, [{tier: 'strict', pattern: 'deadpattern*'}])
    const ph = p.call('health')
    assert.equal(ph.tier_patterns.unmatched_count, 1); assert.ok(!JSON.stringify(ph).includes('deadpattern'))
    assert.deepEqual(core.handle(sb.owner, 'classification_tiers', {}).pattern_health.unmatched.length, 1)
  } finally { await sb.cleanup() }
})