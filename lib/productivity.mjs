// Productivity samples from the daemon's own records, shaped for staffing.productivity()/admit().
// Pool-level only: usage points are account-wide provider percentages, never attributable to one project.
import {ROLES} from './staffing.mjs'

export const WEIGHTS = {verified: 1, work: 0.5, rework: -1}
export const DEFAULT_ROLE = 'development'
export const DEFAULT_MODEL = 'unknown'
const WIN = 'five_hour'
const HOUR = 3600

// event id convention: `<role>.<model>.<rest>`; anything else (or a role not in ROLES) falls back to defaults
export function parseConfig(id) {
  const m = /^([a-z_]{1,32})\.([A-Za-z0-9_-]{1,64})\./.exec(typeof id === 'string' ? id : '')
  return m && ROLES.includes(m[1]) ? {role: m[1], model: m[2]} : {role: DEFAULT_ROLE, model: DEFAULT_MODEL}
}

// increase of five_hour used% per hour; consecutive samples only count when they share the same resets value
function usageByHour(db, pool, from, to) {
  const rows = db.prepare('SELECT used,captured,resets FROM telemetry WHERE pool=? AND win=? AND captured>=? AND captured<? ORDER BY captured')
    .all(pool, WIN, from - HOUR, to)
  const out = new Map()
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i]
    if (a.resets !== b.resets || b.captured < from) continue
    const h = Math.floor(b.captured / HOUR)
    out.set(h, (out.get(h) ?? 0) + Math.max(0, b.used - a.used))
  }
  return out
}

function workersByHour(db, pool, from, to, hours) {
  const rows = db.prepare(`SELECT project,id,started,seen,ended FROM sessions
    WHERE (pool=? OR project IN (SELECT project FROM memberships WHERE pool=?)) AND coalesce(kind,'')<>'keeper' AND started<? AND coalesce(ended,seen,started)>=?`)
    .all(pool, pool, to, from)
  const out = new Map()
  for (const h of hours) {
    const s = h * HOUR, e = s + HOUR
    const n = rows.filter(r => (r.seen != null && r.seen >= s && r.seen < e) || (r.started < e && r.ended == null && (r.seen ?? r.started) >= s)).length
    out.set(h, n)
  }
  return out
}

export function buildSamples(db, {pool, now, hours = 24} = {}) {
  if (!pool || !Number.isFinite(now)) throw new Error('buildSamples needs pool and now')
  const last = Math.floor(now / HOUR), first = last - Math.max(1, hours) + 1
  const from = first * HOUR, to = now + 1
  const ev = db.prepare(`SELECT id,t,kind,tasks FROM events WHERE pool=? AND t>=? AND t<? AND kind IN ('verified','work','rework') ORDER BY t,project,id`).all(pool, from, to)
  const byHour = new Map()
  for (const e of ev) {
    if (e.tasks == null) continue // unmeasured, not zero
    const h = Math.floor(e.t / HOUR), c = parseConfig(e.id), k = c.role + '|' + c.model
    const g = byHour.get(h) ?? new Map()
    const cur = g.get(k) ?? {...c, tasks: 0, share: 0}
    const w = (e.tasks ?? 0) * WEIGHTS[e.kind]
    cur.tasks += w; cur.share += Math.abs(w)
    g.set(k, cur); byHour.set(h, g)
  }
  const hs = [...byHour.keys()].sort((a, b) => a - b)
  const usage = usageByHour(db, pool, from, to), workers = workersByHour(db, pool, from, to, hs)
  const samples = []
  for (const h of hs) {
    const pts = usage.get(h), w = workers.get(h), minutes = (Math.min(now, (h + 1) * HOUR) - h * HOUR) / 60
    if (pts == null || !(w > 0) || !(minutes > 0)) continue
    const cfgs = [...byHour.get(h).values()].sort((a, b) => a.role + a.model < b.role + b.model ? -1 : 1)
    const total = cfgs.reduce((s, c) => s + c.share, 0)
    for (const c of cfgs) samples.push({
      hour: h, pool, config: {model: c.model, role: c.role}, workers: w, minutes,
      verified_tasks: Math.max(0, c.tasks), usage_points: pts * (total > 0 ? c.share / total : 1 / cfgs.length), // pool points split by task share
      attribution: 'pool', source: {tasks: 'self-reported', usage: 'provider-measured'},
    })
  }
  return samples
}

export function summarize(samples = []) {
  const by = new Map()
  for (const s of samples) {
    const h = by.get(s.hour) ?? {hour: s.hour, tasks: 0, points: 0, workers: 0}
    h.tasks += s.verified_tasks; h.points += s.usage_points; h.workers = Math.max(h.workers, s.workers)
    by.set(s.hour, h)
  }
  const tpp = (t, p) => p > 0 ? t / p : null
  const hours = [...by.values()].sort((a, b) => a.hour - b.hour).map(h => ({...h, tasks_per_point: tpp(h.tasks, h.points)}))
  const tasks = hours.reduce((s, h) => s + h.tasks, 0), points = hours.reduce((s, h) => s + h.points, 0)
  return {hours, total: {tasks, points, tasks_per_point: tpp(tasks, points)}, attribution: 'pool', source: {tasks: 'self-reported', usage: 'provider-measured'}}
}
