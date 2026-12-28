// Repository health report: temp git repos, generic names. The report must never modify anything.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {OPS, mcpTools} from '../lib/ops.mjs'
import {repoHealthAll, parseWorktrees, parseCountObjects, repoHealthConfig, renderText, git, peakConcurrency} from '../lib/repohealth.mjs'
import {sandbox} from './helpers/sandbox.mjs'

const G = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']})
const NOW = () => Math.floor(Date.now() / 1000)
const db = {prepare() { throw new Error('no db') }}
const norm = s => s.replace(/\\/g, '/')

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'mr-rh-')), root = join(base, 'projects')
  const wts = join(base, 'wts')
  mkdirSync(root); mkdirSync(wts)
  const mk = name => { const d = join(root, name); mkdirSync(d); G(d, 'init', '-q', '-b', 'main'); writeFileSync(join(d, 'a.txt'), 'a\n'); G(d, 'add', '-A'); G(d, 'commit', '-q', '-m', 'init'); return d }
  const alpha = mk('alpha')
  writeFileSync(join(alpha, '.gitignore'), 'node_modules/\n'); G(alpha, 'add', '-A'); G(alpha, 'commit', '-q', '-m', 'ignore')
  G(alpha, 'worktree', 'add', '-q', '-b', 'merged-wt', join(wts, 'merged'))
  G(alpha, 'worktree', 'add', '-q', '-b', 'dirty-wt', join(wts, 'dirty')); writeFileSync(join(wts, 'dirty', 'scratch.txt'), 'x')
  G(alpha, 'worktree', 'add', '-q', '-b', 'ahead-wt', join(wts, 'ahead')); writeFileSync(join(wts, 'ahead', 'n.txt'), 'n'); G(join(wts, 'ahead'), 'add', '-A'); G(join(wts, 'ahead'), 'commit', '-q', '-m', 'work')
  G(alpha, 'worktree', 'add', '-q', '-b', 'gone-wt', join(wts, 'gone')); rmSync(join(wts, 'gone'), {recursive: true, force: true})
  G(alpha, 'worktree', 'add', '-q', '-b', 'locked-wt', join(wts, 'locked')); G(alpha, 'worktree', 'lock', join(wts, 'locked'))
  G(alpha, 'branch', 'old-merged')
  mkdirSync(join(alpha, 'node_modules', 'pkg'), {recursive: true}); writeFileSync(join(alpha, 'node_modules', 'pkg', 'i.js'), 'x'.repeat(5000))
  mkdirSync(join(alpha, 'dist')); writeFileSync(join(alpha, 'dist', 'o.js'), 'y'.repeat(100))
  writeFileSync(join(alpha, 'a.txt'), 'changed\n'); G(alpha, 'stash')
  const secret = mk('secretproj')
  G(secret, 'worktree', 'add', '-q', '-b', 'sw', join(wts, 'secretwt'))
  mk('beta')   // a second, boring repository
  mkdirSync(join(root, 'plain'))                       // no repository
  return {base, root, alpha, wts, cfg: stale => ({reconcile: {projects_root: root, classified: ['secret*']}, repo_health: {stale_days: stale, scan_budget_ms: 600000}})}   // the 2.5 s default is a report bound: a loaded host would truncate the sizes asserted here
}
const snapshot = f => {
  const out = []
  const walk = d => { for (const e of readdirSync(d, {withFileTypes: true})) { const p = join(d, e.name); out.push(p + ':' + (e.isDirectory() ? 'd' : statSync(p).size)); if (e.isDirectory()) walk(p) } }
  walk(f.base)
  return out.sort().join('\n') + G(f.alpha, 'worktree', 'list', '--porcelain') + G(f.alpha, 'branch', '--list') + G(f.alpha, 'stash', 'list')
}

test('parsers', () => {
  const w = parseWorktrees('worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /w\nHEAD def\ndetached\nlocked why\nprunable gone\n')
  assert.equal(w.length, 2); assert.equal(w[0].branch, 'main'); assert.ok(w[1].detached && w[1].locked && w[1].prunable)
  const c = parseCountObjects('count: 7000\nsize: 2048\nin-pack: 10\npacks: 2\nsize-pack: 1024\nprune-packable: 0\ngarbage: 0\nsize-garbage: 0\n')
  assert.equal(c.total_bytes, 3072 * 1024); assert.equal(c.gc_advisable, true); assert.match(c.gc_reasons[0], /7000 loose/)
  assert.equal(parseCountObjects('count: 3\nsize: 4\npacks: 1\nsize-pack: 4\n').gc_advisable, false)
  assert.equal(repoHealthConfig({}).staleDays, 3); assert.equal(repoHealthConfig({repo_health: {stale_days: 9}}).staleDays, 9)
})

test('op is owner only and never on MCP', () => {
  assert.equal(OPS.repo_health.auth, 'owner')
  assert.ok(!mcpTools().some(t => t.name === 'repo_health'))
})

test('report finds abandoned worktrees, merged branches, generated dirs, stash; modifies nothing; classified never read', async () => {
  const f = fixture()
  try {
    const before = snapshot(f)
    const calls = []
    const run = (cwd, args, o) => { calls.push([cwd, args]); return git(cwd, args, o) }
    const r = await repoHealthAll({db, cfg: f.cfg(0), now: NOW, run})
    assert.equal(snapshot(f), before)                                   // nothing changed
    assert.equal(r.report_only, true)
    assert.equal(r.classified, 1)
    assert.deepEqual(r.projects.map(p => p.project), ['alpha', 'beta', 'plain'])
    assert.ok(!calls.some(([cwd]) => /secret/i.test(cwd)))              // classified: never read
    assert.ok(!JSON.stringify(r).includes('secretproj'))
    const forbidden = new Set(['fetch', 'gc', 'prune', 'pull', 'checkout', 'remove', 'add', 'commit', 'reset', 'clean', 'push'])
    for (const [, a] of calls) { assert.ok(!forbidden.has(a[0]), a.join(' ')); assert.ok(!(a[0] === 'worktree' && a[1] !== 'list')); assert.ok(!(a[0] === 'stash' && a[1] !== 'list')) }
    assert.equal(r.projects[2].state, 'no_repo')
    const a = r.projects[0], by = n => a.worktrees.find(w => norm(w.path).endsWith('/' + n))
    assert.equal(a.state, 'ok'); assert.equal(a.default_branch, 'main')
    assert.equal(a.worktrees[0].main, true); assert.equal(a.worktrees[0].abandoned_candidate, false)
    assert.equal(by('merged').abandoned_candidate, true)
    assert.equal(by('dirty').dirty, true); assert.equal(by('dirty').abandoned_candidate, false)
    assert.equal(by('ahead').merged, false); assert.equal(by('ahead').abandoned_candidate, false)
    assert.equal(by('gone').prunable, true); assert.equal(by('gone').abandoned_candidate, true)
    assert.equal(by('locked').locked, true); assert.equal(by('locked').abandoned_candidate, false)
    assert.ok(a.merged_branches.names.includes('old-merged'))
    assert.ok(!a.merged_branches.names.includes('merged-wt'))           // checked out in a worktree
    assert.ok(!a.merged_branches.names.includes('main'))
    assert.equal(a.health.stash_count, 1); assert.equal(a.health.detached_head, false); assert.equal(a.health.upstream, false)
    assert.ok(a.storage.total_bytes > 0)
    const nm = a.generated.dirs.find(d => d.path === 'node_modules'), dist = a.generated.dirs.find(d => d.path === 'dist')
    assert.equal(nm.state, 'ignored'); assert.ok(nm.bytes >= 5000); assert.equal(dist.state, 'untracked')
    assert.equal(a.generated.dirs[0].path, 'node_modules')              // largest first
    assert.equal(r.totals.abandoned_candidates, 2); assert.equal(r.totals.prunable, 1)
    const cmds = r.suggested_commands.join('\n')
    assert.match(cmds, /worktree remove .*merged/); assert.match(cmds, /worktree prune/); assert.match(cmds, /branch -d old-merged/)
    assert.ok(!/worktree remove .*(dirty|ahead|locked)/.test(cmds))
    assert.match(renderText(r), /REPORT ONLY/); assert.match(renderText(r), /ABANDONED\?/)
  } finally { rmSync(f.base, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}) }
})

test('stale_days keeps a recent clean merged worktree out of the candidates; --project filters', async () => {
  const f = fixture()
  try {
    const r = await repoHealthAll({db, cfg: f.cfg(3), now: NOW})
    const w = r.projects[0].worktrees.find(x => norm(x.path).endsWith('/merged'))
    assert.equal(w.abandoned_candidate, false)
    assert.equal(r.projects[0].worktrees.find(x => x.prunable).abandoned_candidate, true)   // prunable ignores age
    const one = await repoHealthAll({db, cfg: f.cfg(3), now: NOW, only: 'BETA'})
    assert.deepEqual(one.projects.map(p => p.project), ['beta'])
    const none = await repoHealthAll({db, cfg: f.cfg(3), now: NOW, only: 'secretproj'})
    assert.deepEqual(none.projects, []); assert.equal(none.classified, 1)
  } finally { rmSync(f.base, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}) }
})

test('git runs at most two at a time; a missing projects root is reported', async () => {
  const f = fixture()
  try {
    await repoHealthAll({db, cfg: f.cfg(0), now: NOW})
    await Promise.all(Array.from({length: 8}, () => git(f.alpha, ['--version'])))
    assert.equal(peakConcurrency(), 2)
    const e = await repoHealthAll({db, cfg: {reconcile: {}}, now: NOW})
    assert.equal(e.error, 'projects_root_not_configured')
  } finally { rmSync(f.base, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}) }
})
test('through the daemon: owner op works', async () => {
  const sb = await sandbox({tag: 'mr-rh-op-'})
  try {
    const k = sb.core()
    const r = await sb.ownerCall(k, 'repo_health')
    assert.equal(r.report_only, true)
    assert.ok(Array.isArray(r.projects))
  } finally { await sb.cleanup() }
})
