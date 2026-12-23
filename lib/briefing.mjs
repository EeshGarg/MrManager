// Operational report + 08:00 America/Detroit briefing scheduler. Zero deps.
// Numbers are never invented: missing/unknown/stale -> {value:null,state:'unavailable'}, rendered "unavailable", never 0.
import {measured} from './reconcile.mjs'
import {sanitize} from './channel.mjs'

export const SCHEMA = 'mrm-ops-report/1'
export const DEFAULT_TZ = 'America/Detroit'
export const BRIEFING_HOUR = 8
export const CONTACT_START_H = 8
export const CONTACT_END_H = 21

export const DEFAULT_PROMO_EVENTS = Object.freeze([
  {at: '2026-12-24T12:00', kind: 'forecast_reminder'},
  {at: '2026-12-24T13:30', kind: 'reconcile'},
  {at: '2026-12-24T13:50', kind: 'final_reminder'},
  {at: '2026-12-24T14:00', kind: 'planned_manual_reset', note: 'manual only — never automatic'},
  // The full reset expires 2026-12-25 02:59 EST. Reviews stay inside operator contact hours (08:00-21:00); owner decides.
  {at: '2026-12-24T17:00', kind: 'reset_review', note: 'review the expiring full reset (expires 2026-12-25 02:59 EST); owner decides, never automatic'},
  {at: '2026-12-24T20:30', kind: 'reset_final_review', note: 'last review inside contact hours; reset expires 2026-12-25 02:59 EST; owner decides, never automatic'},
].map(e => Object.freeze(e)))

// ---- time ----
export function toDate(now) {
  if (now instanceof Date) return now
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now < 1e11 ? now * 1000 : now) // unix seconds or ms
  if (typeof now === 'string' && !Number.isNaN(Date.parse(now))) return new Date(now)
  throw new TypeError('now must be a Date, unix seconds, ms, or ISO string')
}
const fmtCache = new Map()
const fmt = tz => {
  if (!fmtCache.has(tz)) fmtCache.set(tz, new Intl.DateTimeFormat('en-US', {timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'}))
  return fmtCache.get(tz)
}
// Wall-clock parts of an instant in tz.
export function localParts(now, tz = DEFAULT_TZ) {
  const o = {}
  for (const p of fmt(tz).formatToParts(toDate(now))) if (p.type !== 'literal') o[p.type] = Number(p.value)
  return {year: o.year, month: o.month, day: o.day, hour: o.hour % 24, minute: o.minute, second: o.second}
}
const pad = n => String(n).padStart(2, '0')
export const localDate = (now, tz = DEFAULT_TZ) => { const p = localParts(now, tz); return `${p.year}-${pad(p.month)}-${pad(p.day)}` }
const offsetMs = (ms, tz) => { const p = localParts(new Date(ms), tz); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000 }

// Wall-clock 'YYYY-MM-DDTHH:mm[:ss]' in tz -> UTC Date. Strings with Z/offset are absolute. Spring-forward gap times roll forward; fall-back overlap takes the first (DST) occurrence.
export function zonedToDate(local, tz = DEFAULT_TZ) {
  const s = String(local)
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s)) return new Date(s)
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s)
  if (!m) throw new TypeError('bad local time: ' + s)
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0))
  const cands = [...new Set([wall - offsetMs(wall - 864e5, tz), wall - offsetMs(wall + 864e5, tz)])]
  const valid = cands.filter(c => offsetMs(c, tz) === wall - c).sort((a, b) => a - b)
  if (valid.length) return new Date(valid[0])
  return new Date(wall - offsetMs(wall - 864e5, tz)) // nonexistent wall time: use pre-transition offset (rolls forward)
}

export function isContactHours(now, {tz = DEFAULT_TZ} = {}) {
  const h = localParts(now, tz).hour
  return h >= CONTACT_START_H && h < CONTACT_END_H
}

// ---- scheduler ----
// state = {fired:{id:isoFiredAt}, missed:{id:iso}}; mutated in place so persisting it makes firing idempotent across restarts.
export const newScheduleState = () => ({fired: {}, missed: {}})
export function schedule(now, {tz = DEFAULT_TZ, events = [], state = newScheduleState(), grace_s = 6 * 3600, briefing = true} = {}) {
  const t = toDate(now)
  state.fired ??= {}; state.missed ??= {}
  const due = []
  const fire = (id, rec) => { state.fired[id] = t.toISOString(); due.push({id, ...rec, fired_at: t.toISOString()}) }
  if (briefing) {
    const p = localParts(t, tz), day = localDate(t, tz), id = `daily_briefing:${day}`
    if ((p.hour > BRIEFING_HOUR || (p.hour === BRIEFING_HOUR && p.minute >= 0)) && !state.fired[id]) {
      fire(id, {kind: 'daily_briefing', at: `${day}T${pad(BRIEFING_HOUR)}:00`, tz, automatic: true})
    }
  }
  for (const e of events) {
    const id = `${e.at}|${e.kind}`
    if (state.fired[id] || state.missed[id]) continue
    const at = zonedToDate(e.at, tz)
    if (t < at) continue
    const late_s = Math.round((t - at) / 1000)
    if (late_s > grace_s) { state.missed[id] = t.toISOString(); continue }
    // planned_manual_reset is only ever a reminder to the operator; this module never performs a reset.
    fire(id, {kind: e.kind, at: e.at, tz, late_s, note: e.note ?? null, automatic: false})
  }
  return due
}

// ---- report ----
const isObj = v => v && typeof v === 'object' && !Array.isArray(v)
// number/null/{value,state} -> measured; plain object of those -> recursive; anything else unavailable.
function norm(x) {
  if (x === undefined || x === null) return measured(null)
  if (typeof x === 'number') return measured(x)
  if (isObj(x) && ('value' in x || 'state' in x)) return measured(x.value, x.state ?? 'ok')
  if (isObj(x)) return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, norm(v)]))
  return measured(null)
}
const isM = o => isObj(o) && 'state' in o && 'value' in o && Object.keys(o).length === 2
const show = m => isM(m) ? (m.value === null ? 'unavailable' : String(m.value)) : isObj(m) ? Object.entries(m).map(([k, v]) => `${flat(k, 60)} ${show(v)}`).join(', ') : 'unavailable'
const strs = a => (Array.isArray(a) ? a : []).map(String)
const str = v => (v === undefined || v === null || v === '' ? null : String(v))
// One line per item: control characters (incl. newlines) collapse to spaces and markdown structure is neutralised,
// so text from other projects cannot forge headings or "verified" lines in the operator report.
const flat = (x, n = 300) => String(x).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/^[\s#>|*-]+/, '').replace(/[`|]/g, "'").slice(0, n)
const list = a => a.length ? a.map(x => `- ${flat(x)}`) : ['- none reported']

// Short Utilization section: advice and metrics keep their states; unknown renders 'unavailable', never 0.
const mv = (m, unit = '') => m && m.value !== null && m.value !== undefined && m.state !== 'unknown' ? `${m.value}${unit} (${m.state})` : 'unavailable'
function utilization(u) {
  if (!isObj(u)) return null
  const a = isObj(u.advice) ? u.advice : null, m = isObj(u.metrics) ? u.metrics : null
  const cu = m?.compute_utilization
  return {
    concurrency: a ? {direction: str(a.direction), recommended_agents: a.recommended_agents ?? null, current_agents: a.current_agents ?? null, limited_by: str(a.limited_by), reasons: strs(a.reasons).slice(0, 8), advisory: true} : null,
    pacing: isObj(u.pacing) ? {class: str(u.pacing.class), action: str(u.pacing.action), binding: str(u.pacing.binding), concurrency_delta: Number.isFinite(u.pacing.concurrency_delta) ? u.pacing.concurrency_delta : null, state: str(u.pacing.state), projected: Number.isFinite(u.pacing.projected_at_reset?.value) ? u.pacing.projected_at_reset.value : null, advisory: true} : null,
    agent_idle_s: m ? m.agent_idle_s ?? null : null, queue_starvation_min: m ? m.queue_starvation ?? null : null,
    compute_utilization: cu ? {value: typeof cu.value === 'number' ? Math.round(cu.value * 1000) / 10 : null, state: cu.state ?? 'unknown'} : null,
    verified_output: m ? {value: m.verified_output?.value ?? null, state: m.verified_output?.state ?? 'unknown'} : null,
  }
}
function utilLines(u) {
  if (!u) return ['- not reported']
  const c = u.concurrency, out = []
  out.push(c ? `- Concurrency advice (advisory): ${c.direction ?? 'unavailable'}; recommended ${c.recommended_agents ?? 'unavailable'}, current ${c.current_agents ?? 'unavailable'}, limited by ${c.limited_by ?? 'unavailable'}` : '- Concurrency advice: unavailable')
  const pc = u.pacing
  out.push(pc ? `- Pacing (advisory, estimated projection): ${pc.class ?? 'unknown'}; action ${pc.action ?? 'hold'}; concurrency delta ${pc.concurrency_delta ?? 'unavailable'}; binding ${pc.binding ?? 'unknown'}; projected at reset ${pc.projected ?? 'unavailable'}%` : '- Pacing: unavailable')
  out.push(`- Agent idle: ${mv(u.agent_idle_s, ' s')}; queue starvation: ${mv(u.queue_starvation_min, ' min')}`)
  out.push(`- Compute utilization (scheduled availability): ${mv(u.compute_utilization, '%')}; verified output records: ${mv(u.verified_output)}`)
  return out
}

export function report(i = {}) {
  const now = toDate(i.now ?? new Date())
  const cap = i.capabilities ?? {}
  const capabilities = {operational: strs(cap.operational), advisory: strs(cap.advisory), experimental: strs(cap.experimental), unimplemented: strs(cap.unimplemented)}
  const k = i.knowledge ?? {}
  const json = {
    schema: SCHEMA, generated: now.toISOString(),
    version: str(i.version), commit: str(i.commit), branches: strs(i.branches),
    tasks: norm(i.tasks), tests: norm(i.tests), defects: norm(i.defects), blockers: strs(i.blockers),
    usage: norm(i.usage), forecast_accuracy: norm(i.forecast_accuracy),
    workers: norm(i.workers), remote_jobs: norm(i.remote_jobs), local_vs_remote_s: norm(i.local_vs_remote_s),
    knowledge: {contributions: norm(k.contributions), retrievals: norm(k.retrievals)},
    utilization: utilization(i.utilization), cross_repo: strs(i.cross_repo), next: strs(i.next), capabilities,
    notes: ['usage/allowance, commit counts and lines changed are not productivity measures', 'unavailable = not measured; never zero'],
  }
  const md = [
    '# MrManager operational report', '',
    `Generated: ${json.generated} (${localDate(now)} Detroit)`, `Repository version: ${json.version ?? 'unavailable'}`, `Commit: ${json.commit ?? 'unavailable'}`,
    `Active branches: ${json.branches.length ? json.branches.join(', ') : 'none reported'}`, '',
    '## Verified results', `- Tasks: ${show(json.tasks)}`, `- Tests: ${show(json.tests)}`, `- Defects: ${show(json.defects)}`, '',
    '## Blockers', ...list(json.blockers), '',
    '## Resources (not a productivity measure)', `- Allowance consumption: ${show(json.usage)}`, `- Forecast accuracy: ${show(json.forecast_accuracy)}`,
    `- Workers: ${show(json.workers)}`, `- Remote jobs completed: ${show(json.remote_jobs)}`, `- Local vs remote seconds: ${show(json.local_vs_remote_s)}`, '',
    '## Utilization (advisory; targets are proposals, not measurements)', ...utilLines(json.utilization), '',
    '## Knowledge', `- Contributions: ${show(json.knowledge.contributions)}`, `- Retrievals: ${show(json.knowledge.retrievals)}`, '',
    '## Cross-repository improvements', ...list(json.cross_repo), '',
    '## Next prioritized work', ...list(json.next), '',
    '## Capabilities',
    '### Operational', ...list(capabilities.operational), '### Advisory', ...list(capabilities.advisory),
    '### Experimental', ...list(capabilities.experimental), '### Unimplemented', ...list(capabilities.unimplemented), '',
    '_Productivity is not inferred from commit counts, lines changed or allowance consumption. "unavailable" means not measured, never zero._', '',
  ].join('\n')
  const s = sanitize(md)
  if (!s.ok) throw Object.assign(new Error('report refused by sanitizer: ' + s.problems.join('; ')), {code: 'E_SANITIZE', problems: s.problems})
  return {json, markdown: md}
}
