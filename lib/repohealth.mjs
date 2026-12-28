// Repository health report (docs/REPO-HEALTH.md): abandoned worktrees, storage hygiene, repository health. REPORT ONLY.
// Every git call is read-only (no fetch, no gc, no prune, no checkout), runs with execFile (no shell) under a timeout,
// with GIT_OPTIONAL_LOCKS=0 so even `status` never rewrites the index. At most 2 git processes run at once. Eligibility and
// classified handling are shared with org propagation (lib/orgprop.mjs): a classified or excluded project is never read.
// Suggested commands are text for the owner or project to run; MrManager never executes them.
import {execFile} from 'node:child_process'
import {existsSync, statSync} from 'node:fs'
import {readdir, lstat} from 'node:fs/promises'
import {basename, join, resolve, sep} from 'node:path'
import {orgConfig, listProjectDirs, isClassified, resolveRoot, rowsOf, pkey} from './orgprop.mjs'

const GIT_TIMEOUT_MS = 15000
const MAX_BUF = 4 * 1024 * 1024
const CONCURRENCY = 2
const GENERATED = new Set(['node_modules', 'target', 'dist', 'build', '.venv'])
const SCAN = {depth: 3, findEntries: 4000, sizeEntries: 60000, budgetMs: 2500, keep: 5}
const MAX_BRANCHES = 50
const GC_LOOSE = 6700, GC_PACKS = 50   // git's own gc.auto and gc.autoPackLimit defaults

export function repoHealthConfig(cfg) {
  const r = cfg?.repo_health ?? {}
  const num = (v, d, lo, hi) => Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d
  return {staleDays: num(r.stale_days, 3, 0, 3650), scanBudgetMs: num(r.scan_budget_ms, SCAN.budgetMs, 100, 600000)}
}

// ---------- read-only git runner with a 2-slot limiter ----------
let active = 0
const waiting = []
let peak = 0
export const peakConcurrency = () => peak
const slot = () => new Promise(ok => { if (active < CONCURRENCY) { active++; peak = Math.max(peak, active); ok() } else waiting.push(ok) })
const release = () => { const n = waiting.shift(); if (n) n(); else active-- }
// -> {ok, code, out}. Never throws.
export async function git(cwd, args, {timeout = GIT_TIMEOUT_MS} = {}) {
  await slot()
  try {
    return await new Promise(done => {
      execFile('git', ['--no-optional-locks', '-C', cwd, ...args], {encoding: 'utf8', timeout, windowsHide: true, maxBuffer: MAX_BUF,
        env: {...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C'}}, (err, out) => {
        done(err ? {ok: false, code: typeof err.code === 'number' ? err.code : null, out: String(out ?? '')} : {ok: true, code: 0, out})
      })
    })
  } finally { release() }
}

// ---------- parsers (pure) ----------
export function parseWorktrees(text) {
  const list = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const w = {path: null, head: null, branch: null, detached: false, bare: false, locked: false, prunable: false}
    for (const line of block.split(/\r?\n/)) {
      const [k, ...v] = line.split(' '), val = v.join(' ')
      if (k === 'worktree') w.path = val
      else if (k === 'HEAD') w.head = val
      else if (k === 'branch') w.branch = val.replace(/^refs\/heads\//, '')
      else if (k === 'detached') w.detached = true
      else if (k === 'bare') w.bare = true
      else if (k === 'locked') w.locked = true
      else if (k === 'prunable') w.prunable = true
    }
    if (w.path) list.push(w)
  }
  return list
}
// `git count-objects -v` reports sizes in KiB.
export function parseCountObjects(text) {
  const o = {}
  for (const line of text.split(/\r?\n/)) { const m = /^([a-z-]+):\s*(\d+)/.exec(line); if (m) o[m[1]] = Number(m[2]) }
  const loose = o.count ?? 0, packs = o.packs ?? 0, garbage = o.garbage ?? 0
  const reasons = []
  if (loose >= GC_LOOSE) reasons.push(`${loose} loose objects (git auto-gc threshold ${GC_LOOSE})`)
  if (packs >= GC_PACKS) reasons.push(`${packs} pack files (git auto-gc threshold ${GC_PACKS})`)
  if (garbage > 0) reasons.push(`${garbage} garbage file(s) in the object store`)
  return {loose_objects: loose, loose_bytes: (o.size ?? 0) * 1024, packs, pack_bytes: (o['size-pack'] ?? 0) * 1024, in_pack_objects: o['in-pack'] ?? 0,
    garbage, prune_packable: o['prune-packable'] ?? 0, total_bytes: ((o.size ?? 0) + (o['size-pack'] ?? 0)) * 1024, gc_advisable: reasons.length > 0, gc_reasons: reasons}
}

// ---------- bounded filesystem scan for generated directories ----------
async function findGenerated(root, deadline) {
  const found = []
  let seen = 0
  const walk = async (dir, depth) => {
    if (depth > SCAN.depth || seen > SCAN.findEntries || Date.now() > deadline) return
    let ents
    try { ents = await readdir(dir, {withFileTypes: true}) } catch { return }
    for (const e of ents) {
      if (++seen > SCAN.findEntries) return
      if (!e.isDirectory() || e.isSymbolicLink() || e.name === '.git') continue
      if (GENERATED.has(e.name)) found.push(join(dir, e.name))
      else await walk(join(dir, e.name), depth + 1)
    }
  }
  await walk(root, 0)
  return found
}
async function sizeOf(dir, st) {
  let bytes = 0, files = 0
  const stack = [dir]
  while (stack.length) {
    if (st.entries > SCAN.sizeEntries || Date.now() > st.deadline) { st.truncated = true; break }
    let ents
    try { ents = await readdir(stack.pop(), {withFileTypes: true}) } catch { continue }
    const dirs = []
    for (const e of ents) {
      st.entries++
      if (e.isSymbolicLink()) continue
      const p = join(e.parentPath ?? e.path ?? dir, e.name)
      if (e.isDirectory()) dirs.push(p)
      else { try { bytes += (await lstat(p)).size; files++ } catch {} }
    }
    stack.push(...dirs)
  }
  return {bytes, files}
}
export async function scanGenerated(root, {run = git, budgetMs = SCAN.budgetMs} = {}) {
  const deadline = Date.now() + budgetMs, st = {entries: 0, truncated: false, deadline}, out = []
  const rootN = resolve(root)
  for (const abs of await findGenerated(rootN, deadline)) {
    const rel = abs.slice(rootN.length + 1).split(sep).join('/')
    const tracked = await run(rootN, ['ls-files', '-z', '--', rel + '/'])
    if (!tracked.ok || tracked.out.length) continue   // tracked content (or unknown) is not "generated and untracked"
    const ig = await run(rootN, ['check-ignore', '-q', '--', rel + '/'])
    const {bytes, files} = await sizeOf(abs, st)
    out.push({path: rel, bytes, files, state: ig.ok ? 'ignored' : 'untracked'})
  }
  out.sort((a, b) => b.bytes - a.bytes)
  return {dirs: out.slice(0, SCAN.keep), total_bytes: out.reduce((a, d) => a + d.bytes, 0), count: out.length, truncated: st.truncated || Date.now() > deadline}
}

// ---------- per-repository ----------
async function defaultRefs(root, mainBranch) {
  const refs = []
  const o = await git(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'])
  if (o.ok && o.out.trim()) refs.push(o.out.trim())
  for (const b of ['main', 'master', 'trunk', 'develop']) if ((await git(root, ['rev-parse', '--verify', '-q', `refs/heads/${b}`])).ok) { refs.push(b); break }
  if (!refs.length && mainBranch) refs.push(mainBranch)
  const local = refs.find(r => !r.startsWith('origin/')) ?? refs[0] ?? null
  return {refs, name: local ? local.replace(/^origin\//, '') : null}
}
async function isMerged(root, sha, refs) {
  if (!refs.length) return null
  let unknown = false
  for (const r of refs) {
    const x = await git(root, ['merge-base', '--is-ancestor', sha, r])
    if (x.ok) return true
    if (x.code !== 1) unknown = true
  }
  return unknown ? null : false
}
const dayAge = (t, now) => t == null ? null : Math.max(0, Math.floor((now - t) / 86400))
const safeArg = s => /^[A-Za-z0-9._\/:@+=,~ \\()-]+$/.test(s) && !s.includes('  ')
const q = s => `"${s}"`

export async function repoHealthOf(root, {now, staleDays, scanBudgetMs, run = git}) {
  const out = {root, state: 'ok'}
  const wt = await run(root, ['worktree', 'list', '--porcelain'])
  if (!wt.ok) return {...out, state: 'unreadable', reason: 'git worktree list failed (not a repository, or git unavailable)'}
  const trees = parseWorktrees(wt.out)
  const main = trees[0]
  const {refs, name: defName} = await defaultRefs(root, main?.branch)
  out.default_branch = defName
  const commit = async sha => { const r = await run(root, ['log', '-1', '--format=%ct', sha]); const n = Number(r.out.trim()); return r.ok && Number.isFinite(n) && r.out.trim() ? n : null }

  const worktrees = [], commands = []
  let pruneAdded = false
  for (const [i, w] of trees.entries()) {
    const isMain = i === 0
    const rec = {path: w.path, main: isMain, branch: w.branch, detached: w.detached, locked: w.locked, prunable: w.prunable, head: w.head?.slice(0, 12) ?? null}
    rec.last_commit_age_days = w.head && !w.bare ? dayAge(await commit(w.head), now) : null
    if (!w.bare && !w.prunable && existsSync(w.path)) {
      const s = await run(w.path, ['status', '--porcelain=v1', '--untracked-files=normal'])
      rec.dirty = s.ok ? s.out.split('\n').filter(Boolean).length > 0 : null
    } else rec.dirty = null
    rec.merged = w.head && !w.bare ? await isMerged(root, w.head, refs) : null
    rec.abandoned_candidate = !isMain && !w.bare && !w.locked && (w.prunable || (rec.dirty === false && rec.merged === true && rec.last_commit_age_days !== null && rec.last_commit_age_days >= staleDays))
    if (rec.abandoned_candidate) {
      rec.why = w.prunable ? 'prunable (its directory is gone)' : `clean, merged into ${defName}, last commit ${rec.last_commit_age_days}d ago`
      if (w.prunable) { if (!pruneAdded) { commands.push(`git -C ${q(root)} worktree prune --dry-run -v`, `git -C ${q(root)} worktree prune`); pruneAdded = true } }
      else if (safeArg(w.path) && safeArg(root)) commands.push(`git -C ${q(root)} worktree remove ${q(w.path)}`)
      else commands.push(`# worktree path has unusual characters; remove it by hand: ${basename(w.path)}`)
    }
    worktrees.push(rec)
  }
  out.worktrees = worktrees

  // branches merged but not deleted (never the default branch, never one checked out in a worktree)
  let merged = []
  if (refs.length) {
    const checkedOut = new Set(trees.map(t => t.branch).filter(Boolean))
    const seen = new Set()
    for (const r of refs) {
      const b = await run(root, ['for-each-ref', `--merged=${r}`, '--format=%(refname:short)', 'refs/heads/'])
      for (const n of b.out.split('\n').map(s => s.trim()).filter(Boolean)) if (n !== defName && !checkedOut.has(n)) seen.add(n)
    }
    merged = [...seen].sort()
  }
  out.merged_branches = {count: merged.length, names: merged.slice(0, MAX_BRANCHES)}
  for (const n of merged.slice(0, MAX_BRANCHES)) commands.push(/^[A-Za-z0-9._\/-]+$/.test(n) ? `git -C ${q(root)} branch -d ${n}` : `# branch has unusual characters; delete it by hand`)

  // storage
  const co = await run(root, ['count-objects', '-v'])
  out.storage = co.ok ? parseCountObjects(co.out) : null
  if (out.storage?.gc_advisable) commands.push(`git -C ${q(root)} gc`)
  out.generated = await scanGenerated(root, {run, budgetMs: scanBudgetMs})

  // health
  const mainRec = worktrees[0] ?? {}
  const gd = await run(root, ['rev-parse', '--git-common-dir'])
  let fetchAge = null
  if (gd.ok) { try { fetchAge = dayAge(Math.floor(statSync(join(resolve(root, gd.out.trim()), 'FETCH_HEAD')).mtimeMs / 1000), now) } catch {} }
  const ab = await run(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
  let ahead = null, behind = null, upstream = null
  if (ab.ok) { const [a, b] = ab.out.trim().split(/\s+/).map(Number); ahead = a; behind = b; upstream = true } else upstream = false
  const stash = await run(root, ['stash', 'list'])
  out.health = {detached_head: !!mainRec.detached, upstream, ahead, behind, last_fetch_age_days: fetchAge, stash_count: stash.ok ? stash.out.split('\n').filter(Boolean).length : null}
  out.suggested_commands = commands
  return out
}

// ---------- the report ----------
async function pool(items, n, fn) {
  const res = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({length: Math.min(n, items.length)}, async () => { for (;;) { const k = i++; if (k >= items.length) return; res[k] = await fn(items[k]) } }))
  return res
}
export async function repoHealthAll({db, cfg, now, only = null, run = git} = {}) {
  const oc = orgConfig(cfg), rc = repoHealthConfig(cfg), t = now()
  const out = {generated: t, report_only: true, stale_days: rc.staleDays, projects: [], classified: 0, excluded: {}}
  const listing = listProjectDirs(oc)
  if (listing.error) return {...out, error: listing.error, totals: totalsOf(out)}
  out.excluded = listing.excluded
  const rows = rowsOf(db), todo = []
  for (const name of listing.eligible) {
    const dirKey = pkey(join(oc.projectsRoot, name))
    const mine = rows.filter(r => { const k = pkey(r.root); return k === dirKey || k.startsWith(dirKey + sep) })
    if (isClassified(oc, name, mine, cfg)) { out.classified++; continue }   // not read
    if (only && name.toLowerCase() !== String(only).toLowerCase()) continue
    todo.push(name)
  }
  out.projects = await pool(todo, CONCURRENCY, async name => {
    const {root} = resolveRoot(join(oc.projectsRoot, name))
    if (!existsSync(join(root, '.git'))) return {project: name, state: 'no_repo'}
    try { return {project: name, ...(await repoHealthOf(root, {now: t, staleDays: rc.staleDays, scanBudgetMs: rc.scanBudgetMs, run}))} }
    catch (e) { return {project: name, state: 'error', reason: String(e?.code ?? 'error')} }
  })
  out.totals = totalsOf(out)
  out.suggested_commands = out.projects.flatMap(p => p.suggested_commands ?? [])
  return out
}
function totalsOf(out) {
  const ps = out.projects.filter(p => p.state === 'ok'), sum = f => ps.reduce((a, p) => a + (f(p) ?? 0), 0)
  return {eligible: out.projects.length, repos: ps.length, classified: out.classified, excluded: Object.values(out.excluded).reduce((a, b) => a + b, 0),
    unreadable: out.projects.filter(p => p.state === 'unreadable' || p.state === 'error').length,
    worktrees: sum(p => p.worktrees.length), abandoned_candidates: sum(p => p.worktrees.filter(w => w.abandoned_candidate).length),
    prunable: sum(p => p.worktrees.filter(w => w.prunable).length), dirty_worktrees: sum(p => p.worktrees.filter(w => w.dirty).length),
    merged_branches: sum(p => p.merged_branches.count), gc_advisable: ps.filter(p => p.storage?.gc_advisable).length,
    objects_bytes: sum(p => p.storage?.total_bytes), generated_bytes: sum(p => p.generated.total_bytes),
    detached_head: ps.filter(p => p.health.detached_head).length, behind_upstream: ps.filter(p => p.health.behind > 0).length,
    stashes: sum(p => p.health.stash_count)}
}

// Counts only: no project names, safe for the sanitized report.
export function summaryMarkdown(r) {
  if (!r?.totals) return ''
  const t = r.totals
  return ['## Repository health (report only)', `- repositories checked: ${t.repos} (classified, not read: ${t.classified})`,
    `- abandoned worktree candidates: ${t.abandoned_candidates} of ${t.worktrees} worktrees (prunable ${t.prunable})`,
    `- merged branches not deleted: ${t.merged_branches}; gc advisable: ${t.gc_advisable}; generated dirs: ${fmtBytes(t.generated_bytes)}`, ''].join('\n')
}

// ---------- text rendering ----------
export const fmtBytes = n => n >= 2 ** 30 ? (n / 2 ** 30).toFixed(1) + ' GiB' : n >= 2 ** 20 ? (n / 2 ** 20).toFixed(1) + ' MiB' : n >= 1024 ? Math.round(n / 1024) + ' KiB' : (n ?? 0) + ' B'
export function renderText(r) {
  if (r.error) return `repo-health: not checked (${r.error})`
  const L = [`Repository health (REPORT ONLY; nothing is modified, suggested commands are never run). stale_days=${r.stale_days}`]
  for (const p of r.projects) {
    L.push('', `== ${p.project}`)
    if (p.state !== 'ok') { L.push(`   ${p.state}${p.reason ? ': ' + p.reason : ''}`); continue }
    const h = p.health, s = p.storage
    L.push(`   default branch: ${p.default_branch ?? 'unknown'}; stashes: ${h.stash_count ?? '?'}; detached HEAD: ${h.detached_head ? 'yes' : 'no'}; last fetch: ${h.last_fetch_age_days == null ? 'never/unknown' : h.last_fetch_age_days + 'd ago'}; upstream: ${h.upstream ? `ahead ${h.ahead} / behind ${h.behind}` : 'none'}`)
    if (s) L.push(`   objects: ${fmtBytes(s.total_bytes)} (${s.loose_objects} loose, ${s.packs} packs); gc advisable: ${s.gc_advisable ? 'yes - ' + s.gc_reasons.join('; ') : 'no'}`)
    L.push(`   worktrees (${p.worktrees.length}):`)
    for (const w of p.worktrees) L.push(`     ${w.abandoned_candidate ? '[ABANDONED?] ' : ''}${w.path}  ${w.branch ?? (w.detached ? '(detached)' : '')}  age ${w.last_commit_age_days ?? '?'}d  dirty ${w.dirty ?? '?'}  merged ${w.merged ?? '?'}${w.locked ? '  locked' : ''}${w.prunable ? '  prunable' : ''}${w.why ? '  <- ' + w.why : ''}`)
    if (p.merged_branches.count) L.push(`   merged branches not deleted (${p.merged_branches.count}): ${p.merged_branches.names.join(', ')}${p.merged_branches.count > p.merged_branches.names.length ? ', ...' : ''}`)
    if (p.generated.count) L.push(`   generated dirs (${fmtBytes(p.generated.total_bytes)}${p.generated.truncated ? ', lower bound' : ''}): ${p.generated.dirs.map(d => `${d.path} ${fmtBytes(d.bytes)} [${d.state}]`).join('; ')}`)
  }
  const t = r.totals
  L.push('', `Totals: ${t.repos} repos, ${t.worktrees} worktrees, ${t.abandoned_candidates} abandoned candidates (${t.prunable} prunable), ${t.dirty_worktrees} dirty, ${t.merged_branches} merged branches, gc advisable in ${t.gc_advisable}, objects ${fmtBytes(t.objects_bytes)}, generated dirs ${fmtBytes(t.generated_bytes)}, ${t.detached_head} detached, ${t.behind_upstream} behind upstream, ${t.stashes} stashes; classified (not read) ${t.classified}, excluded ${t.excluded}, unreadable ${t.unreadable}`)
  if (r.suggested_commands?.length) L.push('', 'Suggested commands (review first; run them yourself, MrManager never does):', ...r.suggested_commands.map(c => '  ' + c))
  return L.join('\n')
}

// ---------- op ----------
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
export const OPS_FRAGMENT = {
  repo_health: {auth: 'owner', desc: 'Owner only (never on MCP): read-only repository health report for every eligible, non-classified project: worktrees (branch, age, dirty, merged, locked, prunable, abandoned candidates), merged-but-undeleted branches, object-store size and gc advice, large generated directories, detached HEAD, stashes, last fetch and ahead/behind. Runs only read-only git commands; never deletes or modifies anything. Returns suggested commands as text for the owner to run.',
    input: obj({project: {type: 'string', maxLength: 128}})},
}
export function createHandlers({db, cfg, now, run = git} = {}) {
  return {repo_health: async (_ctx, a) => repoHealthAll({db, cfg, now, only: a.project ?? null, run})}
}
