// Org propagation / drift reconciliation: deterministic, temp dirs only, generic project names.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync} from 'node:fs'
import {join} from 'node:path'
import {rmSync} from 'node:fs'
const rmSyncAll = p => rmSync(p, {recursive: true, force: true})
import {sandbox, T0} from './helpers/sandbox.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import {loadDoctrine, parseBlock, excludedReason, orgConfig, gitDirty, reportSections, checkReports} from '../lib/orgprop.mjs'
import {validateManifest} from '../lib/testdeps.mjs'

const wrap = (name, fn, opts) => test(name, async () => { const sb = await sandbox({tag: 'mr-org-', config: {reconcile: {classified: []}}, ...opts}); try { await fn(sb) } finally { await sb.cleanup() } })
const D = loadDoctrine()
const rec = (r, name) => r.projects.find(p => p.project === name)
const st = (p, id) => p.requirements.find(q => q.id === id).state
const BLOCK_RE = /<!-- mrmanager:org-directives v=([^\s>]+) -->[\s\S]*?<!-- \/mrmanager:org-directives -->/
const commit = (sb, d, msg = 'c') => { sb.git(d, 'add', '-A'); sb.git(d, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg) }
const plain = (sb, name) => { const d = join(sb.root, 'repos', name); mkdirSync(d, {recursive: true}); return d }

test('doctrine manifest is valid and the testdeps stub validates', () => {
  assert.match(D.version, /^\d+\.\d+\.\d+$/)
  assert.ok(D.requirements.length >= 7)
  const stub = JSON.parse(D.templates['testdeps.json'])
  assert.deepEqual(validateManifest(stub).errors, [])
  for (const w of ['Hourly reporting', 'Legislature participation', 'Rapid Fire', 'Leases and offload', 'RAM rules', 'Privacy', 'Linux verification', 'Measured claims'])
    assert.ok(D.templates['org-directives.md'].includes(w), w)
  assert.match(D.templates['REPORTING.md'], /2026-12-24T18Z\.md/)
})

test('eligibility rules and config', () => {
  const oc = orgConfig({reconcile: {exclude: ['Skip*']}, approval: {auto_approve_under: ['/x']}, classification_tiers: {strict: ['Secret']}, version: 1})
  assert.equal(excludedReason('alpha data', oc), 'data')
  assert.equal(excludedReason('Reports', oc), 'reports')
  assert.equal(excludedReason('Rapid Fire', oc), 'rapid_fire')
  assert.equal(excludedReason('.hidden', oc), 'dot_or_underscore')
  assert.equal(excludedReason('_old', oc), 'dot_or_underscore')
  assert.equal(excludedReason('skipme', oc), 'listed')
  assert.equal(excludedReason('alpha', oc), null)
  assert.deepEqual(oc.classified, ['secret'])
  assert.equal(oc.autoApply, false)
  assert.equal(parseBlock('a <!-- mrmanager:org-directives v=1.0.0 --> x').kind, 'malformed')
})

test('registry: owner-only reconcile, project ack exposed on MCP', () => {
  assert.equal(OPS.org_reconcile.auth, 'owner')
  assert.ok(!mcpTools().some(t => t.name === 'org_reconcile'))
  assert.ok(mcpTools().some(t => t.name === 'org_reconcile_ack'))
})

wrap('dry run reports every requirement and writes nothing; excluded and classified dirs are skipped', async sb => {
  const c = JSON.parse(readFileSync(sb.paths.configFile, 'utf8')); c.reconcile = {classified: ['secret*']}; writeFileSync(sb.paths.configFile, JSON.stringify(c))
  const k = sb.core(); sb.hour(0)
  sb.project(k, 'alpha'); plain(sb, 'beta')
  for (const n of ['alpha data', 'reports', 'rapid fire', '.dot', '_under', 'secretproj']) plain(sb, n)
  writeFileSync(join(sb.root, 'repos', 'secretproj', 'CLAUDE.md'), 'untouched')
  const before = readdirSync(join(sb.root, 'repos', 'alpha')).sort()
  const r = sb.ownerCall(k, 'org_reconcile')
  assert.equal(r.dry_run, true)
  assert.deepEqual(r.projects.map(p => p.project), ['alpha', 'beta'])
  assert.deepEqual(r.classified, [{project: 'secretproj', status: 'classified: self-managed'}])
  assert.equal(r.excluded.data, 1); assert.equal(r.excluded.reports, 1); assert.equal(r.excluded.rapid_fire, 1); assert.equal(r.excluded.dot_or_underscore, 2)
  const a = rec(r, 'alpha'), b = rec(r, 'beta')
  assert.equal(st(a, 'registered'), 'ok'); assert.equal(st(a, 'legislature_seat'), 'ok')
  assert.equal(st(b, 'registered'), 'missing'); assert.equal(st(b, 'legislature_seat'), 'blocked')
  for (const id of ['reports_dir', 'reporting_md', 'competitors_dir', 'testdeps', 'org_directives']) assert.equal(st(a, id), 'missing', id)
  assert.equal(a.levels.distributed, false)
  assert.deepEqual(readdirSync(join(sb.root, 'repos', 'alpha')).sort(), before, 'dry run wrote nothing')
  assert.equal(readFileSync(join(sb.root, 'repos', 'secretproj', 'CLAUDE.md'), 'utf8'), 'untouched')
  assert.equal(r.totals.classified, 1)
})

wrap('apply creates managed content, is idempotent, preserves project content and never deletes', async sb => {
  const core = sb.core(); sb.hour(0)
  const alpha = sb.project(core, 'alpha').dir
  const beta = plain(sb, 'beta')
  writeFileSync(join(beta, 'CLAUDE.md'), '# Beta rules\r\n\r\nKeep this.\r\n')
  mkdirSync(join(beta, 'reports')); writeFileSync(join(beta, 'reports', 'REPORTING.md'), 'my own reporting notes')
  mkdirSync(join(beta, '.mrm')); writeFileSync(join(beta, '.mrm', 'testdeps.json'), '{bad json')
  const r = sb.ownerCall(core, 'org_reconcile', {apply: true})
  assert.equal(r.dry_run, false)
  // alpha: CLAUDE.md absent -> created with only the block
  const ct = readFileSync(join(alpha, 'CLAUDE.md'), 'utf8')
  assert.match(ct.trim(), /^<!-- mrmanager:org-directives v=[\d.]+ -->[\s\S]*<!-- \/mrmanager:org-directives -->$/)
  assert.ok(existsSync(join(alpha, 'reports', 'REPORTING.md')) && existsSync(join(alpha, 'competitors')) && existsSync(join(alpha, '.mrm', 'testdeps.json')))
  assert.equal(rec(r, 'alpha').levels.distributed, true)
  // beta: existing content preserved, CRLF kept, block appended; project-owned files untouched; bad testdeps blocked and not overwritten
  const bt = readFileSync(join(beta, 'CLAUDE.md'), 'utf8')
  assert.ok(bt.startsWith('# Beta rules\r\n\r\nKeep this.\r\n'))
  assert.ok(!/[^\r]\n/.test(bt.replace(/^/, '')), 'line endings stay CRLF')
  assert.equal(readFileSync(join(beta, 'reports', 'REPORTING.md'), 'utf8'), 'my own reporting notes')
  assert.equal(readFileSync(join(beta, '.mrm', 'testdeps.json'), 'utf8'), '{bad json')
  assert.equal(st(rec(r, 'beta'), 'testdeps'), 'blocked')
  assert.equal(rec(r, 'beta').levels.distributed, false)
  // idempotent
  const r2 = sb.ownerCall(core, 'org_reconcile', {apply: true})
  assert.equal(r2.totals.applied, 0)
  assert.equal(readFileSync(join(beta, 'CLAUDE.md'), 'utf8'), bt)
})

wrap('only the marked block is rewritten; surrounding text and drift are handled', async sb => {
  const core = sb.core(); sb.hour(0)
  const d = sb.project(core, 'alpha').dir
  const old = `# Mine\n\nbefore\n\n<!-- mrmanager:org-directives v=0.1.0 -->\nOLD TEXT\n<!-- /mrmanager:org-directives -->\n\nafter\n`
  writeFileSync(join(d, 'CLAUDE.md'), old); commit(sb, d)
  const dry = sb.ownerCall(core, 'org_reconcile')
  assert.equal(st(rec(dry, 'alpha'), 'org_directives'), 'outdated')
  assert.equal(readFileSync(join(d, 'CLAUDE.md'), 'utf8'), old)
  sb.ownerCall(core, 'org_reconcile', {apply: true})
  const now = readFileSync(join(d, 'CLAUDE.md'), 'utf8')
  assert.ok(now.startsWith('# Mine\n\nbefore\n\n') && now.endsWith('\n\nafter\n'))
  assert.ok(!now.includes('OLD TEXT') && now.includes(`v=${D.version}`))
  // same version, hand-edited body: drift
  commit(sb, d)
  writeFileSync(join(d, 'CLAUDE.md'), now.replace('Privacy', 'Privacy-edited')); commit(sb, d)
  assert.equal(st(rec(sb.ownerCall(core, 'org_reconcile'), 'alpha'), 'org_directives'), 'outdated')
  // newer-than-us and malformed blocks are blocked, not rewritten
  const newer = now.replace(`v=${D.version}`, 'v=99.0.0'); writeFileSync(join(d, 'CLAUDE.md'), newer); commit(sb, d)
  assert.equal(st(rec(sb.ownerCall(core, 'org_reconcile', {apply: true}), 'alpha'), 'org_directives'), 'blocked')
  assert.equal(readFileSync(join(d, 'CLAUDE.md'), 'utf8'), newer)
  const bad = '<!-- mrmanager:org-directives v=1.0.0 -->\nno end'; writeFileSync(join(d, 'CLAUDE.md'), bad); commit(sb, d)
  assert.equal(st(rec(sb.ownerCall(core, 'org_reconcile', {apply: true}), 'alpha'), 'org_directives'), 'blocked')
  assert.equal(readFileSync(join(d, 'CLAUDE.md'), 'utf8'), bad)
})

wrap('a file with uncommitted git changes is never written', async sb => {
  const core = sb.core(); sb.hour(0)
  const d = sb.project(core, 'alpha').dir
  const old = '<!-- mrmanager:org-directives v=0.1.0 -->\nOLD\n<!-- /mrmanager:org-directives -->\n'
  writeFileSync(join(d, 'CLAUDE.md'), old); commit(sb, d)
  const dirty = old + 'my uncommitted work\n'; writeFileSync(join(d, 'CLAUDE.md'), dirty)
  assert.equal(gitDirty(d, 'CLAUDE.md').dirty, true)
  const dry = sb.ownerCall(core, 'org_reconcile')
  const q = rec(dry, 'alpha').requirements.find(x => x.id === 'org_directives')
  assert.equal(q.state, 'blocked'); assert.match(q.reason, /repair would be refused: uncommitted changes/)
  const r = sb.ownerCall(core, 'org_reconcile', {apply: true})
  assert.equal(readFileSync(join(d, 'CLAUDE.md'), 'utf8'), dirty)
  assert.equal(rec(r, 'alpha').refused.length, 1)
  assert.equal(r.totals.refused, 1)
  // other safe repairs in the same project still happened
  assert.ok(existsSync(join(d, 'reports')))
  commit(sb, d)
  sb.ownerCall(core, 'org_reconcile', {apply: true})
  assert.ok(readFileSync(join(d, 'CLAUDE.md'), 'utf8').includes(`v=${D.version}`))
})

wrap('nested repository layout is resolved to the inner repository', async sb => {
  const core = sb.core(); sb.hour(0)
  const outer = plain(sb, 'gamma'), inner = join(outer, 'gamma'); mkdirSync(inner)
  sb.git(inner, 'init', '-q')
  const r = sb.ownerCall(core, 'org_reconcile', {apply: true})
  assert.equal(rec(r, 'gamma').layout, 'nested')
  assert.ok(existsSync(join(inner, 'CLAUDE.md')), 'repository root gets the block')
  assert.ok(existsSync(join(outer, 'CLAUDE.md')), 'the session start folder gets the block too')
  assert.ok(existsSync(join(inner, 'reports')) && !existsSync(join(outer, 'reports')), 'other files live in the repository')
})

wrap('acknowledgement and behavior verification are separate levels', async sb => {
  const core = sb.core(); sb.hour(0)
  const a = sb.project(core, 'alpha'), b = sb.project(core, 'beta')
  sb.ownerCall(core, 'org_reconcile', {apply: true})
  assert.equal(a.code('org_reconcile_ack', {version: '0.0.1'}), 'E_CONFLICT')
  assert.equal(a.code('org_reconcile_ack', {version: D.version, project: 'beta'}), 'E_FORBIDDEN')
  let r = sb.ownerCall(core, 'org_reconcile')
  assert.deepEqual(rec(r, 'alpha').levels, {distributed: true, acknowledged: false, verified_by_behavior: false})
  assert.equal(a.call('org_reconcile_ack', {version: D.version}).version, D.version)
  r = sb.ownerCall(core, 'org_reconcile')
  assert.deepEqual(rec(r, 'alpha').levels, {distributed: true, acknowledged: true, verified_by_behavior: false})
  assert.equal(rec(r, 'beta').levels.acknowledged, false)
  // a valid report inside the window
  const stamp = new Date((T0) * 1000).toISOString().slice(0, 13) + 'Z'
  writeFileSync(join(a.dir, 'reports', stamp + '.md'), '## Done\nx\n## Tests\nx\n## Blockers\nNone\n## Next\nx\n')
  r = sb.ownerCall(core, 'org_reconcile')
  assert.equal(rec(r, 'alpha').behavior.report.state, 'verified')
  assert.equal(rec(r, 'alpha').behavior.legislature.state, 'none')
  assert.equal(rec(r, 'alpha').behavior.lease.state, 'none')
  assert.equal(rec(r, 'alpha').levels.verified_by_behavior, false, 'no legislature participation yet')
  // a report missing sections is invalid; an old one is stale
  writeFileSync(join(a.dir, 'reports', stamp + '.md'), '## Done\nonly')
  assert.equal(rec(sb.ownerCall(core, 'org_reconcile'), 'alpha').behavior.report.state, 'invalid')
  sb.hour(10)
  writeFileSync(join(a.dir, 'reports', stamp + '.md'), '## Done\n## Tests\n## Blockers\n## Next\n')
  assert.equal(rec(sb.ownerCall(core, 'org_reconcile'), 'alpha').behavior.report.state, 'stale')
  // an old acknowledgement does not count after a doctrine change: other version rows are ignored
  core.db.prepare('DELETE FROM org_ack').run()
  assert.equal(rec(sb.ownerCall(core, 'org_reconcile'), 'alpha').levels.acknowledged, false)
})

wrap('the hourly drift check is a dry run by default and reaches the report as counts only', async sb => {
  const rdir = join(sb.root, 'rep')
  const c = JSON.parse(readFileSync(sb.paths.configFile, 'utf8')); c.reports = {dir: rdir}; c.schedule = {events: []}; writeFileSync(sb.paths.configFile, JSON.stringify(c))
  const core = sb.core(); sb.hour(0)
  const d = sb.project(core, 'alpha').dir
  core.tick()
  assert.ok(!existsSync(join(d, 'CLAUDE.md')), 'autoApply is off by default')
  const f = readdirSync(rdir).find(n => /^hourly-/.test(n))
  const body = readFileSync(join(rdir, f), 'utf8')
  assert.match(body, /## Org propagation \(doctrine v/)
  assert.match(body, /eligible projects: 1/)
  assert.ok(!body.slice(body.indexOf('## Org propagation')).includes('alpha'))
})

wrap('autoApply true lets the hourly check repair', async sb => {
  const c = JSON.parse(readFileSync(sb.paths.configFile, 'utf8')); c.reconcile = {classified: [], autoApply: true}; writeFileSync(sb.paths.configFile, JSON.stringify(c))
  const core = sb.core(); sb.hour(0)
  const d = sb.project(core, 'alpha').dir
  core.tick()
  assert.ok(existsSync(join(d, 'CLAUDE.md')))
})

wrap('mcp server check is report-only; report layouts are all accepted', async sb => {
  const core = sb.core(); sb.hour(0)
  const d = sb.project(core, 'alpha').dir
  const q = () => rec(sb.ownerCall(core, 'org_reconcile'), 'alpha')
  assert.equal(st(q(), 'mcp_server'), 'missing')
  writeFileSync(join(d, '.mcp.json'), JSON.stringify({mcpServers: {mrmanager: {command: 'node', args: ['x']}}}))
  assert.equal(st(q(), 'mcp_server'), 'blocked')
  mkdirSync(join(d, '.claude')); writeFileSync(join(d, '.claude', 'settings.local.json'), JSON.stringify({enabledMcpjsonServers: []}))
  assert.equal(st(q(), 'mcp_server'), 'blocked')
  const before = readFileSync(join(d, '.claude', 'settings.local.json'), 'utf8')
  sb.ownerCall(core, 'org_reconcile', {apply: true})
  assert.equal(readFileSync(join(d, '.claude', 'settings.local.json'), 'utf8'), before, 'settings are never edited')
  writeFileSync(join(d, '.claude', 'settings.local.json'), JSON.stringify({enabledMcpjsonServers: ['mrmanager']}))
  assert.equal(st(q(), 'mcp_server'), 'ok')
  const iso = new Date(T0 * 1000).toISOString(), day = iso.slice(0, 10), hh = iso.slice(11, 13)
  const body = '## Done\n## Tests\n## Blockers\n## Next\n'
  mkdirSync(join(d, 'reports'), {recursive: true})
  writeFileSync(join(d, 'reports', `${day}T${hh}Z.md`), body)
  assert.equal(q().behavior.report.state, 'verified')
  rmSyncAll(join(d, 'reports'))
  mkdirSync(join(d, 'reports'))
  writeFileSync(join(d, 'reports', `${day}T${hh}15Z.md`), body)
  assert.equal(q().behavior.report.state, 'verified')
  rmSyncAll(join(d, 'reports')); mkdirSync(join(d, 'reports', day), {recursive: true})
  writeFileSync(join(d, 'reports', day, `${hh}20Z.md`), body)
  assert.equal(q().behavior.report.state, 'verified')
  assert.equal(q().behavior.report.latest, `${day}/${hh}20Z.md`)
})
wrap('org_reconcile fails closed when reconcile.classified is not configured; the hourly check records a skip and reads nothing', async sb => {
  const rdir = join(sb.root, 'rep')
  const c = JSON.parse(readFileSync(sb.paths.configFile, 'utf8')); delete c.reconcile; c.reports = {dir: rdir}; c.schedule = {events: []}; writeFileSync(sb.paths.configFile, JSON.stringify(c))
  const core = sb.core(); sb.hour(0)
  const d = sb.project(core, 'alpha').dir
  assert.equal(orgConfig(JSON.parse(readFileSync(sb.paths.configFile, 'utf8'))).classifiedConfigured, false)
  let err; try { sb.ownerCall(core, 'org_reconcile') } catch (e) { err = e }
  assert.equal(err?.code, 'E_CONFIG'); assert.match(err.message, /set reconcile\.classified \(may be \[\]\) before running org propagation/)
  core.tick()
  assert.ok(!existsSync(join(d, 'CLAUDE.md')))
  const body = readFileSync(join(rdir, readdirSync(rdir).find(n => /^hourly-/.test(n))), 'utf8')
  assert.match(body, /## Org propagation\n- skipped: /)
  assert.ok(!body.includes('eligible projects'))
})

wrap('a dir whose database row resolves to strict is classified even when only the row (not the folder name) matches', async sb => {
  const c = JSON.parse(readFileSync(sb.paths.configFile, 'utf8')); c.reconcile = {classified: []}; c.classification_tiers = {strict: ['repos*']}; writeFileSync(sb.paths.configFile, JSON.stringify(c))
  const k = sb.core(); sb.hour(0)
  const a = sb.project(k, 'alpha')
  // the owner pattern matches the registered row's root basename, not the folder name 'alpha'
  const c2 = JSON.parse(readFileSync(sb.paths.configFile, 'utf8')); c2.classification_tiers = {strict: [a.id]}; writeFileSync(sb.paths.configFile, JSON.stringify(c2))
  writeFileSync(join(a.dir, 'CLAUDE.md'), 'untouched')
  const r = sb.ownerCall(sb.core(), 'org_reconcile', {apply: true})
  assert.deepEqual(r.classified.map(x => x.project), ['alpha'])
  assert.equal(r.projects.length, 0)
  assert.equal(readFileSync(join(a.dir, 'CLAUDE.md'), 'utf8'), 'untouched')
})

test('hourly report validation: at least 2 of done/tests/blockers/next, headings or list items, case-insensitive', () => {
  assert.deepEqual(reportSections('## done\nx\n## NEXT\ny'), ['done', 'next'])
  assert.deepEqual(reportSections('- **Tests**: ok\n* Blockers: none\n'), ['tests', 'blockers'])
  assert.deepEqual(reportSections('Done everything\n'), [])
  assert.deepEqual(reportSections('## Done\n'), ['done'])
})

wrap('report files need a UTC timestamp name and 2 sections; README and templates never count', async sb => {
  const core = sb.core(); sb.hour(0)
  const a = sb.project(core, 'alpha')
  const iso = new Date(T0 * 1000).toISOString(), stampName = iso.slice(0, 13) + 'Z.md'
  const dir = join(a.dir, 'reports'); mkdirSync(dir, {recursive: true})
  writeFileSync(join(dir, 'README.md'), '## Done\n## Tests\n## Blockers\n## Next\n')
  writeFileSync(join(dir, 'REPORTING.md'), '## Done\n## Tests\n## Blockers\n## Next\n')
  writeFileSync(join(dir, 'report.md'), '## Done\n## Tests\n')
  assert.equal(checkReports(a.dir, T0, 10800).state, 'none')
  writeFileSync(join(dir, stampName), '## Done\nx\n')
  assert.equal(checkReports(a.dir, T0, 10800).state, 'invalid')
  writeFileSync(join(dir, stampName), '- Done: x\n- tests: y\n')
  assert.equal(checkReports(a.dir, T0, 10800).state, 'verified')
})

wrap('ci_report_filter is report-only: unfiltered push/pull_request workflows are flagged, filtered ones pass, nothing is edited', async sb => {
  const k = sb.core(); sb.hour(0)
  const wf = (name, text) => { const d = join(plain(sb, name), '.github', 'workflows'); mkdirSync(d, {recursive: true}); writeFileSync(join(d, 'ci.yml'), text); return join(d, 'ci.yml') }
  const bad = wf('nofilter', 'name: ci\non:\n  push:\n    branches: [main]\n  pull_request:\njobs: {}\n')
  wf('filtered', 'name: ci\non:\n  push:\n    paths-ignore: [\'**/*.md\']\n  pull_request:\n    paths-ignore: [\'**/*.md\']\njobs: {}\n')
  wf('manual', 'name: ci\non:\n  workflow_dispatch:\njobs: {}\n')
  wf('inline', 'name: ci\non: [push, pull_request]\njobs: {}\n')
  plain(sb, 'nowf')
  const before = readFileSync(bad, 'utf8')
  const r = sb.ownerCall(k, 'org_reconcile', {apply: true})
  assert.equal(st(rec(r, 'nofilter'), 'ci_report_filter'), 'missing')
  assert.match(rec(r, 'nofilter').requirements.find(q => q.id === 'ci_report_filter').reason, /paths-ignore/)
  assert.equal(st(rec(r, 'inline'), 'ci_report_filter'), 'missing')
  for (const n of ['filtered', 'manual', 'nowf']) assert.equal(st(rec(r, n), 'ci_report_filter'), 'ok', n)
  assert.equal(readFileSync(bad, 'utf8'), before, 'workflows are never edited')
  assert.equal(rec(r, 'nofilter').requirements.find(q => q.id === 'ci_report_filter').repairable, false)
})

test('doctrine 1.1.0 lists ci_report_filter with its template and no repair', () => {
  assert.equal(D.version, '1.1.0')
  const q = D.requirements.find(r => r.id === 'ci_report_filter')
  assert.equal(q.repair, null)
  assert.match(D.templates['ci-report-only-filter.md'], /paths-ignore/)
  assert.match(D.templates['ci-report-only-filter.md'], /v1\.1\.0/)
})

wrap('a current block in the untracked CLAUDE.local.md satisfies the CLAUDE.md requirement; tracked CLAUDE.md is left alone', async sb => {
  const core = sb.core(); sb.hour(0)
  const d = sb.project(core, 'alpha').dir
  writeFileSync(join(d, 'CLAUDE.md'), '# Public\n'); commit(sb, d)
  sb.ownerCall(core, 'org_reconcile', {apply: true})
  const withBlock = readFileSync(join(d, 'CLAUDE.md'), 'utf8')
  assert.ok(withBlock.includes(`v=${D.version}`))
  writeFileSync(join(d, 'CLAUDE.local.md'), withBlock.replace('# Public\n', '# Local\n'))
  writeFileSync(join(d, 'CLAUDE.md'), '# Public\n'); commit(sb, d)
  const q = rec(sb.ownerCall(core, 'org_reconcile'), 'alpha').requirements.find(x => x.id === 'org_directives')
  assert.equal(q.state, 'ok'); assert.match(q.reason, /CLAUDE\.local\.md/)
  sb.ownerCall(core, 'org_reconcile', {apply: true})
  assert.equal(readFileSync(join(d, 'CLAUDE.md'), 'utf8'), '# Public\n', 'tracked file not rewritten')
  // an outdated local block does not count: the requirement falls back to CLAUDE.md
  writeFileSync(join(d, 'CLAUDE.local.md'), withBlock.replace(`v=${D.version}`, 'v=0.1.0'))
  assert.notEqual(st(rec(sb.ownerCall(core, 'org_reconcile'), 'alpha'), 'org_directives'), 'ok')
})
