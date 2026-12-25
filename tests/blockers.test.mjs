// Blocker consolidation: pure parsing fixtures plus the owner-only rollup over synthetic project directories.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseBlockers, tokens, normalise, similarity, groupBlockers, rollup, ownerDependent, isValidReport, toMarkdown} from '../lib/blockers.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import {sandbox, T0} from './helpers/sandbox.mjs'

const REPORT = b => `# Hourly report\n\n## Done\n- x\n\n## Tests\n- ok\n\n${b}\n\n## Next\n- y\n`

test('parse: heading form, bullets, continuation lines, case-insensitive, stops at next heading', () => {
  const t = REPORT('## BLOCKERS\n- Worker alpha is unavailable\n- [ ] Waiting for **owner** approval of the\n  new budget\n1. `deploy` token expired\n')
  assert.deepEqual(parseBlockers(t), ['Worker alpha is unavailable', 'Waiting for owner approval of the new budget', 'deploy token expired'])
  assert.ok(isValidReport(t)); assert.ok(!isValidReport('## Done\n## Tests\n## Next'))
})
test('parse: bold label forms, inline and block, ends at next bold label', () => {
  assert.deepEqual(parseBlockers('**Done:** a\n**Blockers:** the build host is offline\n**Next:** b'), ['the build host is offline'])
  assert.deepEqual(parseBlockers('**blockers**\n- one thing\n- two thing\n\n**Next**\n- not a blocker'), ['one thing', 'two thing'])
  assert.deepEqual(parseBlockers('Intro\n\n**Blockers**\nLine one\nLine two\n## Next\nx'), ['Line one', 'Line two'])
})
test('parse: none-style content, no section, fenced code and non-strings yield nothing', () => {
  for (const b of ['None', 'none.', 'n/a', 'No blockers', '- None', '- N/A']) assert.deepEqual(parseBlockers(REPORT('## Blockers\n' + b)), [], b)
  assert.deepEqual(parseBlockers('## Done\n- x\n'), [])
  assert.deepEqual(parseBlockers(null), []); assert.deepEqual(parseBlockers(42), [])
  assert.deepEqual(parseBlockers('```\n## Blockers\n- fake\n```\n'), [])
  assert.deepEqual(parseBlockers('## Blockers\n' + '- ' + 'x'.repeat(900)).map(s => s.length), [300])
})
test('normalise and similarity: token sets ignore case, punctuation, stop words and plurals', () => {
  assert.equal(normalise('The Worker, "alpha" is unavailable!'), normalise('worker alpha unavailable'))
  assert.deepEqual([...tokens('Builds waiting')].sort(), ['build'])
  assert.equal(similarity('worker alpha unavailable', 'Worker Alpha is unavailable.'), 1)
  assert.ok(similarity('worker alpha unavailable', 'worker alpha down') < 0.6)
  assert.equal(similarity('', 'x'), 0)
})
test('owner dependence: mentions of owner, approval, sign-off', () => {
  for (const s of ['Owner approval pending', 'needs sign-off', 'awaiting approved budget', 'owner decision']) assert.ok(ownerDependent(s), s)
  for (const s of ['worker alpha unavailable', 'tests flaky', 'downtown outage']) assert.ok(!ownerDependent(s), s)
})
test('grouping: shared across projects at >= 0.6, not below, deterministic, same project counted once', () => {
  const e = [
    {project: 'p1', item: 'Worker alpha unavailable'}, {project: 'p2', item: 'worker alpha is unavailable'},
    {project: 'p3', item: 'Owner approval pending for budget'}, {project: 'p1', item: 'owner approval pending for budget!'},
    {project: 'p2', item: 'Worker alpha unavailable'},
    {project: 'p3', item: 'worker beta flaky tests'}]
  const g = groupBlockers(e)
  assert.equal(g.length, 3)
  assert.deepEqual(g.find(x => /alpha/.test(x.item)).projects, ['p1', 'p2'])
  assert.equal(g.find(x => /alpha/.test(x.item)).shared, true)
  const ob = g.find(x => /approval/.test(x.item)); assert.deepEqual([ob.projects, ob.owner_dependent], [['p1', 'p3'], true])
  const lone = g.find(x => /beta/.test(x.item)); assert.equal(lone.shared, false)
  assert.deepEqual(groupBlockers(e), g)
  assert.deepEqual(groupBlockers(e.slice().reverse()).map(x => x.count).sort(), g.map(x => x.count).sort())
})
test('rollup and markdown', () => {
  const r = rollup([{project: 'p1', text: REPORT('## Blockers\n- Worker alpha unavailable\n- Owner approval pending'), report: 'a.md', age_s: 10}, {project: 'p2', text: REPORT('## Blockers\nNone'), report: 'b.md', age_s: 5},
    {project: 'p3', text: REPORT('## Blockers\n- worker alpha unavailable'), report: 'c.md', age_s: 5}])
  assert.equal(r.totals.projects_with_blockers, 2); assert.equal(r.totals.shared_groups, 1); assert.equal(r.totals.owner_dependent_groups, 1)
  const md = toMarkdown({...r, reports_read: 3, classified: 0, skipped: []})
  assert.match(md, /## Shared across projects\n- Worker alpha unavailable — p1, p3/); assert.match(md, /\*\*\[owner\]\*\* Owner approval pending/)
})

test('registry: owner-only, never on MCP', () => {
  assert.equal(OPS.blockers_rollup.auth, 'owner')
  assert.ok(!mcpTools().some(t => t.name === 'blockers_rollup'))
})

test('op: newest valid report per eligible project; classified, stale and invalid are not used; owner token required', async () => {
  const sb = await sandbox({tag: 'mr-blk-', config: {reconcile: {classified: ['secret*']}}})
  try {
    const core = sb.core(); sb.setClock(T0 + 3600)
    const now = T0 + 3600
    const stamp = s => new Date(s * 1000).toISOString().slice(0, 13) + 'Z'
    const mk = (name, files) => {
      const d = join(sb.root, 'repos', name); mkdirSync(join(d, 'reports'), {recursive: true})
      for (const [s, text] of files) writeFileSync(join(d, 'reports', stamp(s) + '.md'), text)
    }
    mk('alpha', [[now - 7200, REPORT('## Blockers\n- old stuff only')], [now - 600, REPORT('## Blockers\n- Worker one unavailable\n- Owner approval pending')]])
    mk('beta', [[now - 600, REPORT('## Blockers\n- worker one unavailable')], [now, '# partial report\nno sections']])
    mk('gamma', [[now - 5 * 3600, REPORT('## Blockers\n- stale thing')]])
    mk('secretproj', [[now - 600, REPORT('## Blockers\n- CLASSIFIED-ITEM')]])
    mkdirSync(join(sb.root, 'repos', 'delta'), {recursive: true})
    const r = sb.ownerCall(core, 'blockers_rollup')
    assert.equal(r.reports_read, 2); assert.equal(r.classified, 1)
    assert.deepEqual(r.skipped.map(s => [s.project, s.reason]).sort(), [['delta', 'no_reports'], ['gamma', 'stale_report']])
    assert.deepEqual(r.shared.map(g => g.projects), [['alpha', 'beta']])
    assert.equal(r.owner_dependent.length, 1)
    assert.ok(!JSON.stringify(r).includes('CLASSIFIED-ITEM') && !JSON.stringify(r).includes('secretproj'))
    assert.ok(!r.markdown.includes('old stuff')); assert.match(r.markdown, /^# Blockers rollup/)
    const a = sb.project(core, 'alpha')
    assert.equal(a.code('blockers_rollup'), 'E_FORBIDDEN')
  } finally { await sb.cleanup() }
})
