// Read-only live fleet dashboard for the owner's own console: `mr fleet-monitor`.
// Only source of network load is one `fleet.mjs status <worker>` probe per scheduled worker per refresh (never a benchmark). No IPs, hostnames,
// usernames, tokens or paths are ever rendered (redact() runs over the whole frame).
import {execFile} from 'node:child_process'
import {join} from 'node:path'
import {parseStatus, normalizeConfig, availabilityC, withExceptions} from './mrlan.mjs'

export const MIN_INTERVAL_S = 30, DEFAULT_INTERVAL_S = 60, PROBE_TIMEOUT_MS = 90000
const KNOWN = ['bessie', 'precision']
const nameRe = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/

export const clampInterval = v => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(MIN_INTERVAL_S, Math.floor(n)) : DEFAULT_INTERVAL_S
}

// ---- parsing ----
// fleet.mjs status prints `name {\n  Key: value,\n ...}` per worker (util.inspect). Tolerant: unparseable blocks are skipped.
export function parseFleetStatus(text) {
  const out = {}, t = String(text ?? '')
  const re = /^([A-Za-z][A-Za-z0-9_-]*)\s*\{([\s\S]*?)^\}/gm
  for (const m of t.matchAll(re)) {
    if (!nameRe.test(m[1])) continue
    try { out[m[1].toLowerCase()] = parseStatus(`{${m[2]}}`) } catch { /* skip unparseable worker */ }
  }
  return out
}

// Single source of truth: mrlan's permanent schedule plus any dated owner exceptions ({worker,start,end,kind} in epoch seconds).
const SCHEDULE = normalizeConfig({}).schedule
const fmtWin = sch => sch?.windows?.length ? sch.windows.map(w => `${w.start}-${w.end}`).join(', ') + ' Detroit' : null
export function scheduleState(name, nowMs, exceptions = []) {
  const av = availabilityC(withExceptions({schedule: SCHEDULE}, exceptions), name, Math.floor(nowMs / 1000))
  return {scheduled: av.available, window: fmtWin(SCHEDULE[name]), reason: av.reason}
}

// ---- redaction ----
export function redact(s) {
  return String(s)
    .replace(/\b[A-Za-z0-9._-]+@(?=[A-Za-z0-9.:-]*[.:])/g, '[user]@')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
    .replace(/\b[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){3,7}\b/gi, '[ip]')
    .replace(/\\\\[^\s\\]+\\[^\s]*/g, '[path]')
    .replace(/[A-Za-z]:[\\/](?:[^\\/'"<>|\r\n]+[\\/])*[^\\/\s'"<>|]*/g, '[path]')
    .replace(/(?:^|(?<=[\s'"(=]))\/(?:Users|home|var|etc|tmp)\/[^\s'"]*/g, '[path]')
    .replace(/\b(?:DESKTOP|LAPTOP|WIN)-[A-Z0-9]{4,}\b/gi, '[host]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]')
    .replace(/\b(?:Bearer\s+)?[A-Za-z0-9_\-+/=]{32,}\b/g, '[token]')
    .replace(/\b(?:user(?:name)?|host(?:name)?|token|password|secret)\s*[:=]\s*\S+/gi, m => m.split(/[:=]/)[0] + ': [redacted]')
}

// ---- rendering ----
const ESC = '\x1b['
const style = (on, code, s) => on ? `${ESC}${code}m${s}${ESC}0m` : s
const fmtAge = s => s == null ? 'never' : s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${(s / 3600).toFixed(1)}h ago`
const pct = v => typeof v === 'number' && Number.isFinite(v) ? v : null
const bar = (frac, w = 20) => {
  const f = Math.max(0, Math.min(1, frac)), n = Math.round(f * w)
  return '[' + '#'.repeat(n) + '-'.repeat(w - n) + ']'
}
const gib = mib => (mib / 1024).toFixed(1)

export function workerRow(name, w, nowMs, exceptions = []) {
  const sch = scheduleState(name, nowMs, exceptions)
  const snap = w?.snap ?? null
  const state = snap ? 'online' : !sch.scheduled ? 'offline_expected' : 'offline'
  const r = {name, state, window: sch.window}
  if (snap) {
    r.ram = snap.mem_total && snap.mem_available != null ? {free: snap.mem_available, total: snap.mem_total} : null
    r.cpu = snap.cpu_load == null ? null : snap.cpu_load
    r.cores = snap.cpu_visible
    // Known probe defect: DiskFreeGiB 0 together with null CPU load means the probe did not measure, not a full disk.
    r.disk = snap.disk_free == null || (snap.disk_free === 0 && snap.cpu_load == null) ? null : snap.disk_free
  }
  r.age = w?.lastSeen != null ? Math.max(0, Math.round((nowMs - w.lastSeen) / 1000)) : null
  return r
}

function usageLines(util) {
  const out = []
  const pools = util?.pools && typeof util.pools === 'object' ? util.pools : null
  if (!pools) return out
  for (const [pool, p] of Object.entries(pools)) {
    if (!nameRe.test(pool) || !p || typeof p !== 'object') continue
    const wins = Array.isArray(p.provider_state?.evidence?.windows) ? p.provider_state.evidence.windows : []
    const used = k => pct(wins.find(x => x?.window === k)?.used)
    const f = used('five_hour'), d = used('seven_day')
    const pace = pct(p.current_pph) != null && pct(p.target_pph) != null ? `${p.current_pph.toFixed(1)}/${p.target_pph.toFixed(1)} pts/h` : 'unknown'
    out.push(`${pool}: 5h ${f == null ? 'unknown' : f.toFixed(1) + '%'}  7d ${d == null ? 'unknown' : d.toFixed(1) + '%'}  pace ${pace}  ${String(p.correction ?? '')}`.trimEnd())
  }
  return out
}

const tally = x => {
  if (x == null || typeof x !== 'object') return null
  const arr = Array.isArray(x) ? x : Array.isArray(x.leases) ? x.leases : Array.isArray(x.own) ? x.own : null
  const total = x.totals?.active ?? x.fleet?.active ?? x.active ?? x.total ?? null
  return {own: arr ? arr.length : null, fleet: typeof total === 'number' ? total : null}
}

// frame: {now, workers:{name:{snap,lastSeen}}, probe:{ok,error,ms}, ops:{utilization,browser_hold,auth_watch,lease_list,compute_usage,status}, errors:[...]}
export function rendered(frame, {color = true, width = 78} = {}) {
  const c = (code, s) => style(color, code, s), nowMs = frame.now ?? Date.now()
  const L = []
  const rule = '-'.repeat(Math.min(width, 78))
  L.push(c('1', 'MrManager Fleet Monitor') + c('2', '  (read-only; Ctrl+C to quit)'))
  L.push(`Refreshed ${new Date(nowMs).toLocaleTimeString('en-US', {timeZone: 'America/Detroit', hour12: false})} Detroit` +
    (frame.probe?.ms != null ? `  probe ${(frame.probe.ms / 1000).toFixed(1)}s` : '') + (frame.next ? `  next in ${frame.next}s` : ''))
  L.push(rule)
  const names = [...new Set([...KNOWN, ...Object.keys(frame.workers ?? {}).filter(n => nameRe.test(n))])].sort()
  for (const n of names) {
    const r = workerRow(n, frame.workers?.[n], nowMs, frame.exceptions)
    const badge = r.state === 'online' ? c('32', 'ONLINE') : r.state === 'offline_expected' ? c('33', 'OFFLINE (expected, scheduled ' + (r.window ?? 'schedule') + ')') : c('31', 'OFFLINE')
    L.push(`${c('1', n.padEnd(10))} ${badge}   last seen ${fmtAge(r.age)}`)
    if (r.state === 'online') {
      const ram = r.ram ? `${bar(1 - r.ram.free / r.ram.total)} ${gib(r.ram.free)}/${gib(r.ram.total)} GiB free` : 'unknown'
      L.push(`  RAM  ${ram}`)
      L.push(`  CPU  ${r.cpu == null ? 'unknown' : r.cpu.toFixed(0) + '%'}${r.cores ? `  (${r.cores} logical)` : ''}   Disk  ${r.disk == null ? 'unknown' : gib(r.disk) + ' GiB free'}`)
    }
  }
  L.push(rule)
  const o = frame.ops ?? {}
  const lease = tally(o.lease_list), cu = o.compute_usage
  L.push(`Leases/jobs: ${lease ? `own ${lease.own ?? '?'}, fleet ${lease.fleet ?? '?'}` : 'unknown'}` +
    (o.compute_status?.enabled === false ? '   MrLAN adapter: disabled' : o.compute_status ? `   MrLAN: ${String(o.compute_status.dispatch ?? 'unknown')}` : '') +
    (cu && typeof cu === 'object' ? `   compute usage: ${JSON.stringify(cu).length > 120 ? 'available' : JSON.stringify(cu)}` : ''))
  const h = o.browser_hold
  L.push(`Browser hold: ${h == null ? 'unknown' : h.on ? c('33', 'ON') + (h.reason ? ' - ' + String(h.reason).slice(0, 80) : '') : 'off'}`)
  const a = o.auth_watch
  L.push(`Auth watch:   ${a == null ? 'unknown' : (a.state === 'closed' ? c('32', 'closed') : c('31', String(a.state))) + (a.reason ? ' - ' + String(a.reason).slice(0, 80) : '')}`)
  const ul = usageLines(o.utilization)
  L.push('Usage:' + (ul.length ? '' : ' unknown'))
  for (const u of ul) L.push('  ' + u)
  const errs = [...(frame.errors ?? [])]
  if (frame.probe?.error) errs.unshift('fleet probe: ' + frame.probe.error)
  if (errs.length) { L.push(rule); for (const e of errs.slice(0, 8)) L.push(c('31', 'ERROR ' + String(e).replace(/\s+/g, ' ').slice(0, 160))) }
  return redact(L.join('\n'))
}

// ---- collection (the only part that touches processes/network) ----
// One `fleet.mjs status <name>` per scheduled worker, concurrently: wall time is the slowest worker, not the sum, and
// a worker in its scheduled downtime is never contacted (so it is never woken). One worker failing does not hide the others.
export function runProbe(fleet, {names = KNOWN, timeout = PROBE_TIMEOUT_MS, exec = execFile} = {}) {
  const t0 = Date.now()
  const one = n => new Promise(res => exec(process.execPath, [fleet, 'status', n], {timeout, windowsHide: true, maxBuffer: 1 << 20}, (e, out) =>
    res(e ? {n, error: e.killed ? `${n}: timed out after ${timeout / 1000}s` : `${n}: ` + String(e.message).split('\n')[0]} : {n, workers: parseFleetStatus(out)})))
  return Promise.all(names.map(one)).then(rs => {
    const workers = Object.assign({}, ...rs.map(r => r.workers ?? {})), errs = rs.filter(r => r.error).map(r => r.error)
    const ms = Date.now() - t0
    if (names.length && errs.length === names.length) return {ok: false, ms, error: errs.join('; ')}
    return {ok: true, ms, workers, ...(errs.length ? {error: errs.join('; ')} : {})}
  })
}

export const fleetPath = (env = process.env) => env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'MrLAN', 'fleet.mjs') : null

export async function collect({paths, callOp, fleet, prev, probe = runProbe, now = Date.now}) {
  const errors = [], ops = {}
  const exceptions = await Promise.resolve().then(() => callOp('worker_exception', {action: 'list'})).then(r => (Array.isArray(r?.exceptions) ? r.exceptions : []).flatMap(e => {
    const start = Date.parse(e?.start) / 1000, end = Date.parse(e?.end) / 1000
    return Number.isFinite(start) && Number.isFinite(end) && typeof e.worker === 'string' && ['available', 'unavailable'].includes(e.kind) ? [{worker: e.worker, start, end, kind: e.kind}] : []
  }), () => [])   // unreadable exceptions: permanent schedule only (never wakes a worker)
  const [pr, ...res] = await Promise.all([
    fleet ? probe(fleet, {names: KNOWN.filter(n => scheduleState(n, now(), exceptions).scheduled)}) : Promise.resolve({ok: false, error: 'fleet.mjs not found'}),
    ...['status', 'utilization', 'browser_hold', 'auth_watch', 'lease_list', 'compute_usage', 'compute_status'].map(op =>
      callOp(op).then(v => [op, v], e => [op, undefined, e])),
  ])
  for (const [op, v, e] of res) { if (e) { if (op !== 'lease_list' && op !== 'compute_usage') errors.push(`${op}: ${e.code ?? ''} ${e.message ?? e}`.trim()) } else ops[op] = v }
  const t = now(), workers = {}
  for (const [n, w] of Object.entries(prev?.workers ?? {})) workers[n] = {snap: null, lastSeen: w.lastSeen}
  if (pr.ok) for (const [n, snap] of Object.entries(pr.workers)) workers[n] = {snap, lastSeen: t}
  return {now: t, workers, exceptions, probe: {ok: pr.ok, error: pr.error, ms: pr.ms}, ops, errors}
}

export async function monitor({paths, callOp, flags = {}, out = s => process.stdout.write(s), signal, sleep = ms => new Promise(r => setTimeout(r, ms)), probe}) {
  const interval = clampInterval(flags.interval ?? DEFAULT_INTERVAL_S)
  const color = !flags.plain && process.stdout.isTTY !== false && !process.env.NO_COLOR
  const fleet = fleetPath()
  let prev = null
  for (;;) {
    const frame = await collect({paths, callOp, fleet, prev, probe})
    prev = frame
    frame.next = flags.once ? 0 : interval
    const text = rendered(frame, {color, width: process.stdout.columns || 78})
    out((color && !flags.once ? `${ESC}H${ESC}2J` : flags.plain && !flags.once ? '\n' : '') + text + '\n')
    if (flags.once || signal?.aborted) return frame
    for (let i = 0; i < interval && !signal?.aborted; i++) await sleep(1000)
    if (signal?.aborted) return frame
  }
}
