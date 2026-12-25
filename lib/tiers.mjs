// Owner-directed classification tiers. Names live ONLY in the owner's local config (classification_tiers); the repository
// contains no project names. Tier resolution is pure and deterministic: strict wins over elevated; no match = standard.
//   strict   - strictly restricted and compartmentalized (always restricted, never org-shared, never remote, workqueue floor L4)
//   elevated - elevated IP protection, immediately below strict (public only by audited override, trusted workers only, floor L3)
//   standard - may collaborate broadly within authorized access; grants no credential/personal/sensitive-operational access.
// A match is a case-insensitive project-id prefix or a repo-basename glob ('*' only). Tiers are restrictions, so they are enforced.
import {basename} from 'node:path'

export const TIERS = ['standard', 'elevated', 'strict']
export const TIER_RANK = {standard: 0, elevated: 1, strict: 2}
export const TIER_WQ_FLOOR = {standard: null, elevated: 'L3', strict: 'L4'}
export const BASIS_LIMIT_STRICT = ['priority', 'blocked_on']

const MAX_MATCHES = 200, MAX_LEN = 120
export function normalizeTiers(cfg) {
  const t = cfg?.classification_tiers
  const list = v => [...new Set((Array.isArray(v) ? v : []).filter(s => typeof s === 'string').map(s => s.trim().toLowerCase()).filter(s => s && s.length <= MAX_LEN))].slice(0, MAX_MATCHES)
  return {strict: list(t?.strict), elevated: list(t?.elevated)}
}
const globRe = m => new RegExp('^' + m.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
const base = p => { try { return typeof p === 'string' && p ? basename(p.replace(/\\/g, '/').replace(/\/+$/, '').replace(/\.git$/i, '')).toLowerCase() : '' } catch { return '' } }
// ident: {id, root, remote}. Matches the id prefix OR the basename of the root / remote path.
export function matches(match, ident) {
  const id = String(ident?.id ?? '').toLowerCase(), names = [base(ident?.root), base(ident?.remote)].filter(Boolean)
  if (id && id.startsWith(match)) return true
  const re = globRe(match)
  return names.some(n => re.test(n))
}
export function resolveTier(cfg, ident) {
  const t = normalizeTiers(cfg)
  if (t.strict.some(m => matches(m, ident))) return 'strict'
  if (t.elevated.some(m => matches(m, ident))) return 'elevated'
  return 'standard'
}
export const atLeast = (tier, min) => TIER_RANK[tier] >= TIER_RANK[min]
// Raise (never lower) a declared work classification to the tier's floor.
export function workFloor(tier, declared) {
  const f = TIER_WQ_FLOOR[tier]
  return f && declared < f ? f : declared
}
// Tier pattern health (pure). Reports every strict/elevated pattern that matches NO registered project. A dead pattern means the
// project it was written for resolves to 'standard' and silently loses its protections (the pattern may name a project that has
// not registered yet, so this is a loud warning, never a failure). rows: [{id, root, remote}]. Owner view lists patterns.
export function tierPatternHealth(cfg, rows = []) {
  const t = normalizeTiers(cfg), unmatched = []
  for (const tier of ['strict', 'elevated']) for (const pattern of t[tier]) if (!rows.some(r => matches(pattern, r))) unmatched.push({tier, pattern})
  return {configured: {strict: t.strict.length, elevated: t.elevated.length}, unmatched, unmatched_count: unmatched.length,
    warning: unmatched.length ? `WARNING: ${unmatched.length} classification tier pattern(s) match no registered project; a project they were meant to protect resolves to 'standard' and loses its protections. Check each pattern against the registered project id and folder name.` : null}
}
export const tierHealthView = (h, owner) => owner ? h : {unmatched_count: h.unmatched_count, warning: h.warning}
export const tierHealthMarkdown = h => h.unmatched_count ? `## Classification tier patterns\n- WARNING: ${h.unmatched_count} configured strict/elevated pattern(s) match no registered project; a project meant to be protected may be resolving to standard. Owner: run classification_tiers and fix the config.\n` : ''
