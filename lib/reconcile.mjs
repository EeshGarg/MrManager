// Reconciliation + operational health. Pure functions: callers pass plain rows, all times are unix seconds.
// Participation is never inferred: every state is derived only from the evidence passed in.
import {sanitize} from './channel.mjs'

export const CODES = ['ACTIVE_WITHOUT_SESSION', 'SESSION_WITHOUT_SEAT', 'SEAT_WITHOUT_SESSION', 'STALE_SESSION', 'NO_PRODUCTIVITY_REPORTS', 'KEEPER_ONLY']
export const STATES = ['registered', 'approved', 'keeper_reachable', 'ai_session_active', 'workload_executing', 'council_seated', 'productivity_reporting']
const DEFAULTS = {session_ttl_s: 180, keeper_ttl_s: 180, active_window_s: 1800, workload_window_s: 900, productivity_window_s: 86400}

export const isKeeperSession = s => s?.keeper === true || /keeper/i.test(String(s?.client ?? ''))

// Distinguishes "no measurement" from a real zero. unknown/stale/missing => value null.
export function measured(value, state = 'ok') {
  const bad = state === 'unknown' || state === 'stale' || state === 'missing' || state === 'unavailable'
  if (bad || value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) return {value: null, state: 'unavailable'}
  return {value, state}
}
const show = (m, suffix = '') => m.value === null ? 'unavailable' : `${m.value}${suffix}`

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

export function reconcile({projects = [], sessions = [], keepers = [], councils = {}, events = [], workloads = [], now, cfg = {}} = {}) {
  if (!Number.isFinite(now)) throw new TypeError('now (unix seconds) is required')
  const c = {...DEFAULTS, ...cfg}
  const seated = new Set()
  for (const pool of Object.keys(councils || {})) for (const id of Object.keys(councils[pool]?.roster ?? {})) seated.add(id)
  const rows = [], discrepancies = []
  for (const p of [...projects].sort((a, b) => cmp(a.id, b.id))) {
    const id = p.id
    const mine = sessions.filter(s => s.project === id && !isKeeperSession(s))
    const live = mine.filter(s => s.ended == null)
    const active = live.filter(s => now - s.seen <= c.session_ttl_s)
    const stale = live.filter(s => now - s.seen > c.session_ttl_s)
    const keeperSeen = Math.max(-Infinity, ...keepers.filter(k => k.project === id).map(k => k.seen ?? -Infinity),
      ...sessions.filter(s => s.project === id && isKeeperSession(s) && s.ended == null).map(s => s.seen))
    const leaseActive = workloads.some(w => w.project === id && w.active !== false && (w.expires == null || w.expires > now))
    const lastEvent = Math.max(-Infinity, ...events.filter(e => e.project === id).map(e => e.t))
    const state = {
      registered: true,
      approved: p.status === 'APPROVED',
      keeper_reachable: now - keeperSeen <= c.keeper_ttl_s,
      ai_session_active: active.length > 0,
      workload_executing: leaseActive || now - lastEvent <= c.workload_window_s,
      council_seated: seated.has(id),
      productivity_reporting: now - lastEvent <= c.productivity_window_s,
    }
    const recent = p.last_active != null && now - p.last_active <= c.active_window_s
    const add = code => discrepancies.push({project: id, code})
    if (recent && !state.ai_session_active) add('ACTIVE_WITHOUT_SESSION')
    if (state.ai_session_active && !state.council_seated && state.approved) add('SESSION_WITHOUT_SEAT')
    if (state.council_seated && !state.ai_session_active) add('SEAT_WITHOUT_SESSION')
    if (stale.length && !state.ai_session_active) add('STALE_SESSION')
    if (state.approved && !state.productivity_reporting) add('NO_PRODUCTIVITY_REPORTS')
    if (state.keeper_reachable && !state.ai_session_active) add('KEEPER_ONLY')
    rows.push({project: id, status: p.status, ...state})
  }
  discrepancies.sort((a, b) => cmp(a.project, b.project) || CODES.indexOf(a.code) - CODES.indexOf(b.code))
  const counts = Object.fromEntries(STATES.map(s => [s, rows.filter(r => r[s]).length]))
  const by_code = Object.fromEntries(CODES.map(k => [k, discrepancies.filter(d => d.code === k).length]))
  return {now, total: rows.length, projects: rows, counts, discrepancies, by_code}
}

// usage: {windows: {five_hour: {used, state, elapsed}, ...}} (percent). councils: {proposals, votes, transfers, convened}; each may be null = unavailable.
// leases: {active, expired?}
export function healthReport({reconciliation, usage = {}, councils = {}, leases = {}, now} = {}) {
  const r = reconciliation
  if (!r) throw new TypeError('reconciliation required')
  const t = now ?? r.now
  const wins = Object.keys(usage.windows ?? {}).sort().map(w => {
    const x = usage.windows[w]
    const used = measured(x.used, x.state ?? 'ok'), elapsed = measured(x.elapsed, x.elapsed == null ? 'unknown' : 'ok')
    return {window: w, used, elapsed, state: used.state}
  })
  const council = {
    convened: measured(councils.convened), proposals: measured(councils.proposals), votes: measured(councils.votes), transfers: measured(councils.transfers),
  }
  const lease = {active: measured(leases.active), expired: measured(leases.expired)}
  const json = {generated: t, projects: r.total, counts: r.counts, by_code: r.by_code, discrepancies: r.discrepancies, council, leases: lease, usage: wins}
  const L = ['# Operational health', '', `Generated: ${new Date(t * 1000).toISOString()}`, '', '## Projects', `Total: ${r.total}`]
  for (const s of STATES) L.push(`- ${s}: ${r.counts[s]}`)
  L.push('', '## Discrepancies')
  if (!r.discrepancies.length) L.push('None.')
  for (const k of CODES) if (r.by_code[k]) L.push(`- ${k} (${r.by_code[k]}): ${r.discrepancies.filter(d => d.code === k).map(d => d.project).join(', ')}`)
  L.push('', '## Council', ...Object.entries(council).map(([k, m]) => `- ${k}: ${show(m)}`))
  L.push('', '## Leases', ...Object.entries(lease).map(([k, m]) => `- ${k}: ${show(m)}`))
  L.push('', '## Usage vs elapsed')
  if (!wins.length) L.push('No windows reported.')
  for (const w of wins) L.push(`- ${w.window}: used ${show(w.used, '%')}, elapsed ${show(w.elapsed, '%')}, telemetry ${w.state === 'ok' ? 'ok' : w.used.value === null ? 'unavailable' : w.state}`)
  const markdown = L.join('\n') + '\n'
  const s = sanitize(markdown)
  if (!s.ok) throw Object.assign(new Error('health report failed sanitizer: ' + s.problems.join('; ')), {code: 'E_SANITIZE'})
  return {json, markdown}
}
