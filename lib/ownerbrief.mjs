// Deterministic owner briefings (morning 07:30 and evening 21:00 local by default). Pure data gathering from the database plus
// values the daemon passes in; NO model calls, NO network. Everything unknown renders "unavailable", never zero. Estimates are labelled.
// Files are written as briefing-<morning|evening>-<UTC>.md into config reports.dir (see daemon wiring).
import {localDate, localParts, zonedToDate} from './briefing.mjs'
import {openDecisions} from './decisions.mjs'

export const KINDS = ['morning', 'evening']
export const DEFAULT_TIMES = {morning: '07:30', evening: '21:00'}
export const GRACE_S = 6 * 3600   // a briefing later than this after its time is skipped, not published stale
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
const flat = (x, n = 200) => String(x ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/^[\s#>|*-]+/, '').replace(/[`|]/g, "'").slice(0, n)
const tzOk = tz => { try { new Intl.DateTimeFormat('en-US', {timeZone: tz}); return true } catch { return false } }
const sysTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

// enabled defaults to true only when reports.dir is an absolute path; briefings.enabled=false always disables.
export function briefingConfig(cfg, {isAbs = p => typeof p === 'string' && p.length > 0} = {}) {
  const b = cfg?.briefings ?? {}, dir = cfg?.reports?.dir
  const hasDir = isAbs(dir)
  const t = k => HHMM.test(b[k]) ? b[k] : DEFAULT_TIMES[k]
  return {enabled: hasDir && b.enabled !== false, morning: t('morning'), evening: t('evening'), tz: typeof b.tz === 'string' && tzOk(b.tz) ? b.tz : sysTz()}
}

// state = {morning:'YYYY-MM-DD', evening:'YYYY-MM-DD'} (local date last handled). Returns kinds to generate now; mutates nothing.
export function dueKinds(nowS, conf, state = {}) {
  if (!conf.enabled) return []
  const out = [], day = localDate(nowS * 1000, conf.tz)
  for (const k of KINDS) {
    if (state[k] === day) continue
    const [h, m] = conf[k].split(':').map(Number)
    const at = Math.floor(zonedToDate(`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`, conf.tz).getTime() / 1000)
    if (nowS < at) continue
    out.push({kind: k, day, skipped: nowS - at > GRACE_S})
  }
  return out
}

const has = (db, t) => { try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(t) } catch { return false } }
const pct = v => Number.isFinite(v) ? `${Math.round(v * 10) / 10}%` : 'unavailable'
const ago = s => !Number.isFinite(s) ? 'unavailable' : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 360) / 10} h`

function sections(db, nowS, {usage, pacing, sessionTtl = 300}) {
  const sec = {}
  sec.decisions = openDecisions(db, nowS).map(d => ({id: d.id, project: d.project, title: d.title, urgency: d.urgency, age_s: nowS - d.created, blocks: d.blocks, options: d.options.length}))
  sec.usage = Object.entries(usage?.pools ?? {}).map(([pool, p]) => ({pool, status: p.status ?? null,
    windows: Object.entries(p.windows ?? {}).map(([win, w]) => ({win, used: Number.isFinite(w.used) ? w.used : null, state: w.state ?? 'unknown', reset: w.reset ?? null,
      burn: p.forecast?.[win] ? {estimate: true, forecast: p.forecast[win].forecast ?? null, reason: p.forecast[win].reason ?? null} : null})),
    pacing: pacing?.[pool] ?? null}))
  sec.attendance = null
  if (has(db, 'leg_records')) {
    const since = nowS - 12 * 3600, by = {}
    for (const r of db.prepare("SELECT actor,kind,count(*) n FROM leg_records WHERE t>? AND kind IN ('ack','ballot','missed') AND actor IS NOT NULL GROUP BY actor,kind").all(since))
      (by[r.actor] ??= {ack: 0, ballot: 0, missed: 0})[r.kind] = r.n
    const c = k => db.prepare('SELECT count(*) n FROM leg_records WHERE t>? AND kind=?').get(since, k).n
    sec.attendance = {window_h: 12, sessions_opened: c('session_open'), sessions_not_held: c('not_held'), members: Object.entries(by).sort(([a], [b]) => a < b ? -1 : 1).map(([id, v]) => ({id, ...v}))}
  }
  sec.stale_clients = null
  if (has(db, 'sessions')) {
    const stale = nowS - 4 * sessionTtl
    sec.stale_clients = db.prepare("SELECT project,client,seen FROM sessions WHERE client IS NOT NULL AND client<>'keeper' AND kind IS NOT 'keeper' AND ended IS NULL AND seen<? ORDER BY seen LIMIT 20").all(stale)
      .map(r => ({project: r.project, client: r.client, silent_s: nowS - r.seen}))
  }
  sec.workers = has(db, 'compute_workers') ? db.prepare('SELECT name,state,seen FROM compute_workers ORDER BY name').all().map(r => ({name: r.name, state: r.state, seen_s_ago: r.seen ? nowS - r.seen : null})) : null
  // Coverage = hours (of the last 12) in which a project recorded at least one self-reported event. Reports are not otherwise stored in the DB.
  sec.coverage = null
  if (has(db, 'events') && has(db, 'projects')) {
    const since = nowS - 12 * 3600, hours = {}
    for (const r of db.prepare("SELECT project,t FROM events WHERE t>? AND code IS NULL").all(since)) (hours[r.project] ??= new Set()).add(Math.floor(r.t / 3600))
    sec.coverage = db.prepare("SELECT id FROM projects WHERE status='APPROVED' ORDER BY id").all().map(p => ({project: p.id, hours_with_reports: hours[p.id]?.size ?? 0, of: 12}))
  }
  sec.leases = has(db, 'leases') ? db.prepare("SELECT id,project,priority,purpose,state,heavy,expires FROM leases WHERE state IN ('active','yield_requested','queued') ORDER BY id LIMIT 50").all()
    .map(r => ({id: r.id, project: r.project, state: r.state, priority: r.priority, heavy: !!r.heavy, purpose: r.purpose ? flat(r.purpose, 80) : null, expires_in_s: r.expires ? r.expires - nowS : null})) : null
  return sec
}

const L = a => a.length ? a : ['- none']
export function build(db, nowS, kind, {usage, pacing, sessionTtl} = {}) {
  const s = sections(db, nowS, {usage, pacing, sessionTtl})
  const md = [`# MrManager ${kind} briefing`, '', `Generated: ${new Date(nowS * 1000).toISOString()} (deterministic; no model calls; unavailable = not measured, never zero)`, '',
    `## Open owner decisions (${s.decisions.length})`,
    ...L(s.decisions.map(d => `- [${d.urgency}] #${d.id} ${flat(d.project, 40)}: ${flat(d.title, 120)} (waiting ${ago(d.age_s)}${d.options ? `, ${d.options} options` : ''}${d.blocks.length ? `; blocks: ${d.blocks.map(b => flat(b, 60)).join(', ')}` : ''})`)), '',
    '## Pacing and usage',
    ...L(s.usage.flatMap(p => [`- Pool ${flat(p.pool, 20)} (telemetry ${flat(p.status ?? 'unknown', 20)})`,
      ...p.windows.map(w => `  - ${flat(w.win, 20)}: ${w.used === null ? 'unavailable' : pct(w.used)} used (${flat(w.state, 16)}); burn-rate forecast (ESTIMATE, not provider-reported): ${w.burn ? (w.burn.forecast ? flat(JSON.stringify(w.burn.forecast), 160) : 'unavailable (' + flat(w.burn.reason ?? 'no data', 60) + ')') : 'unavailable'}`),
      p.pacing ? `  - Pacing (advisory, estimated): ${flat(p.pacing.class ?? 'unknown', 20)}; action ${flat(p.pacing.action ?? 'hold', 24)}; concurrency delta ${p.pacing.concurrency_delta ?? 'unavailable'}` : '  - Pacing: unavailable'])), '',
    '## Legislature attendance (last 12 h)',
    ...(s.attendance ? [`- Sessions opened ${s.attendance.sessions_opened}, not held ${s.attendance.sessions_not_held}`, ...s.attendance.members.map(m => `- ${flat(m.id, 40)}: acks ${m.ack}, ballots ${m.ballot}, missed ${m.missed}`)] : ['- unavailable']), '',
    '## Stale clients (sessions registered but silent)', ...(s.stale_clients ? L(s.stale_clients.map(c => `- ${flat(c.project, 40)} via ${flat(c.client, 40)}: silent ${ago(c.silent_s)}`)) : ['- unavailable']), '',
    '## Workers', ...(s.workers ? L(s.workers.map(w => `- ${flat(w.name, 40)}: ${flat(w.state, 24)}${w.seen_s_ago === null ? '' : ', seen ' + ago(w.seen_s_ago) + ' ago'}`)) : ['- unavailable (compute pool not configured)']), '',
    '## Self-reported event coverage (hours of last 12 with at least one report event)', ...(s.coverage ? L(s.coverage.map(c => `- ${flat(c.project, 40)}: ${c.hours_with_reports}/${c.of}`)) : ['- unavailable']), '',
    '## Active leases', ...(s.leases ? L(s.leases.map(l => `- #${l.id} ${flat(l.project, 40)} ${flat(l.state, 20)} priority ${l.priority}${l.heavy ? ' heavy' : ''}${l.purpose ? ': ' + l.purpose : ''}${l.expires_in_s === null ? '' : ` (expires in ${ago(l.expires_in_s)})`}`)) : ['- unavailable']), '',
    '_Advisory only. Usage percentages are provider-reported; forecasts are estimates from recorded samples._', ''].join('\n')
  return {kind, generated: nowS, markdown: md, data: s}
}

// UTC compact stamp, e.g. 20261225T123000Z
export const stamp = nowS => new Date(nowS * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
export const fileName = (kind, nowS) => `briefing-${kind}-${stamp(nowS)}.md`
export {localParts}
