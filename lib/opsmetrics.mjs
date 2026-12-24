// Operational utilization metrics over a window, read from the daemon's own records. Read-only; no model calls, nothing is started or stopped.
// Every value is {value, state, ...}: state is 'measured' | 'estimated' | 'unknown'. Unknown is value:null and is never rendered as 0 (AGENTS.md sections 2, 6, 11).
// Keeper sessions never count as agents or as activity. Provider-reported and self-reported figures stay in separate, labeled fields.
import {normalizeConfig, availableSpans} from './mrlan.mjs'

const num = v => typeof v === 'number' && Number.isFinite(v)
const round = (v, d = 2) => num(v) ? Math.round(v * 10 ** d) / 10 ** d : v
export const IDLE_GAP_S = 300          // a pause longer than this between activity of an open AI session is idle time
export const STALE_TELEMETRY_S = 600
const unknown = (why, extra = {}) => ({value: null, state: 'unknown', reason: why, ...extra})
const hasTable = (db, t) => !!db.prepare("SELECT 1 x FROM sqlite_master WHERE type='table' AND name=?").get(t)

function mergeSpans(spans) {
  const out = []
  for (const [s, e] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (!(e > s)) continue
    const last = out.at(-1)
    if (last && s <= last[1]) last[1] = Math.max(last[1], e); else out.push([s, e])
  }
  return out
}
const total = spans => spans.reduce((a, [s, e]) => a + (e - s), 0)
function subtract(spans, cuts) {
  let out = spans
  for (const [cs, ce] of mergeSpans(cuts)) out = out.flatMap(([s, e]) => ce <= s || cs >= e ? [[s, e]] : [[s, Math.min(e, cs)], [Math.max(s, ce), e]].filter(([a, b]) => b > a))
  return out
}
function intersect(a, b) {
  const out = []
  for (const [s1, e1] of a) for (const [s2, e2] of b) { const s = Math.max(s1, s2), e = Math.min(e1, e2); if (e > s) out.push([s, e]) }
  return mergeSpans(out)
}

// ---- agent idle ----
function sessionsIn(db, from, now, pool) {
  return db.prepare(`SELECT project,id,started,seen,ended FROM sessions WHERE coalesce(kind,'')<>'keeper' AND id NOT LIKE 'keeper-%'
    AND started<=? AND coalesce(ended,seen,started)>=?${pool ? ' AND pool=?' : ''}`).all(...(pool ? [now, from, pool] : [now, from]))
    .map(s => ({...s, a: Math.max(s.started, from), b: Math.min(s.ended ?? s.seen ?? s.started, now)})).filter(s => s.b >= s.a)
}

function idleMetric(db, from, now, pool) {
  const ss = sessionsIn(db, from, now, pool)
  if (!ss.length) return {idle_s: unknown('no_session_data'), by_project: [], active_session_s: unknown('no_session_data')}
  const ev = db.prepare(`SELECT project,t FROM events WHERE t>=? AND t<=?${pool ? ' AND pool=?' : ''} ORDER BY t`).all(...(pool ? [from, now, pool] : [from, now]))
  const byP = new Map()
  for (const s of ss) (byP.get(s.project) ?? byP.set(s.project, []).get(s.project)).push([s.a, s.b])
  const rows = []
  let idle = 0, active = 0, noData = 0
  for (const [project, sp] of [...byP].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
    const spans = mergeSpans(sp), times = ev.filter(e => e.project === project).map(e => e.t)
    active += total(spans)
    if (!times.length) { noData++; rows.push({project, idle_s: null, state: 'unknown', verified: 0}); continue }
    let pIdle = 0
    for (const [s, e] of spans) {
      const pts = [s, ...times.filter(t => t >= s && t <= e), e]
      for (let i = 1; i < pts.length; i++) if (pts[i] - pts[i - 1] > IDLE_GAP_S) pIdle += pts[i] - pts[i - 1]
    }
    idle += pIdle; rows.push({project, idle_s: pIdle, state: 'estimated'})
  }
  const withData = rows.filter(r => r.state === 'estimated').length
  const idleM = withData
    ? {value: idle, state: 'estimated', basis: 'gaps over 5 min between self-reported events within open AI sessions; keepers excluded', projects_without_activity_data: noData,
      fraction_of_active_session_time: active > 0 ? round(idle / active, 4) : null}
    : unknown('sessions_have_no_reported_activity', {projects_without_activity_data: noData})
  return {idle_s: idleM, by_project: rows, active_session_s: {value: active, state: 'measured'}}
}

// ---- queue starvation ----
function starvationMetric(db, from, now, pool) {
  const ss = sessionsIn(db, from, now, pool)
  if (!ss.length) return unknown('no_session_data')
  if (!hasTable(db, 'work_items')) return unknown('no_work_queue')
  const items = db.prepare('SELECT state,created,updated FROM work_items').all()
    .map(w => [w.created, w.state === 'queued' || w.state === 'claimed' ? now + 1 : Math.max(w.updated ?? w.created, w.created)])
  let starved = 0, active = 0
  for (let m = Math.ceil(from / 60) * 60; m <= now; m += 60) {
    if (!ss.some(s => s.a <= m && m <= s.b)) continue
    active++
    if (!items.some(([a, b]) => a <= m && m < b)) starved++
  }
  if (!active) return unknown('no_active_session_minutes')
  return {value: starved, state: 'estimated', unit: 'minutes', active_session_minutes: active, fraction: round(starved / active, 4),
    basis: 'minutes with an open AI session and no queued or claimed work item; item history is reconstructed from created/updated times'}
}

// ---- compute utilization ----
function computeMetric(db, from, now, mrlan, exceptions) {
  const c = normalizeConfig(mrlan)
  const ledger = hasTable(db, 'compute_jobs')
  const names = new Set(Object.keys(c.workers))
  if (ledger) for (const r of db.prepare("SELECT DISTINCT worker FROM compute_jobs WHERE worker<>'local'").all()) names.add(r.worker)
  const out = {}
  for (const w of [...names].sort()) {
    const down = (exceptions ?? []).filter(x => (x.worker == null || x.worker === w) && num(x.from) && num(x.to)).map(x => [x.from, x.to])
    const avail = subtract(availableSpans(c, w, from, now), down), availS = total(avail)
    if (!ledger) { out[w] = unknown('no_job_ledger', {available_s: round(availS, 0)}); continue }
    const rows = db.prepare('SELECT started,finished,exec_s FROM compute_jobs WHERE worker=?').all(w)
    if (!rows.length) { out[w] = unknown('no_job_telemetry', {available_s: round(availS, 0)}); continue }
    if (!(availS > 0)) { out[w] = unknown('no_available_time_in_window', {available_s: 0}); continue }
    const busy = mergeSpans(rows.map(r => {
      const e = r.finished, s = r.started ?? (num(r.exec_s) && e != null ? e - r.exec_s : null)
      return e == null || s == null ? null : [s, e]
    }).filter(Boolean))
    const busyS = total(intersect(busy, avail))
    out[w] = {value: round(busyS / availS, 4), state: 'measured', busy_s: round(busyS, 0), available_s: round(availS, 0),
      downtime_excluded_s: round((now - from) - availS, 0), basis: 'compute_jobs ledger (dispatched jobs only) over scheduled availability'}
  }
  if (!names.size) return {value: null, state: 'unknown', reason: 'no_workers_configured', by_worker: {}, target: [80, 95]}
  const known = Object.values(out).filter(v => v.state === 'measured')
  const bs = known.reduce((a, v) => a + v.busy_s, 0), as = known.reduce((a, v) => a + v.available_s, 0)
  return {value: as > 0 ? round(bs / as, 4) : null, state: as > 0 ? 'measured' : 'unknown', by_worker: out, target: [80, 95],
    ...(as > 0 ? {} : {reason: 'no_worker_telemetry'})}
}

// ---- token consumption ----
function tokenMetric(db, from, now, pool) {
  const prov = {}
  const pools = pool ? [pool] : db.prepare('SELECT DISTINCT pool FROM telemetry ORDER BY pool').all().map(r => r.pool)
  for (const pl of pools) for (const win of ['five_hour', 'seven_day']) {
    const rows = db.prepare('SELECT used,captured,resets FROM telemetry WHERE pool=? AND win=? AND captured>=? AND captured<=? ORDER BY captured').all(pl, win, from, now)
    const last = db.prepare('SELECT used,captured,resets FROM telemetry WHERE pool=? AND win=? AND captured<=? ORDER BY captured DESC LIMIT 1').get(pl, win, now)
    let consumed = null
    for (let i = 1; i < rows.length; i++) if (rows[i].resets === rows[i - 1].resets) consumed = (consumed ?? 0) + Math.max(0, rows[i].used - rows[i - 1].used)
    prov[`${pl}_${win}`] = last
      ? {used_pct: {value: last.used, state: now - last.captured <= STALE_TELEMETRY_S ? 'measured' : 'stale', captured: last.captured},
        consumed_points_in_window: consumed === null ? unknown('fewer_than_two_samples') : {value: round(consumed, 2), state: 'measured'}, source: 'provider_reported'}
      : {used_pct: unknown('no_telemetry'), consumed_points_in_window: unknown('no_telemetry'), source: 'provider_reported'}
  }
  const r = db.prepare(`SELECT count(tokens) a, sum(tokens) tokens, sum(input_tokens) i, sum(output_tokens) o FROM events WHERE t>=? AND t<=?${pool ? ' AND pool=?' : ''}`)
    .get(...(pool ? [from, now, pool] : [from, now]))
  const self = r.a > 0 ? {value: r.tokens, state: 'estimated', input_tokens: r.i ?? null, output_tokens: r.o ?? null, events_reporting: r.a, source: 'self_reported'}
    : unknown('no_self_reported_tokens', {source: 'self_reported'})
  return {provider_reported: prov, self_reported: self}
}

// ---- verified output ----
function outputMetric(db, from, now, pool) {
  const e = db.prepare(`SELECT project,count(*) n, sum(tasks) tasks FROM events WHERE kind='verified' AND t>=? AND t<=?${pool ? ' AND pool=?' : ''} GROUP BY project`)
    .all(...(pool ? [from, now, pool] : [from, now]))
  const w = hasTable(db, 'work_items')
    ? db.prepare("SELECT project,count(*) n FROM work_items WHERE state='done' AND evidence<>'[]' AND updated>=? AND updated<=? GROUP BY project").all(from, now) : null
  const events = e.reduce((a, r) => a + r.n, 0), items = w ? w.reduce((a, r) => a + r.n, 0) : null
  return {value: events + (items ?? 0), state: 'measured', verified_events: events, verified_tasks_self_reported: e.some(r => r.tasks != null) ? e.reduce((a, r) => a + (r.tasks ?? 0), 0) : null,
    work_items_completed_with_evidence: items ?? unknown('no_work_queue'), source: 'self_reported events; work items with recorded evidence',
    note: 'counts of verified records, not a productivity score', _by_project: new Map([...e.map(r => [r.project, r.n]), ...(w ?? []).map(r => [r.project, r.n])].reduce((m, [p, n]) => m.set(p, (m.get(p) ?? 0) + n), new Map()))}
}

// opsMetrics(db, now, window_s, {mrlan, exceptions, pool, viewer_project}): viewer_project null = owner (projects listed); a project id gets its own row
// and a count of the others, never their names.
export function opsMetrics(db, now, window = 86400, {mrlan = null, exceptions = [], pool = null, viewer_project = null} = {}) {
  if (!num(now) || !num(window) || window <= 0) throw Object.assign(new Error('opsMetrics needs now and a positive window (seconds)'), {code: 'E_INVALID'})
  const from = now - window
  const idle = idleMetric(db, from, now, pool), out = outputMetric(db, from, now, pool)
  const byP = out._by_project; delete out._by_project
  const rows = idle.by_project.map(r => ({project: r.project, idle_s: r.idle_s, idle_state: r.state, verified: byP.get(r.project) ?? 0}))
  for (const [project, verified] of byP) if (!rows.some(r => r.project === project)) rows.push({project, idle_s: null, idle_state: 'unknown', verified})
  rows.sort((a, b) => a.project < b.project ? -1 : 1)
  const scoped = viewer_project == null ? {projects: rows}
    : {projects: {own: rows.find(r => r.project === viewer_project) ?? null, other_projects: rows.filter(r => r.project !== viewer_project).length}}
  return {advisory: true, read_only: true, window_s: window, from, now,
    targets: {ai_allowance_pct: [90, 95], eligible_compute_pct: [80, 95], avoidable_agent_idle: 0, note: 'proposed operating targets, not measured utilization'},
    agent_idle_s: idle.idle_s, active_session_s: idle.active_session_s, queue_starvation: starvationMetric(db, from, now, pool),
    compute_utilization: computeMetric(db, from, now, mrlan, exceptions), tokens: tokenMetric(db, from, now, pool), verified_output: out, ...scoped,
    notes: ['unknown means not measured; it is never zero', 'keeper heartbeats are liveness only and are excluded from agents and activity']}
}
