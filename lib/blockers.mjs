// Cross-project blocker consolidation (owner only, never on MCP). Pure parsing and grouping live at the top of this file and
// touch no filesystem; blockers_rollup reads only the newest valid hourly report of each eligible NON-classified project
// (lib/orgprop.mjs listing; classified directories are counted, never opened). Nothing is written.
import {readFileSync, lstatSync} from 'node:fs'
import {join} from 'node:path'
import {eligibleProjectDirs, resolveRoot, reportFiles} from './orgprop.mjs'

export const SIMILARITY = 0.6
export const MAX_ITEM_CHARS = 300
const MAX_REPORT_BYTES = 262144
const SECTIONS = ['Done', 'Tests', 'Blockers', 'Next']
const NONE = /^(none|nothing|no blockers?|no|n\/a|na|nil|-+|—|–|\(none\)|none (at this time|currently|right now)|no (current|known|open) blockers?)\.?$/i
const OWNER_RE = /\b(owner|approv\w*|sign-?off|authori[sz]ation|authori[sz]e[sd]?)\b/i
const STOP = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'for', 'in', 'on', 'at', 'is', 'are', 'was', 'were', 'be', 'been', 'by', 'with', 'from', 'as', 'it', 'its', 'this', 'that', 'we', 'our', 'still', 'currently', 'waiting', 'pending', 'blocked'])

const HEADING = /^\s{0,3}#{1,6}\s*(.*?)\s*#*\s*$/
const BOLD_LINE = /^\s*(?:[-*+]\s+)?\*\*([^*\n]+?)\*\*\s*:?\s*(.*)$/
const BULLET = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/

const labelOf = s => s.replace(/[*_`:]/g, '').trim().toLowerCase()
export const isValidReport = text => typeof text === 'string' && SECTIONS.every(h => new RegExp(`^#{1,4}\\s*${h}\\b`, 'mi').test(text))

// Strips markdown that carries no meaning for comparison (links keep their text, code ticks, emphasis, checkboxes).
export function clean(s) {
  return s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/`+/g, '').replace(/\*\*|__|\*|_(?=\S)/g, '').replace(/^\s*\[[ xX]\]\s*/, '')
    .replace(/\s+/g, ' ').trim()
}

// Items of the "Blockers" section: either a heading ("## Blockers") or a bold label ("**Blockers:** ..."), case-insensitive.
// Ends at the next heading or the next bold label line. Bullets (and indented continuation lines) are one item each; otherwise
// each non-empty line is one item. "none"-style content yields no items.
export function parseBlockers(text) {
  if (typeof text !== 'string') return []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const raw = []
  let on = false, inFence = false
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; if (on) continue }
    if (inFence && !on) continue
    const h = !inFence && HEADING.exec(line)
    if (h) { on = /^blockers?\b/.test(labelOf(h[1])); continue }
    const b = !inFence && BOLD_LINE.exec(line)
    if (b) {
      const l = labelOf(b[1])
      if (l === 'blockers' || l === 'blocker') { on = true; if (b[2].trim()) raw.push({text: b[2], bullet: false}); continue }
      if (on && !BULLET.test(line)) { on = false; continue }
    }
    if (!on) continue
    if (!line.trim()) continue
    const m = BULLET.exec(line)
    if (m) raw.push({text: m[2], bullet: true, indent: m[1].length})
    else if (/^\s{2,}\S/.test(line) && raw.length && raw[raw.length - 1].bullet) raw[raw.length - 1].text += ' ' + line.trim()
    else raw.push({text: line, bullet: false})
  }
  const out = []
  for (const r of raw) {
    const t = clean(r.text)
    if (!t || NONE.test(t.replace(/[.\s]+$/, ''))) continue
    out.push(t.length > MAX_ITEM_CHARS ? t.slice(0, MAX_ITEM_CHARS - 1) + '…' : t)
  }
  return out
}

const stem = w => w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y' : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w
// Lower-case, punctuation-free, stop-word-free, lightly stemmed token set.
export function tokens(item) {
  return new Set(clean(String(item)).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').replace(/-/g, ' ').split(/\s+/).filter(w => w && !STOP.has(w)).map(stem))
}
export const normalise = item => [...tokens(item)].sort().join(' ')
export function similarity(a, b) {
  const x = a instanceof Set ? a : tokens(a), y = b instanceof Set ? b : tokens(b)
  if (!x.size || !y.size) return 0
  let n = 0
  for (const w of x) if (y.has(w)) n++
  return n / (x.size + y.size - n)
}
export const ownerDependent = item => OWNER_RE.test(item)

// entries: [{project, item}] in a stable order. Groups by similarity >= threshold to ANY member (single linkage, first-seen order),
// so the result does not depend on hash order. Identical items from one project count once.
export function groupBlockers(entries, threshold = SIMILARITY) {
  const groups = []
  for (const e of entries) {
    const tk = tokens(e.item)
    if (!tk.size) continue
    let g = groups.find(x => x.members.some(m => m.project === e.project && m.norm === normalise(e.item)))
    if (!g) g = groups.find(x => x.members.some(m => similarity(m.tk, tk) >= threshold))
    if (g) g.members.push({...e, tk, norm: normalise(e.item)})
    else groups.push({members: [{...e, tk, norm: normalise(e.item)}]})
  }
  return groups.map(g => {
    const projects = [...new Set(g.members.map(m => m.project))].sort()
    const items = [...new Set(g.members.map(m => m.item))]
    return {item: items[0], variants: items.slice(1), projects, count: projects.length, shared: projects.length > 1, owner_dependent: g.members.some(m => ownerDependent(m.item))}
  }).sort((a, b) => b.count - a.count || (a.item < b.item ? -1 : 1))
}

// reports: [{project, text, report, age_s}] -> {groups, shared, items, owner_dependent}
export function rollup(reports, threshold = SIMILARITY) {
  const entries = []
  const perProject = reports.map(r => {
    const items = parseBlockers(r.text)
    for (const item of items) entries.push({project: r.project, item})
    return {project: r.project, report: r.report, age_s: r.age_s, blockers: items.map(item => ({item, owner_dependent: ownerDependent(item)}))}
  })
  const groups = groupBlockers(entries, threshold)
  return {projects: perProject, groups, shared: groups.filter(g => g.shared), owner_dependent: groups.filter(g => g.owner_dependent),
    totals: {projects_with_blockers: perProject.filter(p => p.blockers.length).length, items: entries.length, groups: groups.length, shared_groups: groups.filter(g => g.shared).length, owner_dependent_groups: groups.filter(g => g.owner_dependent).length}}
}

export function toMarkdown(r) {
  const L = ['# Blockers rollup', '']
  const t = r.totals
  L.push(`- reports read: ${r.reports_read}; with blockers: ${t.projects_with_blockers}; items: ${t.items}; distinct: ${t.groups}; shared: ${t.shared_groups}; owner-dependent: ${t.owner_dependent_groups}`)
  L.push(`- skipped: ${r.skipped.length}; classified (not read): ${r.classified}`, '')
  L.push('## Shared across projects')
  if (!r.shared.length) L.push('_none_')
  for (const g of r.shared) L.push(`- ${g.owner_dependent ? '**[owner]** ' : ''}${g.item} — ${g.projects.join(', ')}`)
  L.push('', '## Needs the owner')
  if (!r.owner_dependent.length) L.push('_none_')
  for (const g of r.owner_dependent) L.push(`- ${g.item} — ${g.projects.join(', ')}`)
  L.push('', '## By project')
  for (const p of r.projects) {
    L.push(`### ${p.project}`)
    if (!p.blockers.length) L.push('_no blockers reported_')
    for (const b of p.blockers) L.push(`- ${b.owner_dependent ? '**[owner]** ' : ''}${b.item}`)
  }
  if (r.skipped.length) { L.push('', '## Skipped'); for (const s of r.skipped) L.push(`- ${s.project}: ${s.reason}`) }
  return L.join('\n') + '\n'
}

// ---- op ----
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
export const OPS_FRAGMENT = {
  blockers_rollup: {auth: 'owner', desc: 'Owner only, never on MCP. Read-only: parse the Blockers section of the newest valid hourly report of every eligible non-classified project, group similar items across projects (token-set similarity >= 0.6), and mark owner/approval-dependent ones. Returns JSON and markdown. Classified projects are never opened.',
    input: obj({max_age_s: {type: 'integer', minimum: 60, maximum: 7 * 86400}})},
}

function readReport(dir, rel) {
  const p = join(dir, 'reports', ...rel.split('/'))
  try {
    const st = lstatSync(p)
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_REPORT_BYTES) return null
    return readFileSync(p, 'utf8')
  } catch { return null }
}

export function collect({db, cfg, now, maxAgeS = null}) {
  const el = eligibleProjectDirs(db, cfg)
  const out = {generated: now, reports: [], skipped: [], classified: el.classified, error: el.error}
  const limit = maxAgeS ?? el.oc.reportMaxAgeS
  for (const {name, dir} of el.projects) {
    const root = resolveRoot(dir).root
    const files = reportFiles(root)
    if (!files?.length) { out.skipped.push({project: name, reason: 'no_reports'}); continue }
    let found = null
    for (let i = files.length - 1; i >= 0 && !found; i--) {
      const text = readReport(root, files[i].rel)
      if (isValidReport(text)) found = {project: name, text, report: files[i].rel, age_s: Math.max(0, now - files[i].s), at: files[i].s}
    }
    if (!found) out.skipped.push({project: name, reason: 'no_valid_report'})
    else if (found.age_s > limit) out.skipped.push({project: name, reason: 'stale_report', age_s: found.age_s})
    else out.reports.push(found)
  }
  return out
}

export function createHandlers({db, cfg, now}) {
  return {
    blockers_rollup: (ctx, a = {}) => {
      const c = collect({db, cfg, now: now(), maxAgeS: a.max_age_s ?? null})
      const r = rollup(c.reports)
      const res = {generated: c.generated, reports_read: c.reports.length, classified: c.classified, skipped: c.skipped, ...(c.error ? {error: c.error} : {}), ...r,
        similarity_threshold: SIMILARITY}
      return {...res, markdown: toMarkdown(res)}
    },
  }
}
