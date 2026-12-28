// Organization propagation and drift reconciliation (docs/ORG-PROPAGATION.md).
// A versioned distribution manifest (org/manifest.json + org/templates/*) lists requirements; every eligible project under the
// configured projects root is checked deterministically (files and database only). `apply` performs SAFE repairs only: it creates
// missing managed content and updates only the marked block / managed files, never deletes, never commits, and refuses to write a file
// that has uncommitted git changes. Classified projects are never read or written. Names live only in the owner's config.
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs'
import {basename, dirname, join, resolve, sep} from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {matches, normalizeTiers, resolveTier} from './tiers.mjs'
import {loadManifest as loadTestdeps, parseVersion} from './testdeps.mjs'

export const ORG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'org')
export const STATES = ['ok', 'missing', 'outdated', 'blocked']
const CHECKS = ['registered', 'legislature_seat', 'dir', 'managed_file', 'testdeps', 'marker_block', 'mcp_config', 'ci_report_filter']
const LEG_SESSION_S = 900
const MAX_FILE = 1048576
const fail = (code, msg) => Object.assign(new Error(msg), {code})

// ---------- doctrine ----------
const cache = new Map()
export function loadDoctrine(orgDir = ORG_DIR) {
  if (cache.has(orgDir)) return cache.get(orgDir)
  const m = JSON.parse(readFileSync(join(orgDir, 'manifest.json'), 'utf8'))
  if (m.schema !== 'mrm-org-manifest/1') throw fail('E_ORG_MANIFEST', 'unknown org manifest schema')
  if (!parseVersion(m.doctrine_version)) throw fail('E_ORG_MANIFEST', 'doctrine_version must be semver x.y.z')
  const ids = new Set(), templates = {}
  for (const r of m.requirements ?? []) {
    if (!/^[a-z][a-z0-9_]*$/.test(r.id) || ids.has(r.id)) throw fail('E_ORG_MANIFEST', 'bad or duplicate requirement id: ' + r.id)
    ids.add(r.id)
    if (!CHECKS.includes(r.check?.type)) throw fail('E_ORG_MANIFEST', 'unknown check type for ' + r.id)
    for (const q of r.applies_to?.requires ?? []) if (!ids.has(q)) throw fail('E_ORG_MANIFEST', `${r.id} requires ${q}, which must be listed earlier`)
    const t = r.check.template
    if (t && !(t in templates)) templates[t] = readFileSync(join(orgDir, 'templates', t), 'utf8').replace(/\r\n/g, '\n').replaceAll('{{version}}', m.doctrine_version)
  }
  const d = Object.freeze({version: m.doctrine_version, requirements: m.requirements, templates})
  cache.set(orgDir, d)
  return d
}

// ---------- config ----------
export function orgConfig(cfg) {
  const r = cfg?.reconcile ?? {}
  const strs = v => [...new Set((Array.isArray(v) ? v : []).filter(s => typeof s === 'string' && s.trim()).map(s => s.trim().toLowerCase()))].slice(0, 200)
  const root = typeof r.projects_root === 'string' && r.projects_root ? r.projects_root : cfg?.approval?.auto_approve_under?.[0]
  const num = (v, d, lo, hi) => Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v))) : d
  return {
    projectsRoot: typeof root === 'string' && root ? resolve(root) : null,
    exclude: strs(r.exclude),
    // classified: the owner's list plus the strict classification tier. Both are matched like tiers (id/dir-name prefix or glob).
    // classifiedConfigured: the owner must set reconcile.classified explicitly (may be []); absent means org propagation refuses to run.
    classifiedConfigured: Array.isArray(r.classified),
    classified: [...new Set([...strs(r.classified), ...normalizeTiers(cfg).strict])],
    autoApply: r.autoApply === true,
    ackSessions: num(r.ack_sessions, 8, 1, 96),
    reportMaxAgeS: num(r.report_max_age_s, 3 * 3600, 3600, 86400),
  }
}

// ---------- eligibility ----------
const real = p => { try { return realpathSync.native(p) } catch { return resolve(p) } }
const pkey = p => { const r = real(p).replace(/[\\/]+$/, ''); return process.platform === 'win32' ? r.toLowerCase() : r }
const globRe = g => new RegExp('^' + g.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i')
export function excludedReason(name, oc) {
  const n = name.toLowerCase()
  if (n.startsWith('.') || n.startsWith('_')) return 'dot_or_underscore'
  if (/\sdata$/.test(n)) return 'data'
  if (n === 'reports') return 'reports'
  if (n === 'rapid fire') return 'rapid_fire'
  if (oc.exclude.some(g => globRe(g).test(name))) return 'listed'
  return null
}
// Names only: nothing inside a project directory is read here.
export function listProjectDirs(oc) {
  const out = {eligible: [], excluded: {}}
  if (!oc.projectsRoot) return {...out, error: 'projects_root_not_configured'}
  let ents
  try { ents = readdirSync(oc.projectsRoot, {withFileTypes: true}) } catch { return {...out, error: 'projects_root_unreadable'} }
  for (const e of ents.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue
    const why = excludedReason(e.name, oc)
    if (why) out.excluded[why] = (out.excluded[why] ?? 0) + 1
    else out.eligible.push(e.name)
  }
  return out
}
// A directory is classified when the owner's list or a tier pattern matches it, or any matched database row resolves to strict (resolveTier).
export const isClassified = (oc, name, dbRows, cfg) => {
  const idents = [{id: name, root: join(oc.projectsRoot, name)}, ...dbRows.map(r => ({id: r.id, root: r.root, remote: r.remote}))]
  return oc.classified.some(m => idents.some(i => matches(m, i))) || dbRows.some(r => resolveTier(cfg, {id: r.id, root: r.root, remote: r.remote}) === 'strict')
}
// The project's repository root: the directory itself, or a same-named repository inside it (nested layout).
export function resolveRoot(dir) {
  if (existsSync(join(dir, '.git'))) return {root: dir, nested: false}
  try {
    const same = readdirSync(dir).find(n => n.toLowerCase() === basename(dir).toLowerCase())
    if (same && existsSync(join(dir, same, '.git'))) return {root: join(dir, same), nested: true}
  } catch {}
  return {root: dir, nested: false}
}

// ---------- git safety ----------
function hasGitDir(p) { for (let d = resolve(p); ; d = dirname(d)) { if (existsSync(join(d, '.git'))) return true; if (dirname(d) === d) return false } }
// {dirty:false} | {dirty:true, reason}. Fails closed: inside a git working tree, an unanswerable status is a refusal.
export function gitDirty(root, rel, {run = execFileSync} = {}) {
  if (!hasGitDir(root)) return {dirty: false}
  try {
    const out = run('git', ['-C', root, 'status', '--porcelain=v1', '--untracked-files=all', '--', rel], {encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: {...process.env, GIT_OPTIONAL_LOCKS: '0'}})
    return out.trim() ? {dirty: true, reason: `uncommitted changes to ${rel}`} : {dirty: false}
  } catch { return {dirty: true, reason: `git status for ${rel} could not be read`} }
}

// ---------- file helpers ----------
const lstat = p => { try { return lstatSync(p) } catch { return null } }
function readSmall(p) {
  const st = lstat(p)
  if (!st) return {state: 'absent'}
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE) return {state: 'unusable'}
  try { return {state: 'file', text: readFileSync(p, 'utf8')} } catch { return {state: 'unusable'} }
}
function insideRoot(root, target) {
  try {
    let p = target
    while (!existsSync(p)) { const up = dirname(p); if (up === p) return false; p = up }
    const rr = realpathSync(root), rp = realpathSync(p)
    const eq = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
    return eq(rp, rr) || (process.platform === 'win32' ? rp.toLowerCase().startsWith(rr.toLowerCase() + sep) : rp.startsWith(rr + sep))
  } catch { return false }
}
const norm = s => s.replace(/\r\n/g, '\n')
const verCmp = (a, b) => { const x = parseVersion(a), y = parseVersion(b); if (!x || !y) return null; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] }

// ---------- per-requirement checks. Each returns {state, reason, plan?}; plan is what a safe repair would do. ----------
const START = /<!-- mrmanager:org-directives v=([^\s>]+) -->/g
const END = /<!-- \/mrmanager:org-directives -->/g
const canonicalBlock = (d, body) => `<!-- mrmanager:org-directives v=${d.version} -->\n${body.trim()}\n<!-- /mrmanager:org-directives -->`
export function parseBlock(text) {
  const s = [...text.matchAll(START)], e = [...text.matchAll(END)]
  if (!s.length && !e.length) return {kind: 'none'}
  if (s.length !== 1 || e.length !== 1 || e[0].index < s[0].index) return {kind: 'malformed'}
  const from = s[0].index, bodyFrom = from + s[0][0].length, to = e[0].index, end = to + e[0][0].length
  return {kind: 'block', version: s[0][1], inner: norm(text.slice(bodyFrom, to)).trim(), from, end}
}

const CHECK = {
  registered: (_r, env) => env.row ? {state: 'ok', reason: `registered (${env.row.status})`} : {state: 'missing', reason: 'no session has registered this repository yet; registration is created by the first session, not by reconcile'},
  legislature_seat: (_r, env) => {
    if (env.row.status !== 'APPROVED') return {state: 'blocked', reason: `project is ${env.row.status}; the owner approves it before it can hold a seat`}
    return env.pools.length ? {state: 'ok', reason: `seat eligible (pool ${env.pools.join(', ')})`} : {state: 'missing', reason: 'approved but a member of no pool'}
  },
  dir: (r, env) => {
    const p = join(env.root, ...r.check.path.split('/')), st = lstat(p)
    if (!st) return {state: 'missing', reason: `${r.check.path}/ is absent`, plan: {kind: 'mkdir', rel: r.check.path}}
    return st.isDirectory() && !st.isSymbolicLink() ? {state: 'ok', reason: 'present'} : {state: 'blocked', reason: `${r.check.path} exists and is not a plain directory`}
  },
  managed_file: (r, env) => {
    const rel = r.check.path, f = readSmall(join(env.root, ...rel.split('/'))), want = env.d.templates[r.check.template]
    const plan = mode => ({kind: 'write', rel, content: want, mode})
    if (f.state === 'absent') return {state: 'missing', reason: `${rel} is absent`, plan: plan('create')}
    if (f.state === 'unusable') return {state: 'blocked', reason: `${rel} is not a readable regular file`}
    const m = new RegExp(`<!-- mrmanager:${r.check.marker} v=([^\\s>]+) -->`).exec(norm(f.text).split('\n').slice(0, 5).join('\n'))
    if (!m) return {state: 'ok', reason: 'project-owned file present (never overwritten)'}
    const c = verCmp(m[1], env.d.version)
    if (c === null) return {state: 'blocked', reason: 'managed marker has an unreadable version'}
    if (c > 0) return {state: 'blocked', reason: `file is v${m[1]}, newer than this MrManager (v${env.d.version})`}
    if (c < 0) return {state: 'outdated', reason: `v${m[1]} is older than v${env.d.version}`, plan: plan('replace')}
    return norm(f.text) === want ? {state: 'ok', reason: 'current'} : {state: 'outdated', reason: 'managed file content drifted from the template', plan: plan('replace')}
  },
  testdeps: (r, env) => {
    const rel = r.check.path
    if (existsSync(join(env.root, ...rel.split('/'))) || lstat(join(env.root, ...rel.split('/')))) {
      const m = loadTestdeps(env.root)
      return m.state === 'valid' ? {state: 'ok', reason: 'valid manifest present (never overwritten)'} : {state: 'blocked', reason: `existing ${rel} is not valid: ${(m.errors[0] ?? 'unreadable').slice(0, 120)}; project-specific, fix by hand`}
    }
    return {state: 'missing', reason: `${rel} is absent`, plan: {kind: 'write', rel, content: env.d.templates[r.check.template], mode: 'create'}}
  },
  // Report only: never edits .mcp.json or the user's settings. Looks in the session start folder and the repository root.
  mcp_config: (_r, env) => {
    const dirs = [...new Set([env.dir, env.root])]
    let defined = null
    for (const d of dirs) {
      const f = readSmall(join(d, '.mcp.json'))
      if (f.state !== 'file') continue
      try { const s = JSON.parse(f.text).mcpServers ?? {}; if (Object.keys(s).some(k => /^mr-?manager$/i.test(k))) { defined = d; break } } catch {}
    }
    if (!defined) return {state: 'missing', reason: 'no .mcp.json with a mrmanager server in the session folder or repository root (add it by hand; reconcile does not edit it)'}
    let enabled = false
    for (const d of dirs) for (const n of ['settings.local.json', 'settings.json']) {
      const f = readSmall(join(d, '.claude', n))
      if (f.state !== 'file') continue
      try { const s = JSON.parse(f.text); if (s.enableAllProjectMcpServers === true || (Array.isArray(s.enabledMcpjsonServers) && s.enabledMcpjsonServers.some(x => /^mr-?manager$/i.test(String(x))))) enabled = true } catch {}
    }
    return enabled ? {state: 'ok', reason: 'server defined and enabled'} : {state: 'blocked', reason: 'mrmanager server is defined in .mcp.json but not enabled in the project settings (enabledMcpjsonServers), so it never launches; the owner enables it, reconcile never edits settings'}
  },
  // Report only: never edits workflows. Every push/pull_request workflow should carry paths-ignore or paths so report-only changes skip CI.
  ci_report_filter: (_r, env) => {
    const wd = join(env.root, '.github', 'workflows')
    let names
    try { names = readdirSync(wd).filter(n => /\.ya?ml$/i.test(n)).sort() } catch { return {state: 'ok', reason: 'no workflows directory'} }
    const unfiltered = []
    for (const n of names) {
      const f = readSmall(join(wd, n))
      if (f.state !== 'file') continue
      const on = /^\s*(push|pull_request|pull_request_target)\s*:/m.test(f.text) || /^on\s*:\s*(\[[^\]]*\b(push|pull_request)\b|(push|pull_request)\s*$)/m.test(f.text)
      if (on && !/^\s*(paths-ignore|paths)\s*:/m.test(f.text)) unfiltered.push(n)
    }
    return unfiltered.length ? {state: 'missing', reason: `${unfiltered.length} workflow(s) run on push/pull_request without paths-ignore or paths (${unfiltered.slice(0, 5).join(', ')}); add a paths-ignore for **/*.md, reports/**, competitors/**, docs/** (report-only; see the ci-report-only-filter template; reconcile never edits workflows)`}
      : {state: 'ok', reason: names.length ? 'push/pull_request workflows filter by path' : 'no workflows'}
  },
  marker_block: (r, env) => {
    // scope 'parent': sessions start in the projects-root folder of a nested layout, so the block is also needed there.
    const parent = r.check.scope === 'parent'
    if (parent && !env.nested) return {state: 'ok', reason: 'not applicable (not a nested layout)'}
    const base = parent ? env.dir : env.root
    const main = markerAt(base, r.check.path, env.d.templates[r.check.template], env.d.version)
    // A public repo may keep the block in the untracked CLAUDE.local.md (also read by sessions) instead of its tracked CLAUDE.md.
    // Only a current block there counts; repair still targets CLAUDE.md and is never applied without --apply.
    if (main.state !== 'ok' && r.check.path === 'CLAUDE.md') {
      const local = markerAt(base, 'CLAUDE.local.md', env.d.templates[r.check.template], env.d.version)
      if (local.state === 'ok') return {state: 'ok', reason: 'current (in CLAUDE.local.md)'}
    }
    return main
  },
}
function markerAt(base, rel, body, version) {
  const f = readSmall(join(base, ...rel.split('/'))), P = x => ({...x, base})
  if (f.state === 'unusable') return {state: 'blocked', reason: `${rel} is not a readable regular file`}
  if (f.state === 'absent') return {state: 'missing', reason: `${rel} is absent`, plan: P({kind: 'block', rel, body, mode: 'create'})}
  const b = parseBlock(f.text)
  if (b.kind === 'malformed') return {state: 'blocked', reason: 'org-directives markers are unbalanced or duplicated; fix by hand'}
  if (b.kind === 'none') return {state: 'missing', reason: 'no org-directives block in the file', plan: P({kind: 'block', rel, body, mode: 'append'})}
  const c = verCmp(b.version, version)
  if (c === null) return {state: 'blocked', reason: 'block marker has an unreadable version'}
  if (c > 0) return {state: 'blocked', reason: `block is v${b.version}, newer than this MrManager (v${version})`}
  if (c < 0) return {state: 'outdated', reason: `block v${b.version} is older than v${version}`, plan: P({kind: 'block', rel, body, mode: 'replace'})}
  return b.inner === norm(body).trim() ? {state: 'ok', reason: 'current'} : {state: 'outdated', reason: 'block content drifted from the template', plan: P({kind: 'block', rel, body, mode: 'replace'})}
}

// ---------- repair (safe only) ----------
function applyPlan(plan, env, {git}) {
  const base = plan.base ?? env.root, target = join(base, ...plan.rel.split('/'))
  if (!insideRoot(base, target)) return {refused: 'target resolves outside the project'}
  const st = lstat(target)
  if (st?.isSymbolicLink()) return {refused: 'target is a symbolic link'}
  if (plan.kind === 'mkdir') { mkdirSync(target, {recursive: true}); return {applied: `created ${plan.rel}/`} }
  if (st) { const g = git(base, plan.rel); if (g.dirty) return {refused: g.reason} }   // an existing file must be clean before it is touched
  let out, what
  if (plan.kind === 'write') {
    if (plan.mode === 'create' && st) return {refused: 'file appeared; never overwritten'}
    out = plan.content; what = plan.mode === 'create' ? `created ${plan.rel}` : `updated ${plan.rel}`
  } else {
    const f = readSmall(target)
    if (f.state === 'unusable') return {refused: 'file is not a readable regular file'}
    const text = f.state === 'file' ? f.text : '', eol = text.includes('\r\n') ? '\r\n' : '\n'
    const block = canonicalBlock(env.d, plan.body).replace(/\n/g, eol)
    if (plan.mode === 'replace') {
      const b = parseBlock(text)
      if (b.kind !== 'block') return {refused: 'markers changed during repair'}
      out = text.slice(0, b.from) + block + text.slice(b.end); what = `rewrote the marked block in ${plan.rel}`
    } else if (plan.mode === 'append') {
      if (parseBlock(text).kind !== 'none') return {refused: 'markers changed during repair'}
      out = text + (text && !text.endsWith('\n') ? eol : '') + (text ? eol : '') + block + eol; what = `appended the marked block to ${plan.rel}`
    } else { out = block + eol; what = `created ${plan.rel} with only the block` }
  }
  mkdirSync(dirname(target), {recursive: true})
  writeFileSync(target, out, {flag: plan.mode === 'create' ? 'wx' : 'w'})
  return {applied: what}
}

// ---------- behavior verification (reported; never fails a project) ----------
// Accepted layouts: reports/<date>T<HH>Z.md, reports/<date>T<HHMM>Z.md and reports/<date>/<HHMM>Z.md.
const FLAT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})?Z\.md$/
const DAYDIR = /^(\d{4})-(\d{2})-(\d{2})$/
const SUBFILE = /^(\d{2})(\d{2})Z\.md$/
const stamp = (y, mo, d, h, mi) => {
  const t = new Date(Date.UTC(+y, +mo - 1, +d, +h, +(mi ?? 0)))
  return t.getUTCFullYear() === +y && t.getUTCMonth() === +mo - 1 && t.getUTCDate() === +d && t.getUTCHours() === +h && t.getUTCMinutes() === +(mi ?? 0) ? t.getTime() / 1000 : null
}
// Same rule as the org collector: at least 2 of done/tests/blockers/next, found as headings or list items (case-insensitive).
const SECTION = ['done', 'tests', 'blockers', 'next']
export function reportSections(text) {
  const found = new Set()
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:#{1,6}\s*|[-*+]\s+(?:\*\*)?)(done|tests|blockers|next)\b/i.exec(line)
    if (m) found.add(m[1].toLowerCase())
  }
  return SECTION.filter(s => found.has(s))
}
// Report files of a project, oldest first: [{s: start epoch, rel}]; undefined when there is no reports directory.
export function reportFiles(root) {
  const dir = join(root, 'reports'), found = []
  let names
  try { names = readdirSync(dir) } catch { return undefined }
  for (const n of names) {
    let m
    if ((m = FLAT.exec(n))) { const s = stamp(m[1], m[2], m[3], m[4], m[5]); if (s !== null) found.push({s, rel: n}) }
    else if ((m = DAYDIR.exec(n))) {
      let subs = []; try { subs = readdirSync(join(dir, n)) } catch {}
      for (const f of subs) { const k = SUBFILE.exec(f); const s = k && stamp(m[1], m[2], m[3], k[1], k[2]); if (s !== null && s !== false && k) found.push({s, rel: n + '/' + f}) }
    }
  }
  found.sort((a, b) => a.s - b.s || (a.rel < b.rel ? -1 : 1))
  return found
}
export function checkReports(root, now, maxAgeS) {
  const dir = join(root, 'reports'), found = reportFiles(root)
  if (!found?.length) return {state: 'none'}
  const {s: start, rel: latest} = found[found.length - 1]
  const f = readSmall(join(dir, ...latest.split('/')))
  const sec = reportSections(f.state === 'file' ? f.text : '')
  if (f.state !== 'file' || sec.length < 2) return {state: 'invalid', latest, reason: f.state !== 'file' ? 'unreadable' : `needs at least 2 of done/tests/blockers/next sections (found ${sec.length})`}
  const age = now - start
  return age <= maxAgeS && age > -3600 ? {state: 'verified', latest, age_s: Math.max(0, age)} : {state: 'stale', latest, age_s: age}
}
function checkLegislature(db, id, now, sessions) {
  if (!id) return {state: 'not_registered'}
  try {
    const r = db.prepare("SELECT max(t) t, max(kind='ack') ack FROM leg_records WHERE actor=? AND kind IN ('ack','ballot') AND t>?").get(id, now - sessions * LEG_SESSION_S)
    // via_ack: participation includes legislature_ack, not only ballots (informational; a session with business is balloted, not acked).
    return r?.t ? {state: 'participating', last_s_ago: now - r.t, window_sessions: sessions, via_ack: !!r.ack} : {state: 'none', window_sessions: sessions}
  } catch { return {state: 'unavailable'} }
}
function checkLease(db, id, now) {
  if (!id) return {state: 'not_registered'}
  try {
    const r = db.prepare('SELECT max(created) t FROM leases WHERE project=? AND created>?').get(id, now - 86400)
    return r?.t ? {state: 'recent', last_s_ago: now - r.t} : {state: 'none'}
  } catch { return {state: 'unavailable'} }
}

// Eligible non-classified projects as [{name, root}] (for the owner-only CI usage monitor). Names and paths only.
export function eligibleProjects({db, cfg}) {
  const oc = orgConfig(cfg), listing = listProjectDirs(oc), rows = rowsOf(db), out = []
  for (const name of listing.eligible) {
    const dirKey = pkey(join(oc.projectsRoot, name))
    const mine = rows.filter(r => { const k = pkey(r.root); return k === dirKey || k.startsWith(dirKey + sep) })
    if (!isClassified(oc, name, mine, cfg)) out.push({name, root: resolveRoot(join(oc.projectsRoot, name)).root})
  }
  return out
}

// ---------- the reconciliation ----------
const ensureAck = db => db.exec('CREATE TABLE IF NOT EXISTS org_ack(project TEXT NOT NULL, version TEXT NOT NULL, t INTEGER NOT NULL, PRIMARY KEY(project, version))')
export const rowsOf = db => { try { return db.prepare('SELECT id,root,remote,status FROM projects ORDER BY id').all() } catch { return [] } }

function evalProject(name, oc, d, db, now, rows, {git, apply, only}) {
  const dir = join(oc.projectsRoot, name), {root, nested} = resolveRoot(dir)
  const keys = new Set([pkey(dir), pkey(root)])
  const row = rows.find(r => keys.has(pkey(r.root))) ?? null
  let pools = []
  if (row) try { pools = db.prepare('SELECT pool FROM memberships WHERE project=? ORDER BY pool').all(row.id).map(r => r.pool) } catch {}
  const env = {root, dir, nested, d, row, pools}
  const reqs = [], applied = [], refused = [], byId = {}
  const evalAll = () => {
    reqs.length = 0
    for (const r of d.requirements) {
      const need = (r.applies_to?.requires ?? []).filter(q => byId[q] !== 'ok')
      const res = need.length ? {state: 'blocked', reason: `requires ${need.join(', ')}`} : CHECK[r.check.type](r, env)
      byId[r.id] = res.state
      reqs.push({id: r.id, state: res.state, reason: res.reason, repairable: !!(r.repair && res.plan), plan: res.plan})
    }
  }
  evalAll()
  if (apply && (!only || only === name)) {
    for (const q of [...reqs]) {
      if (!q.plan || !['missing', 'outdated'].includes(q.state)) continue
      let res
      try { res = applyPlan(q.plan, env, {git}) } catch (e) { res = {refused: `write failed (${e.code ?? 'error'})`} }
      if (res.applied) applied.push({id: q.id, action: res.applied}); else refused.push({id: q.id, reason: res.refused})
    }
    evalAll()
    for (const q of reqs) { const x = refused.find(f => f.id === q.id); if (x) q.reason = `${q.reason}; repair refused: ${x.reason}` }
  } else {
    // Dry run reports what a repair would refuse, using the same guard. Absent files have nothing to protect.
    for (const q of reqs) if (q.plan && q.plan.kind !== 'mkdir' && existsSync(join(q.plan.base ?? root, ...q.plan.rel.split('/')))) {
      const g = git(q.plan.base ?? root, q.plan.rel)
      if (g.dirty) { q.state = 'blocked'; q.reason = `${q.reason}; repair would be refused: ${g.reason}`; q.repairable = false }
    }
  }
  const distributed = reqs.filter(q => d.requirements.find(r => r.id === q.id).repair).every(q => q.state === 'ok')
  let acked = false
  try { ensureAck(db); acked = !!(row && db.prepare('SELECT 1 FROM org_ack WHERE project=? AND version=?').get(row.id, d.version)) } catch {}
  const behavior = {report: checkReports(root, now, oc.reportMaxAgeS), legislature: checkLegislature(db, row?.id, now, oc.ackSessions), lease: checkLease(db, row?.id, now)}
  const acknowledged = distributed && acked
  const verified = acknowledged && behavior.report.state === 'verified' && behavior.legislature.state === 'participating'
  return {project: name, id: row?.id ?? null, layout: nested ? 'nested' : 'direct',
    requirements: reqs.map(({plan, ...q}) => q), applied, refused,
    levels: {distributed, acknowledged, verified_by_behavior: verified}, behavior}
}

export function reconcileAll({db, cfg, now, apply = false, only = null, orgDir = ORG_DIR, git = gitDirty} = {}) {
  const d = loadDoctrine(orgDir), oc = orgConfig(cfg), t = now()
  if (!oc.classifiedConfigured) throw fail('E_CONFIG', 'set reconcile.classified (may be []) before running org propagation')
  const out = {doctrine_version: d.version, dry_run: !apply, generated: t, projects: [], classified: [], excluded: {}}
  const listing = listProjectDirs(oc)
  if (listing.error) return {...out, error: listing.error, totals: totalsOf(out, d)}
  out.excluded = listing.excluded
  const rows = rowsOf(db)
  for (const name of listing.eligible) {
    const dirKey = pkey(join(oc.projectsRoot, name))
    const mine = rows.filter(r => { const k = pkey(r.root); return k === dirKey || k.startsWith(dirKey + sep) })
    if (isClassified(oc, name, mine, cfg)) { out.classified.push({project: name, status: 'classified: self-managed'}); continue }   // not read, not written
    out.projects.push(evalProject(name, oc, d, db, t, rows, {git, apply, only}))
  }
  out.totals = totalsOf(out, d)
  return out
}
function totalsOf(out, d) {
  const by_state = Object.fromEntries(STATES.map(s => [s, 0])), by_requirement = {}
  for (const p of out.projects) for (const q of p.requirements) { by_state[q.state]++; (by_requirement[q.id] ??= Object.fromEntries(STATES.map(s => [s, 0])))[q.state]++ }
  const n = f => out.projects.filter(f).length
  return {eligible: out.projects.length, classified: out.classified.length, excluded: Object.values(out.excluded).reduce((a, b) => a + b, 0), by_state, by_requirement,
    distributed: n(p => p.levels.distributed), acknowledged: n(p => p.levels.acknowledged), verified_by_behavior: n(p => p.levels.verified_by_behavior),
    drift_items: by_state.missing + by_state.outdated + by_state.blocked,
    applied: out.projects.reduce((a, p) => a + p.applied.length, 0), refused: out.projects.reduce((a, p) => a + p.refused.length, 0)}
}

// Eligible, non-classified projects: [{name, dir}]. Classified directories are only counted, never opened.
export function eligibleProjectDirs(db, cfg) {
  const oc = orgConfig(cfg), listing = listProjectDirs(oc)
  if (listing.error) return {oc, projects: [], classified: 0, excluded: {}, error: listing.error}
  const rows = rowsOf(db), projects = []
  let classified = 0
  for (const name of listing.eligible) {
    const dir = join(oc.projectsRoot, name), dirKey = pkey(dir)
    const mine = rows.filter(r => { const k = pkey(r.root); return k === dirKey || k.startsWith(dirKey + sep) })
    if (isClassified(oc, name, mine, cfg)) classified++
    else projects.push({name, dir})
  }
  return {oc, projects, classified, excluded: listing.excluded}
}

// Counts only: nothing here names a project, so it can go in the channel report.
export function summaryMarkdown(r) {
  if (!r) return ''
  const t = r.totals
  if (r.skipped) return `## Org propagation\n- skipped: ${r.reason} (no project folder was read)\n`
  if (r.error) return `## Org propagation (doctrine v${r.doctrine_version})\n- not checked: ${r.error}\n`
  return [`## Org propagation (doctrine v${r.doctrine_version})`,
    `- eligible projects: ${t.eligible} (classified, self-managed: ${t.classified}; excluded: ${t.excluded})`,
    `- distributed: ${t.distributed}/${t.eligible}; acknowledged: ${t.acknowledged}/${t.eligible}; verified by behavior: ${t.verified_by_behavior}/${t.eligible}`,
    `- drift items: ${t.drift_items} (missing ${t.by_state.missing}, outdated ${t.by_state.outdated}, blocked ${t.by_state.blocked})`, ''].join('\n')
}

// ---------- ops ----------
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const S = (extra = {}) => ({type: 'string', maxLength: 256, ...extra})
export const OPS_FRAGMENT = {
  org_reconcile: {auth: 'owner', mutation: true, desc: 'Owner only. Compare every eligible project under the projects root with the org distribution manifest (per requirement: ok/missing/outdated/blocked + reason, plus acknowledgement and behavior verification). Dry-run by default; apply:true performs safe repairs only (never commits or deletes, refuses files with uncommitted git changes). Classified projects are never read or written.',
    input: obj({apply: {type: 'boolean'}, project: S({maxLength: 128})})},
  org_reconcile_ack: {auth: 'project', mutation: true, desc: 'Record that a live session of this project has read and adopted the org doctrine at an exact version (distributed is not acknowledged; acknowledged is not verified by behavior).',
    input: obj({version: S({maxLength: 32, pattern: '^\\d+\\.\\d+\\.\\d+$'}), project: S({maxLength: 40})}, ['version'])},
}

// liveSession(project): a fresh non-keeper AI session exists. audit: the daemon audit writer.
export function createHandlers({db, cfg, now, liveSession, audit = () => {}, orgDir = ORG_DIR, git = gitDirty} = {}) {
  ensureAck(db)
  return {
    org_reconcile: (ctx, a, rid) => {
      const r = reconcileAll({db, cfg, now, apply: a.apply === true, only: a.project ?? null, orgDir, git})
      if (a.apply === true) audit('owner', 'org_reconcile.apply', rid, {applied: r.totals?.applied ?? 0, refused: r.totals?.refused ?? 0})
      return r
    },
    org_reconcile_ack: (ctx, a, rid) => {
      const d = loadDoctrine(orgDir)
      if (a.project && a.project !== ctx.project) throw fail('E_FORBIDDEN', 'a project acknowledges only for itself')
      if (a.version !== d.version) throw fail('E_CONFLICT', `current doctrine version is ${d.version}`)
      if (!liveSession(ctx.project)) throw fail('E_FORBIDDEN', 'acknowledgement needs a live AI session of this project (a keeper does not count)')
      const t = now()
      db.prepare('INSERT INTO org_ack(project,version,t) VALUES(?,?,?) ON CONFLICT(project,version) DO UPDATE SET t=excluded.t').run(ctx.project, d.version, t)
      audit(ctx.project, 'org_reconcile_ack', rid, {version: d.version})
      return {project: ctx.project, version: d.version, acknowledged_at: t, note: 'distribution and behavior are verified separately by org_reconcile'}
    },
  }
}

// Shared with lib/repohealth.mjs (same eligibility and classified handling).
export {pkey}
