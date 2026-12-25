// Knowledge-compartment disclosure control. Read-only is an operation permission, not a classification clearance:
// a non-owner caller sees another project only if the owner marked it 'public'; every other project appears solely
// as a stable opaque pseudonym and its paths, remotes and free text never leave the daemon. Pure helpers, zero deps.
import {createHmac, randomBytes} from 'node:crypto'
import {readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync} from 'node:fs'
import {dirname} from 'node:path'
import {pickBasis} from './basis.mjs'

export const LEVELS = ['public', 'restricted']
export const PSEUDO = /^member-[0-9a-f]{12}$/

// Per-install secret for pseudonyms (never exported; deleting the file rotates every pseudonym).
export function loadSecret(file) {
  try { const s = readFileSync(file, 'utf8').trim(); if (/^[0-9a-f]{64}$/.test(s)) return s } catch {}
  const s = randomBytes(32).toString('hex')
  mkdirSync(dirname(file), {recursive: true})
  // Atomic (tmp + rename): a crash mid-write must not leave a truncated secret that silently rotates every pseudonym.
  const tmp = file + '.tmp'
  try { writeFileSync(tmp, s + '\n', {mode: 0o600}); renameSync(tmp, file) } catch (e) { try { unlinkSync(tmp) } catch {} ; throw e }
  return s
}
export const pseudonym = (secret, id) => 'member-' + createHmac('sha256', secret).update('compartment\0' + id).digest('hex').slice(0, 12)

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// hidden: [{id, root, remote, worktree?, worktrees?}] projects the viewer may not identify. self: the caller's own id (never hidden). secret: pseudonym key.
export function makeViewer({secret, hidden = [], self = null, pseudo = pseudonym}) {
  // One entry per hidden project; every root/worktree seen for it (h.worktrees may list several) is scrubbed.
  const byId = new Map()
  for (const h of hidden) {
    if (h.id === self) continue
    const e = byId.get(h.id) ?? {id: h.id, remote: null, paths: new Set()}
    if (h.remote) e.remote = h.remote
    for (const x of [h.root, h.worktree, ...(h.worktrees ?? [])]) if (typeof x === 'string') e.paths.add(x)
    byId.set(h.id, e)
  }
  const rows = [...byId.values()]
  const map = new Map(rows.map(h => [h.id, pseudo(secret, h.id)]))
  const rev = new Map([...map].map(([k, v]) => [v, k]))
  // Fail closed: two hidden projects must never share a pseudonym (it would silently map one onto the other).
  if (rev.size !== map.size) throw Object.assign(Error('pseudonym collision'), {code: 'E_INTERNAL'})
  const pats = [], idPats = []
  for (const h of rows) {
    const p = map.get(h.id)
    for (const path of [...h.paths].filter(x => x.length > 3)) {
      // Any run of / and \ matches any separator run, so forward, back, doubled and mixed spellings are all caught.
      pats.push([new RegExp(path.split(/[\\/]+/).map(esc).join('[\\\\/]+'), 'gi'), '<redacted-path>'])
    }
    if (h.remote) pats.push([new RegExp(esc(h.remote), 'gi'), '<redacted-remote>'])
    idPats.push([new RegExp('(?<![A-Za-z0-9])' + esc(h.id) + '(?![A-Za-z0-9])', 'gi'), p])
  }
  // Paths and remotes (longest first) before bare ids, so a path is replaced whole before the id it contains.
  pats.sort((a, b) => b[0].source.length - a[0].source.length)
  pats.push(...idPats)
  const text = s => { let o = s; for (const [re, to] of pats) o = o.replace(re, to); return o }
  const walk = v => {
    if (typeof v === 'string') return text(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x)]))
    return v
  }
  return {
    self, hiddenIds: new Set(map.keys()), map, rev, scrub: walk, text,
    // Caller-supplied project reference -> real id. A pseudonym resolves; a hidden project's REAL id never does (looks unknown).
    input: id => typeof id !== 'string' ? id : rev.has(id) ? rev.get(id) : map.has(id) ? 'unknown-' + id.slice(0, 20) : id,
    alias: id => map.get(id) ?? id,
    order,
  }
}

// Order by the shown (viewer-mapped) value so neither real ids nor recency leak through ordering: objects keyed by pseudonyms
// are re-keyed in sorted order, and arrays whose elements carry a pseudonymous `id` are sorted by it. Applied after scrub.
const byStr = (a, b) => a < b ? -1 : a > b ? 1 : 0
export function order(v) {
  if (Array.isArray(v)) {
    const r = v.map(order)
    if (r.length > 1 && r.every(x => x && typeof x === 'object' && typeof x.id === 'string') && r.some(x => PSEUDO.test(x.id))) r.sort((a, b) => byStr(a.id, b.id))
    return r
  }
  if (v && typeof v === 'object') {
    let ents = Object.entries(v).map(([k, x]) => [k, order(x)])
    if (ents.some(([k]) => PSEUDO.test(k))) ents = ents.sort((a, b) => byStr(a[0], b[0]))
    return Object.fromEntries(ents)
  }
  return v
}

// Legislature views as seen by a non-owner: any record authored by a hidden project (field `author` or `actor`) loses its free text
// (rationale, note) and its capacity assessment; its structured basis keeps only the fields the author authorized. Structure, types,
// choices, counts and threshold math remain. Identity is pseudonymized afterwards by viewer.scrub.
const LEG_TEXT = ['rationale', 'note']
export function redactLegislature(v, viewer, policy = new Map()) {
  if (!viewer) return v
  const walk = x => {
    if (Array.isArray(x)) return x.map(walk)
    if (!x || typeof x !== 'object') return x
    const o = Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]))
    const who = typeof x.author === 'string' ? x.author : typeof x.actor === 'string' ? x.actor : null
    if (who && who !== viewer.self) {
      if (viewer.hiddenIds.has(who)) {
        for (const k of LEG_TEXT) if (k in o) o[k] = o[k] == null ? o[k] : null
        if ('capacity' in o) o.capacity = null
        if (o.subject && typeof o.subject === 'object') o.subject = {...o.subject, rationale: null}
      }
      if ('basis' in o) o.basis = pickBasis(x.basis, policy.get(who)) ?? null
      if (o.subject && typeof o.subject === 'object' && 'basis' in o.subject) o.subject = {...o.subject, basis: pickBasis(o.subject.basis, policy.get(who)) ?? null}
    }
    return o
  }
  return walk(v)
}

// Council view as seen by a non-owner: free text authored by hidden projects is dropped, structure and counts remain.
// The structured `basis` is shown only for the fields its author authorized (policy: Map project id -> allowed field names;
// absent = nothing). This applies to every author except the viewer itself, public or restricted, and never reveals identity.
export function redactCouncil(v, viewer, policy = new Map()) {
  if (!v || typeof v !== 'object' || !viewer) return v
  const hid = id => viewer.hiddenIds.has(id)
  const withBasis = (id, o, basis) => {
    const b = id === viewer.self ? basis : pickBasis(basis, policy.get(id))
    return b ? {...o, basis: b} : o
  }
  const out = {...v}
  if (v.statements) out.statements = Object.fromEntries(Object.entries(v.statements).map(([id, st]) => {
    const {basis, ...rest} = st ?? {}
    return [id, withBasis(id, hid(id) ? {stage: st.stage, at: st.at} : rest, basis)]
  }))
  if (v.proposals) out.proposals = Object.fromEntries(Object.entries(v.proposals).map(([id, rows]) => [id, !Array.isArray(rows) ? rows : rows.map(row => {
    const {basis, ...rest} = row
    return withBasis(id, hid(id) ? {stage: row.stage, shares: row.shares, at: row.at} : rest, basis)
  })]))
  if (v.requests) out.requests = Object.fromEntries(Object.entries(v.requests).map(([k, r]) => [k, hid(r.to) ? {...r, note: null} : r]))
  return out
}
