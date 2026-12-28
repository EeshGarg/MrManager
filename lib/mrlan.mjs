// Optional MrLAN compute-fleet adapter. Compute capacity is its own pool ('compute'); it never touches the claude/codex token pools or council points.
// Disabled by default. Policy and bookkeeping only: nothing here dispatches work, runs commands, changes ACLs or deletes remote files.
// The adapter never accepts commands or scripts. Callers name an opaque job_key and a job_kind from an owner allow-list.
import {execFile} from 'node:child_process'
import {statfsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {win32, posix} from 'node:path'
import {coded} from './schema.mjs'
import {zonedToDate, localParts} from './briefing.mjs'
import {scrub} from './channel.mjs'

export const POOL = 'compute'
export const CLASSES = ['L0', 'L1', 'L2', 'L3', 'L4']
// Default disk budget (MB) charged to a lease that does not state disk_mb, per job kind. Budgets, not measurements: kinds that install or build need room.
export const JOB_DISK_MB = {smoke: 256, demo: 256, check: 512, validate: 512, test: 1024, build: 2048, install: 2048}
export const LOCAL_WORKER = 'local'   // reserved ledger alias for jobs run on the coordinator itself (mr local-run); never a configurable remote worker
export const FLEET_JOBS = ['smoke', 'demo', 'install', 'test', 'build', 'validate', 'check']   // fleet.mjs job list (read-only copy)
export const RESERVE_FRACTION = 0.10                                                              // never more than 90% of a machine's RAM in use
export const RESERVE_MB = 2048                                                                  // fleet.mjs admission: free >= 2048 + job budget
export const JOB_BUDGET_MB = {smoke: 512, demo: 512, install: 3072, test: 3072, build: 3072, validate: 3072, check: 3072}
// Storage routing by workload class. NVMe for random access, HDD for sequential/inactive data. The profile drive (C:) is never a route.
export const ROUTES = {
  compile: {media: 'nvme', dir: 'builds'}, extract: {media: 'nvme', dir: 'snapshots'}, dependency_install: {media: 'nvme', dir: 'dependencies'},
  temporary: {media: 'nvme', dir: 'temporary'}, live_index: {media: 'nvme', dir: 'indexing'},
  archive: {media: 'hdd', dir: 'archives'}, compressed_history: {media: 'hdd', dir: 'compressed-history'},
  completed_job: {media: 'hdd', dir: 'completed-jobs'}, historical_index: {media: 'hdd', dir: 'historical-indexes'}}
export const IO_CLASSES = Object.keys(ROUTES)
export const defaultIoClass = kind => kind === 'install' ? 'dependency_install' : kind === 'build' ? 'compile' : 'temporary'
const DEFAULTS = {stale_s: 120, ttl_s: 30, backoff_base_s: 30, backoff_max_s: 600, disk_reserve_mb: 5120, max_jobs: 1,
  project_mb: 4096, global_mb: 16384, snapshot_ttl_s: 86400, job_retention_s: 86400}

// Owner's permanent availability schedule (America/Detroit, DST aware). Workers without an entry are always available.
export const DEFAULT_TZ = 'America/Detroit'
export const STOP_MARGIN_S = 300              // no new dispatch within 5 min of a window closing
export const DEFAULT_EST_MIN = 10             // expected job duration when the ledger has no history for the kind
export const DEFAULT_SCHEDULE = {bessie: {always: true}, precision: {windows: [{start: '08:00', end: '22:00'}], tz: DEFAULT_TZ}}
const hhmm = s => { const m = /^(\d{1,2}):([0-5]\d)$/.exec(String(s ?? '')); if (!m) return null; const v = +m[1] * 60 + +m[2]; return v <= 1440 ? v : null }
const goodTz = tz => { try { new Intl.DateTimeFormat('en-US', {timeZone: tz}); return true } catch { return false } }
function normSchedule(e) {
  if (e?.always === true) return {always: true}
  const tz = typeof e?.tz === 'string' && goodTz(e.tz) ? e.tz : DEFAULT_TZ
  const windows = (Array.isArray(e?.windows) ? e.windows : []).map(w => ({s: hhmm(w?.start), e: hhmm(w?.end)})).filter(w => w.s !== null && w.e !== null && w.s !== w.e && w.s < 1440)
    .map(w => ({start: `${String(Math.floor(w.s / 60)).padStart(2, '0')}:${String(w.s % 60).padStart(2, '0')}`, end: `${String(Math.floor(w.e / 60)).padStart(2, '0')}:${String(w.e % 60).padStart(2, '0')}`}))
  return windows.length ? {windows, tz} : null   // invalid entries are ignored (default applies)
}
const cn = c => CLASSES.indexOf(c)
const num = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null
const jobKeyRe = /^[a-zA-Z0-9_.:-]{1,96}$/, nameRe = /^[a-z][a-z0-9-]{0,31}$/, pidRe = /^[a-z][a-z0-9-]{0,39}$/, labelRe = /^[a-zA-Z0-9_-]{1,64}$/, kindRe = /^[a-z][a-z0-9-]{0,31}$/

// ---- config (runtime only; paths, sizes and host names never live in the repo) ----
function normVolumes(list) {
  const out = []
  for (const v of Array.isArray(list) ? list : []) {
    if (!/^[A-Za-z0-9]{1,8}$/.test(v?.id || '') || typeof v.root !== 'string' || !v.root || !['nvme', 'hdd'].includes(v.media)) continue
    if (/^c$/i.test(v.id)) continue   // C: is never an active job volume
    out.push({id: v.id, root: v.root, media: v.media, local: v.local === true, min_free_gib: Math.max(v.media === 'hdd' ? 10 : 25, num(v.min_free_gib) ?? 0),   // owner floors can be raised, never lowered
      max_parallel_io: v.media === 'hdd' ? Math.max(1, num(v.max_parallel_io) ?? 1) : (num(v.max_parallel_io) ?? null),
      max_classification: CLASSES.includes(v.max_classification) ? v.max_classification : null,
      dirs: (Array.isArray(v.dirs) ? v.dirs : []).filter(d => typeof d === 'string' && /^[a-z][a-z-]{0,31}$/.test(d))})
  }
  return out.sort((a, b) => a.id < b.id ? -1 : 1)
}
export function normalizeConfig(cfg) {
  const m = cfg?.mrlan || {}
  const verified = m.verified === true
  const dispatch = ['disabled', 'manual', 'auto'].includes(m.dispatch) ? m.dispatch : 'disabled'
  const auto_refused = dispatch === 'auto' && !verified
  const workers = {}
  for (const [n, w] of Object.entries(m.workers || {})) if (nameRe.test(n) && n !== LOCAL_WORKER) workers[n] = {
    allowed_classification: CLASSES.includes(w?.allowed_classification) ? w.allowed_classification : 'L1', trusted_ip: w?.trusted_ip === true,
    cpu_logical: num(w?.cpu_logical), max_sustained_cpus: num(w?.max_sustained_cpus), max_jobs: num(w?.max_jobs) ?? DEFAULTS.max_jobs,
    reserve_mem_mb: Math.max(RESERVE_MB, num(w?.reserve_mem_mb) ?? 0),   // the 2 GiB reserve can be raised, never lowered
    volumes: normVolumes(w?.volumes)}
  const projects = {}
  for (const [p, v] of Object.entries(m.projects || {})) if (pidRe.test(p)) projects[p] = {remote: v?.remote === true, elevated_auto: v?.elevated_auto === true, auto_dispatch: v?.auto_dispatch === true,
    max_classification: CLASSES.includes(v?.max_classification) ? v.max_classification : 'L1',
    trusted_job_kinds: (Array.isArray(v?.trusted_job_kinds) ? v.trusted_job_kinds : []).filter(k => FLEET_JOBS.includes(k))}
  return {enabled: m.enabled === true, fleet: typeof m.fleet === 'string' ? m.fleet : null, verified, dispatch_configured: dispatch, auto_refused,
    dispatch: auto_refused ? 'disabled' : dispatch, workers, projects,
    job_kinds: (Array.isArray(m.job_kinds) ? m.job_kinds : []).filter(k => FLEET_JOBS.includes(k)),
    stage_dir: typeof m.stage_dir === 'string' ? m.stage_dir : null, autodispatch_max: Math.min(8, Math.max(1, Math.floor(num(m.autodispatch_max) ?? 2))),
    quota: {project_mb: num(m.quota?.project_mb) ?? DEFAULTS.project_mb, global_mb: num(m.quota?.global_mb) ?? DEFAULTS.global_mb},
    snapshot_ttl_s: num(m.snapshot_ttl_s) ?? DEFAULTS.snapshot_ttl_s, job_retention_s: num(m.job_retention_s) ?? DEFAULTS.job_retention_s,
    schedule: (() => { const out = {}; for (const n of new Set([...Object.keys(DEFAULT_SCHEDULE), ...Object.keys(m.schedule || {})])) { if (!nameRe.test(n) || n === LOCAL_WORKER) continue; const s = normSchedule(m.schedule?.[n]) ?? normSchedule(DEFAULT_SCHEDULE[n]); if (s) out[n] = s } return out })(),
    stale_s: num(m.stale_s) ?? DEFAULTS.stale_s, disk_reserve_mb: num(m.disk_reserve_mb) ?? DEFAULTS.disk_reserve_mb,
    // Opt-in (default off): automatic dispatch waits until the Rapid Auto VPN readiness check says the network is ready.
    network_gate: m.network_gate === true,
    network_gate_python: typeof m.network_gate_python === 'string' && m.network_gate_python.length > 0 && m.network_gate_python.length <= 260 ? m.network_gate_python : null}
}
export const defaultConfig = () => ({mrlan: {enabled: false, fleet: null, dispatch: 'disabled', workers: {}, projects: {}, job_kinds: []}})

// ---- schema ----
export const MIGRATION_SQL = `CREATE TABLE compute_leases(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, job_key TEXT NOT NULL, worker TEXT NOT NULL,
     cpus INTEGER NOT NULL, mem_mb INTEGER NOT NULL, state TEXT NOT NULL, created INTEGER, heartbeat INTEGER, expires INTEGER, classification TEXT NOT NULL,
     job_kind TEXT, checkpoint TEXT, snapshot_id INTEGER, ended INTEGER, io_class TEXT, volume TEXT, disk_mb INTEGER NOT NULL DEFAULT 0, cleaned INTEGER NOT NULL DEFAULT 0);
   CREATE UNIQUE INDEX compute_leases_active_project ON compute_leases(project, job_key) WHERE state='active';
   CREATE INDEX compute_leases_worker ON compute_leases(worker, state);
   CREATE TABLE compute_workers(name TEXT PRIMARY KEY, state TEXT NOT NULL, json TEXT NOT NULL, seen INTEGER);
   CREATE TABLE compute_snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, classification TEXT NOT NULL, bytes INTEGER NOT NULL,
     worker TEXT NOT NULL, lease_id INTEGER, state TEXT NOT NULL, created INTEGER, expires INTEGER, volume TEXT);`

// Project-scoped active-lease uniqueness (migration "mrlan_project_scoped_job_key"): an active lease is unique per (project, job_key), so one project can neither probe nor collide with another project's job keys. Fresh databases already get this index from MIGRATION_SQL; this upgrades older ones.
export const MIGRATION_SQL_PROJECT_SCOPED = `DROP INDEX IF EXISTS compute_leases_active;
   CREATE UNIQUE INDEX IF NOT EXISTS compute_leases_active_project ON compute_leases(project, job_key) WHERE state='active';`

// V5 (additive; feature-detected, wired later): job evidence ledger. repo_label is an opaque caller label; snapshot_prefix is at most 12 chars of the snapshot id.
export const MIGRATION_SQL_V5 = `CREATE TABLE compute_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, worker TEXT NOT NULL, job_kind TEXT NOT NULL, snapshot_prefix TEXT, repo_label TEXT,
     queued INTEGER, started INTEGER, finished INTEGER, transfer_s REAL, exec_s REAL, exit_status INTEGER, tests_pass INTEGER, tests_fail INTEGER, peak_mem_mb INTEGER, local_baseline_s REAL);
   CREATE INDEX compute_jobs_kind ON compute_jobs(job_kind, finished);`

// Dated one-time availability exceptions (owner-set). Self-contained so the integrator can renumber it; lib/store.mjs wires it as the next migration.
export const MIGRATION_SQL_EXCEPTIONS = `CREATE TABLE IF NOT EXISTS worker_exceptions(id INTEGER PRIMARY KEY AUTOINCREMENT, worker TEXT NOT NULL,
     starts INTEGER NOT NULL, ends INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('available','unavailable')), reason TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS worker_exceptions_ends ON worker_exceptions(ends);`

// ---- ops (same format as lib/ops.mjs) ----
const S = (extra = {}) => ({type: 'string', maxLength: 256, ...extra})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const jobKey = S({maxLength: 96, pattern: '^[a-zA-Z0-9_.:-]{1,96}$'})
const cls = S({enum: CLASSES})
const label = S({maxLength: 64, pattern: '^[a-zA-Z0-9_-]{1,64}$'})
export const OPS_FRAGMENT = {
  compute_status: {auth: 'any', desc: 'Compute pool (separate from token pools): worker health, capacity, leases. Unknown telemetry means zero admissible capacity.', input: obj()},
  compute_storage: {auth: 'any', desc: 'Read-only per-volume storage telemetry, free-space floors, admissible space, active HDD I/O count and the workload routing table', input: obj()},
  compute_lease: {auth: 'project', mutation: true, desc: 'Reserve compute for an opaque job_key and allow-listed job_kind. Refusal carries a local-fallback hint. Never runs anything.',
    input: obj({job_key: jobKey, job_kind: S({maxLength: 32, pattern: '^[a-z][a-z0-9-]{0,31}$'}), cpus: I(1, 256), mem_mb: I(0, 1048576), classification: cls,
      ttl: I(30, 3600), snapshot_id: I(1, 1e12), checkpoint: label, io_class: S({enum: IO_CLASSES}), disk_mb: I(0, 1e7)}, ['job_key', 'job_kind', 'cpus', 'mem_mb', 'classification'])},
  compute_release: {auth: 'project', mutation: true, desc: 'Release a compute lease (idempotent)', input: obj({job_key: jobKey}, ['job_key'])},
  compute_heartbeat: {auth: 'project', mutation: true, desc: 'Renew a compute lease; a lost or expired lease returns a local-fallback hint',
    input: obj({job_key: jobKey, ttl: I(30, 3600), checkpoint: label}, ['job_key'])},
  compute_snapshot: {auth: 'project', mutation: true, desc: 'Record a planned snapshot transfer (bookkeeping only; enforces classification ceiling, volume floors and storage quotas)',
    input: obj({worker: S({maxLength: 32, pattern: '^[a-z][a-z0-9-]{0,31}$'}), classification: cls, bytes: I(1, 1e12)}, ['worker', 'classification', 'bytes'])},
  compute_cleanup: {auth: 'project', mutation: true, desc: 'Cleanup PLAN of own Mr. Manager-recorded artifacts past retention. ack:true marks them planned locally. Deletes no files; the fleet performs deletion.',
    input: obj({ack: {type: 'boolean'}})},
  fleet_plan: {auth: 'project', desc: 'Advisory fleet plan from the last daemon tick: per-worker phase (available, draining, offline_expected, unknown), alerts, and drain plans (what to checkpoint and where to redistribute). Records only; nothing is stopped or moved.', input: obj()},
  compute_job_record: {auth: 'owner', mutation: true, desc: 'Owner only (never on MCP): append one remote-job evidence row to the ledger (used by mr fleet-run). Evidence only; dispatches nothing.',
    input: obj({worker: S({maxLength: 32, pattern: '^[a-z][a-z0-9-]{0,31}$'}), job_kind: S({enum: FLEET_JOBS}), snapshot_id: S({maxLength: 64, pattern: '^[a-zA-Z0-9_-]{1,64}$'}), repo_label: label,
      queued: I(0, 1e12), started: I(0, 1e12), finished: I(0, 1e12), transfer_s: {type: 'number', minimum: 0, maximum: 1e7}, exec_s: {type: 'number', minimum: 0, maximum: 1e7},
      exit_status: I(-1e6, 1e6), tests_pass: I(0, 1e9), tests_fail: I(0, 1e9)}, ['worker', 'job_kind'])},
  compute_usage: {auth: 'project', desc: 'Compute usage (cpu-minutes) for the caller and per worker; separate from token accounting', input: obj()},
  worker_exception: {auth: 'owner', mutation: true, desc: 'Owner only: add, list or remove a dated one-time availability exception for a worker (kind available|unavailable, at most 12 h, end in the future). The permanent schedule is unchanged outside it; expired exceptions are ignored and pruned.',
    input: obj({action: S({enum: ['add', 'list', 'remove']}), worker: S({maxLength: 32, pattern: '^[a-z][a-z0-9-]{0,31}$'}), start: S({maxLength: 40}), end: S({maxLength: 40}),
      kind: S({enum: ['available', 'unavailable']}), reason: S({maxLength: 120}), id: I(1, 1e9)}, ['action'])},
}

// ---- helpers ----
const err = (code, msg) => coded(code, msg)
const row = (db, sql, ...a) => db.prepare(sql).get(...a)
const rows = (db, sql, ...a) => db.prepare(sql).all(...a)
function savepointTx(db, fn) {
  if (db.isTransaction) {
    db.exec('SAVEPOINT mrlan')
    try { const r = fn(); db.exec('RELEASE mrlan'); return r } catch (e) { db.exec('ROLLBACK TO mrlan'); db.exec('RELEASE mrlan'); throw e }
  }
  db.exec('BEGIN IMMEDIATE')
  try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
}
const leaseOut = r => r && ({...r})
const fallbackFor = r => ({mode: 'local', from_checkpoint: r.checkpoint || null})
export const localDisk = (path, statfs = statfsSync) => {   // fs.statfsSync bavail*bsize, in MiB; null when unknown
  try { const s = statfs(path); const v = Number(s.bavail) * Number(s.bsize); return Number.isFinite(v) && v >= 0 ? Math.floor(v / 1048576) : null } catch { return null }
}
const pj = (root, ...p) => (/^[A-Za-z]:|\\/.test(root) ? win32 : posix).join(root, ...p)

// ---- probing ----
// Parses fleet.mjs `status <worker>` output. The CLI prints console.log(name, object), i.e. util.inspect text, not JSON; both are accepted.
// Per-volume free space is read from an optional Volumes list [{Id, FreeGiB}]. The current fleet reports only the profile drive, so volume telemetry stays unknown (0 admissible) until the fleet reports it.
export function parseStatus(text) {
  const t = String(text)
  let o = null
  const i = t.indexOf('{')
  if (i >= 0) { try { o = JSON.parse(t.slice(i)) } catch {} }
  const volumes = {}
  if (o && Array.isArray(o.Volumes)) for (const v of o.Volumes) { const f = num(v?.FreeGiB); if (/^[A-Za-z0-9]{1,8}$/.test(v?.Id || '') && f !== null) volumes[v.Id] = Math.floor(f * 1024) }
  if (!o) {
    o = {}
    for (const m of t.matchAll(/\b([A-Za-z]+):\s*(-?\d+(?:\.\d+)?|null|undefined|'[^']*'|"[^"]*")/g)) o[m[1]] = /^[-\d]/.test(m[2]) ? Number(m[2]) : null
    for (const m of t.matchAll(/\bId:\s*['"]([A-Za-z0-9]{1,8})['"],\s*FreeGiB:\s*(\d+(?:\.\d+)?)/g)) volumes[m[1]] = Math.floor(Number(m[2]) * 1024)
  }
  if (o.LogicalProcessors === undefined && o.AvailableMiB === undefined) throw new Error('unparseable status')
  let disk = num(o.DiskFreeGiB)
  // DiskFreeGiB 0 together with a null CpuLoadPercent is a probe defect (the whole sample failed), not a full disk: unknown, never available.
  const disk_unknown = disk === 0 && num(o.CpuLoadPercent) === null
  if (disk_unknown) disk = null
  return {cpu_visible: num(o.LogicalProcessors), cpu_load: num(o.CpuLoadPercent), mem_total: num(o.TotalMiB), mem_available: num(o.AvailableMiB),
    disk_free: disk === null ? null : Math.floor(disk * 1024), disk_unknown, volumes}
}
// Real runner: only ever invokes `node <fleet> status <worker>`; no shell, fixed argument shape. Not used by tests.
export const fleetRunner = fleet => args => new Promise((res, rej) => {
  if (args.length !== 2 || args[0] !== 'status' || !nameRe.test(args[1])) return rej(err('E_INVALID', 'only status is permitted'))
  execFile(process.execPath, [fleet, ...args], {timeout: 45000, windowsHide: true, maxBuffer: 65536}, (e, out) => e ? rej(e) : res(out))
})
function writeWorker(db, name, patch, now) {
  const old = row(db, 'SELECT json, seen FROM compute_workers WHERE name=?', name)
  const j = {...(old ? JSON.parse(old.json) : {}), ...patch}
  const seen = patch.reachable ? now : (old?.seen ?? null)
  const state = !j.reachable ? (j.offline_expected ? 'offline_expected' : 'unreachable') : [j.cpu_visible, j.mem_available, j.mem_total, j.cpu_load].some(v => v == null) || j.mem_available > j.mem_total ? 'unknown_capacity' : 'ok'
  db.prepare('INSERT INTO compute_workers(name,state,json,seen) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET state=excluded.state, json=excluded.json, seen=excluded.seen').run(name, state, JSON.stringify(j), seen)
}
// Cached 30 s per worker. After a failure the next probe is delayed 30,60,120... capped at 600 s. Probes happen only when refresh() is called; there is no retry loop.
export function createProbe({db, cfg, runner, now}) {
  const c = normalizeConfig(cfg), st = new Map()
  async function one(name) {
    const t = now(), s = st.get(name) || {fails: 0, next: 0}
    // Scheduled downtime is expected, not an incident: no SSH attempt (never wake the machine), no backoff, state 'offline_expected'.
    if (!availabilityC(withExceptions(c, loadExceptions(db, t)), name, t).available) { st.set(name, {fails: 0, next: 0}); writeWorker(db, name, {reachable: false, offline_expected: true}, t); return }
    if (t < s.next) return
    // Claim the slot before awaiting so a concurrent caller cannot start a second status call for the same worker.
    st.set(name, {fails: s.fails, next: t + DEFAULTS.ttl_s})
    try {
      const snap = parseStatus(await runner(['status', name]))
      st.set(name, {fails: 0, next: t + DEFAULTS.ttl_s})
      writeWorker(db, name, {...snap, reachable: true, offline_expected: false}, t)
    } catch {
      const fails = s.fails + 1
      st.set(name, {fails, next: t + Math.min(DEFAULTS.backoff_max_s, DEFAULTS.backoff_base_s * 2 ** (fails - 1))})
      writeWorker(db, name, {reachable: false, offline_expected: false}, t)
    }
  }
  let inflight = null
  // Overlapping refresh() calls reuse the pending promise: one status call per worker at a time.
  const refresh = () => inflight ??= (async () => { try { pruneExceptions(db, now()); for (const n of Object.keys(c.workers).sort()) await one(n) } finally { inflight = null } })()
  return {refresh, backoff: name => ({...(st.get(name) || {fails: 0, next: 0})})}
}

// ---- storage volumes ----
// Per-volume admissible space = free - min_free - already-leased disk - held snapshot bytes. Unknown free (null) => 0 admissible, never available.
export function volumeViews(db, c, w, now, statfs) {
  const wc = c.workers[w.name] || {}, fresh = w.reachable && w.last_seen != null && now >= w.last_seen && now - w.last_seen <= c.stale_s
  const j = row(db, 'SELECT json FROM compute_workers WHERE name=?', w.name)
  const remote = j ? (JSON.parse(j.json).volumes || {}) : {}
  return (wc.volumes || []).map(v => {
    const free = v.local ? localDisk(v.root, statfs) : (fresh ? num(remote[v.id]) : null)
    const floor = Math.round(v.min_free_gib * 1024)
    const a = row(db, "SELECT COUNT(*) n, COALESCE(SUM(disk_mb),0) d FROM compute_leases WHERE worker=? AND volume=? AND state='active'", w.name, v.id)
    // held snapshots occupy the volume until cleanup is acknowledged (expired ones included), so they are subtracted too
    const sn = Math.ceil(row(db, "SELECT COALESCE(SUM(bytes),0) b FROM compute_snapshots WHERE worker=? AND volume=? AND state='held'", w.name, v.id).b / 1048576)
    return {id: v.id, media: v.media, free_mb: free, min_free_mb: floor, admissible_mb: free === null ? 0 : Math.max(0, free - floor - a.d - sn),
      active_io: a.n, max_parallel_io: v.max_parallel_io, max_classification: v.max_classification, dirs: [...v.dirs]}
  })
}
// Route a workload class to a volume. Preferred media first; the other media only when none of the preferred kind is configured (never C:).
export function pickVolume(views, ioClass, classification, needMb) {
  const r = ROUTES[ioClass]
  if (!r) return {reason: 'unknown_io_class'}
  const pref = views.filter(v => v.media === r.media), cands = pref.length ? pref : views
  let why = null
  const rank = ['volume_missing_dir', 'above_volume_ceiling', 'volume_unknown', 'volume_floor', 'hdd_io_limit']
  const note = x => { if (!why || rank.indexOf(x) > rank.indexOf(why)) why = x }
  const fit = []
  for (const v of cands) {
    if (!v.dirs.includes(r.dir)) note('volume_missing_dir')
    else if (v.max_classification && cn(classification) > cn(v.max_classification)) note('above_volume_ceiling')
    else if (v.free_mb === null) note('volume_unknown')
    else if (v.admissible_mb <= 0 || v.admissible_mb < needMb) note('volume_floor')
    else if (v.max_parallel_io != null && v.active_io >= v.max_parallel_io) note('hdd_io_limit')
    else fit.push(v)
  }
  if (!fit.length) return {reason: why || 'volume_missing_dir'}
  fit.sort((a, b) => b.admissible_mb - a.admissible_mb || (a.id < b.id ? -1 : 1))
  return {volume: fit[0]}
}

// ---- inventory and capacity ----
function leasedBy(db, name) {
  const r = row(db, "SELECT COUNT(*) n, COALESCE(SUM(cpus),0) cpus, COALESCE(SUM(mem_mb),0) mem FROM compute_leases WHERE worker=? AND state='active'", name)
  // disk already committed on a worker without volumes: active-lease budgets plus held snapshot bytes (volume workers are gated per volume)
  const disk = row(db, "SELECT COALESCE(SUM(disk_mb),0) d FROM compute_leases WHERE worker=? AND state='active'", name).d
    + Math.ceil(row(db, "SELECT COALESCE(SUM(bytes),0) b FROM compute_snapshots WHERE worker=? AND state='held'", name).b / 1048576)
  return {n: r.n, cpus: r.cpus, mem: r.mem, disk}
}
// Unknown (null/stale/unreachable) telemetry => zero. Memory keeps the 2 GiB reserve; CPUs are capped by the sustained cap (default 50% of VISIBLE cpus).
// CONSERVATIVE BY DESIGN: `leased` (our own active leases) is subtracted from a figure that was probed from the worker, and the probe may
// already include the load/memory those leases cause, so leased resources can be double counted. We accept under-admission over over-admission.
// A worker with configured volumes is gated by its volumes instead of the profile-drive free space.
export function capacity(w, c, leased, now) {
  const wc = c.workers[w.name] || {}, zero = {cpus: 0, mem_mb: 0, disk_mb: 0, slots: 0}
  if (!w.reachable || w.last_seen == null || now < w.last_seen || now - w.last_seen > c.stale_s) return zero   // a future last_seen (clock stepped back) is stale
  // the 10% reserve needs the measured total: an unknown total (or available > total) is unknown capacity, never a 2 GiB-only reserve
  if ([w.cpu_visible, w.mem_available, w.mem_total, w.cpu_load].some(v => v == null) || w.mem_available > w.mem_total) return zero
  if (!wc.volumes?.length && w.disk_free == null) return zero
  if (leased.n >= (wc.max_jobs ?? DEFAULTS.max_jobs)) return zero
  const cap = Math.min(w.cpu_visible, wc.max_sustained_cpus ?? Math.floor(w.cpu_visible / 2))
  const idle = Math.floor(w.cpu_visible * (1 - Math.min(100, w.cpu_load) / 100))
  const cpus = Math.max(0, Math.min(cap, idle) - leased.cpus)
  // Owner rule: at most 90% of a machine's RAM is ever in use, so the reserve is at least 10% of its measured total.
  const reserve = Math.max(wc.reserve_mem_mb ?? RESERVE_MB, Math.ceil(w.mem_total * RESERVE_FRACTION))
  const mem_mb = Math.max(0, w.mem_available - reserve - leased.mem)
  const disk_mb = wc.volumes?.length ? Infinity : Math.max(0, w.disk_free - c.disk_reserve_mb - (leased.disk ?? 0))
  return cpus > 0 && mem_mb > 0 && disk_mb > 0 ? {cpus, mem_mb, disk_mb, slots: cpus} : zero
}
export function workerView(db, cfg, name, now, statfs) {
  const c = cfgAt(db, cfg, now), wc = c.workers[name] || {}
  const r = row(db, 'SELECT * FROM compute_workers WHERE name=?', name)
  const j = r ? JSON.parse(r.json) : {}
  const av = availabilityC(c, name, now)
  const w = {name, reachable: !!j.reachable, offline_expected: j.offline_expected === true || (!!r && !av.available), disk_unknown: j.disk_unknown === true, availability: av, cpu_logical: wc.cpu_logical ?? null, cpu_visible: num(j.cpu_visible), mem_total: num(j.mem_total),
    mem_available: num(j.mem_available), disk_free: num(j.disk_free), last_seen: r?.seen ?? null, state: r ? r.state : 'unknown', cpu_load: num(j.cpu_load)}
  if (r && w.reachable && (now < w.last_seen || now - w.last_seen > c.stale_s)) w.state = 'stale'
  const cap = capacity(w, c, leasedBy(db, name), now)
  const volumes = volumeViews(db, c, w, now, statfs)
  const disk_mb = volumes.length ? Math.max(0, ...volumes.map(v => v.admissible_mb)) : cap.disk_mb
  return {...w, trusted_ip: wc.trusted_ip === true, allowed_classification: wc.allowed_classification || 'L1', max_sustained_cpus: w.cpu_visible == null ? null : Math.min(w.cpu_visible, wc.max_sustained_cpus ?? Math.floor(w.cpu_visible / 2)),
    admissible_slots: cap.slots, admissible: {cpus: cap.cpus, mem_mb: cap.mem_mb, disk_mb: cap.slots ? disk_mb : 0}, volumes}
}
export const listWorkers = (db, cfg, now, statfs) => Object.keys(normalizeConfig(cfg).workers).sort().map(n => workerView(db, cfg, n, now, statfs))

// ---- leases ----
const LEASE_KEYS = new Set(['project', 'job_key', 'job_kind', 'cpus', 'mem_mb', 'classification', 'now', 'ttl', 'snapshot_id', 'checkpoint', 'cfg', 'io_class', 'disk_mb', 'statfs', 'tier'])
const int = (v, lo, hi, what) => { if (!Number.isSafeInteger(v) || v < lo || v > hi) throw err('E_INVALID', what + ' out of range'); return v }
export function acquireLease(db, o) {
  for (const k of Object.keys(o)) if (!LEASE_KEYS.has(k)) throw err('E_INVALID', k + ' is not allowed')   // no command/script fields, ever
  const c = normalizeConfig(o.cfg)
  if (!c.enabled) throw err('E_UNAVAILABLE', 'MrLAN is disabled')
  if (c.dispatch === 'disabled') throw err('E_UNAVAILABLE', c.auto_refused ? 'dispatch auto refused: mrlan.verified is not true' : 'dispatch is disabled')
  if (!pidRe.test(o.project || '')) throw err('E_INVALID', 'invalid project')
  if (!jobKeyRe.test(o.job_key || '')) throw err('E_INVALID', 'invalid job_key')
  if (!kindRe.test(o.job_kind || '')) throw err('E_INVALID', 'invalid job_kind')
  if (!CLASSES.includes(o.classification)) throw err('E_INVALID', 'invalid classification')
  if (o.checkpoint != null && !labelRe.test(o.checkpoint)) throw err('E_INVALID', 'invalid checkpoint')
  const ioClass = o.io_class ?? defaultIoClass(o.job_kind)
  if (!IO_CLASSES.includes(ioClass)) throw err('E_INVALID', 'invalid io_class')
  const cpus = int(o.cpus, 1, 256, 'cpus'), mem_mb = int(o.mem_mb, 0, 1048576, 'mem_mb'), ttl = int(o.ttl ?? 300, 30, 3600, 'ttl'), now = int(o.now, 0, 1e12, 'now')
  const disk_mb = int(o.disk_mb ?? JOB_DISK_MB[o.job_kind] ?? 1024, 0, 1e7, 'disk_mb')   // default per job kind (JOB_DISK_MB); 0 only when stated
  const deny = (reason, extra = {}) => ({ok: false, reason, fallback: {mode: 'local', from_checkpoint: o.checkpoint || null}, ...extra})
  return savepointTx(db, () => {
    expireLeases(db, now, o.cfg)
    if (o.tier === 'strict') return deny('remote_not_authorized')
    const dup = row(db, "SELECT * FROM compute_leases WHERE project=? AND job_key=? AND state='active'", o.project, o.job_key)
    if (dup) return {ok: true, existing: true, lease: leaseOut(dup)}
    if (cn(o.classification) >= 3) return deny('never_remote')
    const p = c.projects[o.project]
    if (!p?.remote || o.tier === 'strict') return deny('remote_not_authorized')   // strict tier: never remote, regardless of project MrLAN config
    if (cn(o.classification) > cn(p.max_classification)) return deny('above_project_ceiling')
    if (!FLEET_JOBS.includes(o.job_kind) || !c.job_kinds.includes(o.job_kind) || !p.trusted_job_kinds.includes(o.job_kind)) return deny('job_kind_not_allowed')
    let snap = null
    if (o.snapshot_id != null) {
      snap = row(db, "SELECT * FROM compute_snapshots WHERE id=? AND project=? AND state='held'", o.snapshot_id, o.project)
      if (!snap) return deny('snapshot_not_found')
      if (snap.expires <= now) return deny('snapshot_expired')
      if (snap.lease_id != null && row(db, "SELECT 1 FROM compute_leases WHERE id=? AND state='active'", snap.lease_id)) return deny('snapshot_in_use')
      if (cn(snap.classification) > cn(o.classification)) return deny('snapshot_above_lease_classification')
    }
    const need = {cpus, mem: Math.max(mem_mb, JOB_BUDGET_MB[o.job_kind] ?? 3072), disk: disk_mb + (snap ? Math.ceil(snap.bytes / 1048576) : 0)}
    let untrusted = 0, allowed = 0, known = 0, open = 0, unk = 0, vwhy = null, swhy = null
    const est = estimateMinutes(db, o.job_kind)
    const fit = []
    for (const w of listWorkers(db, o.cfg, now, o.statfs)) {
      if (snap && w.name !== snap.worker) continue
      if (cn(o.classification) > cn(w.allowed_classification) || (snap && cn(snap.classification) > cn(w.allowed_classification))) continue
      if (o.tier === 'elevated' && !w.trusted_ip) { untrusted++; continue }   // elevated tier: trusted_ip workers only
      allowed++
      const g = scheduleGate(w.availability, now, est)
      if (g) { swhy ||= g; continue }
      open++
      if (w.disk_unknown && (need.disk > 0 || !w.volumes.length)) { unk++; continue }   // probe defect: disk is neither available nor full
      if (w.admissible_slots > 0) known++
      if (!(need.cpus <= w.admissible.cpus && need.mem <= w.admissible.mem_mb)) continue
      if (w.volumes.length) {
        // snapshot data already lives on its volume and is not double-counted against the floor
        const pv = pickVolume(w.volumes, ioClass, o.classification, disk_mb)
        if (!pv.volume) { vwhy ||= pv.reason; continue }
        fit.push({w, volume: pv.volume})
      } else if (need.disk <= w.admissible.disk_mb) fit.push({w, volume: null})
    }
    if (!allowed) return deny(untrusted ? 'worker_not_trusted' : 'above_worker_ceiling')
    if (!open) return deny(swhy)
    if (!known) return deny(unk ? 'telemetry_unknown' : 'capacity_unknown')
    if (!fit.length) return deny(vwhy || 'insufficient_capacity')
    // most admissible headroom (cpus, memory, volume space); name breaks ties so placement is deterministic
    fit.sort((a, b) => (b.w.admissible.cpus - need.cpus) - (a.w.admissible.cpus - need.cpus) || (b.w.admissible.mem_mb - need.mem) - (a.w.admissible.mem_mb - need.mem)
      || (b.volume?.admissible_mb ?? b.w.admissible.disk_mb) - (a.volume?.admissible_mb ?? a.w.admissible.disk_mb) || (a.w.name < b.w.name ? -1 : 1))
    const {w, volume} = fit[0]
    const r = db.prepare("INSERT INTO compute_leases(project,job_key,worker,cpus,mem_mb,state,created,heartbeat,expires,classification,job_kind,checkpoint,snapshot_id,io_class,volume,disk_mb) VALUES(?,?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?)")
      .run(o.project, o.job_key, w.name, cpus, need.mem, now, now, now + ttl, o.classification, o.job_kind, o.checkpoint || null, o.snapshot_id ?? null, ioClass, volume?.id ?? null, disk_mb)
    if (snap) db.prepare('UPDATE compute_snapshots SET lease_id=? WHERE id=?').run(Number(r.lastInsertRowid), snap.id)
    return {ok: true, existing: false, lease: leaseOut(row(db, 'SELECT * FROM compute_leases WHERE id=?', Number(r.lastInsertRowid)))}
  })
}
const latest = (db, project, job_key) => row(db, 'SELECT * FROM compute_leases WHERE project=? AND job_key=? ORDER BY id DESC LIMIT 1', project, job_key)
export function heartbeatLease(db, {project, job_key, now, ttl = 300, checkpoint, cfg}) {
  if (!jobKeyRe.test(job_key || '')) throw err('E_INVALID', 'invalid job_key')
  if (checkpoint != null && !labelRe.test(checkpoint)) throw err('E_INVALID', 'invalid checkpoint')
  int(ttl, 30, 3600, 'ttl')
  return savepointTx(db, () => {
    expireLeases(db, now, cfg)
    const r = latest(db, project, job_key)
    if (!r) return {ok: false, state: 'none', fallback: {mode: 'local', from_checkpoint: null}}
    if (r.state !== 'active') return {ok: false, state: r.state, fallback: fallbackFor(r)}
    db.prepare('UPDATE compute_leases SET heartbeat=?, expires=?, checkpoint=COALESCE(?,checkpoint) WHERE id=?').run(now, now + ttl, checkpoint ?? null, r.id)
    return {ok: true, state: 'active', lease: leaseOut(row(db, 'SELECT * FROM compute_leases WHERE id=?', r.id))}
  })
}
export function releaseLease(db, {project, job_key, now}) {
  if (!jobKeyRe.test(job_key || '')) throw err('E_INVALID', 'invalid job_key')
  return savepointTx(db, () => {
    const r = latest(db, project, job_key)
    if (!r) return {ok: false, state: 'none'}
    if (r.state === 'active') {
      db.prepare("UPDATE compute_leases SET state='released', ended=? WHERE id=?").run(now, r.id)
      db.prepare("UPDATE compute_snapshots SET expires=? WHERE lease_id=? AND state='held'").run(now, r.id)   // snapshot becomes cleanup-eligible
      return {ok: true, state: 'released'}
    }
    return {ok: true, state: r.state}
  })
}
// Expired leases are freed. Leases on unreachable/stale/unknown workers become 'lost' with a run-locally hint.
export function expireLeases(db, now, cfg) {
  return savepointTx(db, () => {
    const c = normalizeConfig(cfg), out = {expired: [], lost: []}
    for (const r of rows(db, "SELECT * FROM compute_leases WHERE state='active' ORDER BY id")) {
      const wr = row(db, 'SELECT state, seen FROM compute_workers WHERE name=?', r.worker)
      const gone = !wr || wr.state === 'unreachable' || wr.state === 'offline_expected' || wr.seen == null || now < wr.seen || now - wr.seen > c.stale_s
      if (gone) { db.prepare("UPDATE compute_leases SET state='lost', ended=? WHERE id=?").run(now, r.id); out.lost.push({id: r.id, project: r.project, job_key: r.job_key, worker: r.worker, fallback: fallbackFor(r)}) }
      else if (r.expires <= now) { db.prepare("UPDATE compute_leases SET state='expired', ended=? WHERE id=?").run(r.expires, r.id); out.expired.push({id: r.id, project: r.project, job_key: r.job_key}) }
      else continue
      db.prepare("UPDATE compute_snapshots SET expires=MIN(expires,?) WHERE lease_id=? AND state='held'").run(now, r.id)
    }
    return out
  })
}

// ---- snapshots: bookkeeping only; nothing is transferred or deleted remotely ----
export function createSnapshot(db, {project, classification, bytes, worker, now, cfg, statfs, tier = 'standard'}) {
  const c = normalizeConfig(cfg)
  if (!c.enabled) throw err('E_UNAVAILABLE', 'MrLAN is disabled')
  if (!pidRe.test(project || '') || !CLASSES.includes(classification) || !nameRe.test(worker || '')) throw err('E_INVALID', 'invalid snapshot request')
  int(bytes, 1, 1e12, 'bytes'); int(now, 0, 1e12, 'now')
  const deny = reason => ({ok: false, reason, fallback: {mode: 'local', from_checkpoint: null}})
  if (cn(classification) >= 3) return deny('never_remote')
  const p = c.projects[project], w = c.workers[worker]
  if (!p?.remote || tier === 'strict') return deny('remote_not_authorized')
  if (!w) return deny('unknown_worker')
  if (tier === 'elevated' && !w.trusted_ip) return deny('worker_not_trusted')
  if (cn(classification) > cn(p.max_classification)) return deny('above_project_ceiling')
  if (cn(classification) > cn(w.allowed_classification)) return deny('above_worker_ceiling')
  const mb = Math.ceil(bytes / 1048576)
  const free = localDisk(c.stage_dir || tmpdir(), statfs)
  if (free === null) return deny('local_disk_unknown')
  if (free - c.disk_reserve_mb < mb) return deny('local_disk_insufficient')
  return savepointTx(db, () => {
    let volume = null
    if (w.volumes.length) {   // snapshots are extracted onto the routed (NVMe) volume and must respect its floor
      const pv = pickVolume(workerView(db, cfg, worker, now, statfs).volumes, 'extract', classification, mb)
      if (!pv.volume) return deny(pv.reason)
      volume = pv.volume.id
    }
    const sum = (sql, ...a) => Math.ceil(row(db, sql, ...a).b / 1048576)
    if (sum("SELECT COALESCE(SUM(bytes),0) b FROM compute_snapshots WHERE state='held' AND project=?", project) + mb > c.quota.project_mb) return deny('project_quota')
    if (sum("SELECT COALESCE(SUM(bytes),0) b FROM compute_snapshots WHERE state='held'") + mb > c.quota.global_mb) return deny('global_quota')
    const r = db.prepare("INSERT INTO compute_snapshots(project,classification,bytes,worker,state,created,expires,volume) VALUES(?,?,?,?,'held',?,?,?)").run(project, classification, bytes, worker, now, now + c.snapshot_ttl_s, volume)
    return {ok: true, snapshot: row(db, 'SELECT * FROM compute_snapshots WHERE id=?', Number(r.lastInsertRowid))}
  })
}
// Cleanup PLAN (data only). Lists only artifacts Mr. Manager recorded itself (snapshot and lease records with a recorded volume), past retention,
// inside a configured dedicated dir of that volume. Deletion is performed by the fleet, never here.
export function cleanupPlan(db, cfg, now, project) {
  const c = normalizeConfig(cfg), plan = []
  const home = (worker, vol, dir, leaf) => {
    const v = c.workers[worker]?.volumes.find(x => x.id === vol)
    if (!v || !v.dirs.includes(dir)) return null
    const root = pj(v.root), p = pj(v.root, dir, leaf), sep = /^[A-Za-z]:|\\/.test(v.root) ? '\\' : '/'
    if (!p.startsWith(root.endsWith(sep) ? root : root + sep)) return null
    return dir + '/' + leaf   // volume-relative; the fleet resolves it against the volume root (no absolute host paths leave this module)
  }
  const pf = project ? ' AND project=?' : '', pa = project ? [project] : []
  for (const s of rows(db, "SELECT s.* FROM compute_snapshots s WHERE s.state='held' AND s.expires<=? AND NOT EXISTS (SELECT 1 FROM compute_leases l WHERE l.id=s.lease_id AND l.state='active')" + pf.replace('project', 's.project') + ' ORDER BY s.id', now, ...pa)) {
    if (s.volume == null) { plan.push({kind: 'snapshot', id: s.id, project: s.project, worker: s.worker, volume: null, path: null, bytes: s.bytes}); continue }
    // a volume or dir removed from config has no resolvable home: plan a record-only release (path null) so it stops counting against quotas; no file is ever addressed
    plan.push({kind: 'snapshot', id: s.id, project: s.project, worker: s.worker, volume: s.volume, path: home(s.worker, s.volume, 'snapshots', 'snap-' + s.id), bytes: s.bytes})
  }
  for (const l of rows(db, "SELECT * FROM compute_leases WHERE state<>'active' AND cleaned=0 AND volume IS NOT NULL AND ended IS NOT NULL AND ended+?<=?" + pf + ' ORDER BY id', c.job_retention_s, now, ...pa)) {
    const path = home(l.worker, l.volume, ROUTES[l.io_class]?.dir, 'lease-' + l.id)
    if (path) plan.push({kind: 'lease', id: l.id, project: l.project, worker: l.worker, volume: l.volume, path, bytes: null})
  }
  return plan
}
// ack marks the planned records locally so they are not planned again; it assumes the fleet performs the deletion. Nothing remote is touched.
export function cleanupSnapshots(db, cfg, now, project, ack = true) {
  return savepointTx(db, () => {
    const plan = cleanupPlan(db, cfg, now, project)
    if (ack) for (const s of plan) db.prepare(s.kind === 'snapshot' ? "UPDATE compute_snapshots SET state='deleted' WHERE id=?" : 'UPDATE compute_leases SET cleaned=1 WHERE id=?').run(s.id)
    return {plan, acknowledged: ack, remote_deleted: false, note: 'plan only; the fleet deletes files, Mr. Manager never does'}
  })
}

// ---- accounting (compute only; no token fields) ----
export function usageReport(db, now, project) {
  const all = rows(db, 'SELECT project, worker, cpus, state, created, ended FROM compute_leases')
  const mins = r => Math.max(0, ((r.ended ?? now) - r.created)) * r.cpus / 60
  const agg = (key, list) => { const m = new Map(); for (const r of list) { const a = m.get(r[key]) || {[key]: r[key], jobs: 0, cpu_minutes: 0, active_cpus: 0}; a.jobs++; a.cpu_minutes += mins(r); if (r.state === 'active') a.active_cpus += r.cpus; m.set(r[key], a) }
    return [...m.values()].map(a => ({...a, cpu_minutes: Math.round(a.cpu_minutes * 100) / 100})).sort((a, b) => a[key] < b[key] ? -1 : 1) }
  return {pool: POOL, projects: agg('project', project ? all.filter(r => r.project === project) : all), workers: agg('worker', project ? all.filter(r => r.project === project) : all),
    // project callers get counts only for everyone else's work
    ...(project ? {other_projects: {jobs: all.filter(r => r.project !== project).length, active_cpus: all.filter(r => r.project !== project && r.state === 'active').reduce((n, r) => n + r.cpus, 0)}} : {})}
}

// ---- schedule ----
const ymd = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}` }
// Window instances around `t` (epoch s) as absolute [start,end) seconds, computed per calendar day so DST transition days keep their real length.
function windowSpans(sch, t) {
  const p = localParts(new Date(t * 1000), sch.tz), out = []
  for (let off = -1; off <= 1; off++) for (const w of sch.windows) {
    const s = hhmm(w.start), e = hhmm(w.end), day = ymd(p.year, p.month, p.day + off), ed = e <= s || e === 1440 ? ymd(p.year, p.month, p.day + off + 1) : day
    const et = e === 1440 ? '00:00' : w.end
    out.push([zonedToDate(`${day}T${w.start}`, sch.tz).getTime() / 1000, zonedToDate(`${ed}T${et}`, sch.tz).getTime() / 1000])
  }
  return out.sort((a, b) => a[0] - b[0])
}
// availabilityC takes a normalized config; availability() takes the raw config (omit for the defaults). `now` is epoch seconds.
// Dated exceptions live in c.exceptions ([{worker, start, end, kind}], epoch seconds; see withExceptions). 'available' adds an interval [start,end)
// to the permanent schedule; 'unavailable' closes the worker (it wins over any open window) and caps window_end at its start. Nothing else changes.
export function availabilityC(c, worker, now) {
  const sch = c.schedule?.[worker], always = !sch || sch.always
  const ex = (c.exceptions || []).filter(e => e.worker === worker && e.end > now)
  const shut = ex.filter(e => e.kind === 'unavailable' && e.start <= now)
  if (shut.length) {   // the exception ends the closure; the permanent schedule then decides
    const until = Math.max(...shut.map(e => e.end)), at = availabilityC(c, worker, until)
    return {available: false, reason: 'exception_unavailable', window_end: null, minutes_left: 0, next_window_start: at.available ? until : at.next_window_start}
  }
  const base = always ? [] : windowSpans(sch, now), open = ex.filter(e => e.kind === 'available').map(e => [e.start, e.end])
  const ivs = [...base, ...open].sort((a, b) => a[0] - b[0])
  const baseCur = always || base.some(([s, e]) => s <= now && now < e)
  let end = always ? Infinity : null
  if (end === null) { const cur = ivs.find(([s, e]) => s <= now && now < e); if (cur) { end = cur[1]; for (const [s, e] of ivs) if (s <= end && e > end) end = e } }
  if (end !== null) {
    const cut = Math.min(Infinity, ...ex.filter(e => e.kind === 'unavailable' && e.start > now).map(e => e.start))
    end = Math.min(end, cut)
    const finite = Number.isFinite(end)
    return {available: true, reason: baseCur ? (always ? 'always' : 'scheduled_window') : 'exception_available', window_end: finite ? end : null, minutes_left: finite ? Math.floor((end - now) / 60) : null, next_window_start: null}
  }
  const nxt = ivs.find(([s]) => s > now)
  return {available: false, reason: 'scheduled_downtime', window_end: null, minutes_left: 0, next_window_start: nxt ? nxt[0] : null}
}
// Available spans [start,end) in epoch seconds clipped to [from,to), from a normalized config. Always-on workers span the whole range.
export function availableSpans(c, worker, from, to) {
  const sch = c.schedule?.[worker]
  if (!sch || sch.always) return [[from, to]]
  const all = []
  for (let t = from - 86400; t < to + 86400; t += 86400) all.push(...windowSpans(sch, t))
  const merged = []
  for (const [s, e] of all.sort((a, b) => a[0] - b[0])) {
    const lo = Math.max(s, from), hi = Math.min(e, to)
    if (hi <= lo) continue
    const last = merged.at(-1)
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi); else merged.push([lo, hi])
  }
  return merged
}
export const availability = (worker, now, cfg, exceptions = []) => availabilityC(withExceptions(normalizeConfig(cfg), exceptions), worker, now)
const hasTable = (db, t) => !!row(db, "SELECT 1 x FROM sqlite_master WHERE type='table' AND name=?", t)

// ---- dated exceptions ----
export const MAX_EXCEPTION_S = 12 * 3600, MAX_EXCEPTIONS = 50
const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/
const parseIso = (s, what) => {
  const t = typeof s === 'string' && isoRe.test(s) ? Date.parse(s) : NaN
  if (!Number.isFinite(t)) throw err('E_INVALID', `${what} must be an ISO 8601 time with a UTC offset`)
  return Math.floor(t / 1000)
}
const isoOf = s => new Date(s * 1000).toISOString()
const excOut = r => ({id: r.id, worker: r.worker, start: isoOf(r.starts), end: isoOf(r.ends), kind: r.kind, reason: r.reason, created: isoOf(r.created)})
const hasExceptions = db => !!db && hasTable(db, 'worker_exceptions')
export const withExceptions = (c, exceptions) => ({...c, exceptions: Array.isArray(exceptions) ? exceptions : []})
// Active (unexpired) exceptions as availabilityC input. [] when the table does not exist yet.
export function loadExceptions(db, now) {
  if (!hasExceptions(db)) return []
  return rows(db, 'SELECT worker, starts, ends, kind FROM worker_exceptions WHERE ends>? ORDER BY id', now).map(r => ({worker: r.worker, start: r.starts, end: r.ends, kind: r.kind}))
}
export function pruneExceptions(db, now) {
  return hasExceptions(db) ? Number(db.prepare('DELETE FROM worker_exceptions WHERE ends<=?').run(now).changes) : 0
}
export function addException(db, {worker, start, end, kind, reason, now}) {
  if (!hasExceptions(db)) throw err('E_UNAVAILABLE', 'exceptions are not available (database migration pending)')
  if (!nameRe.test(worker || '')) throw err('E_INVALID', 'invalid worker')
  if (!['available', 'unavailable'].includes(kind)) throw err('E_INVALID', "kind must be 'available' or 'unavailable'")
  const s = parseIso(start, 'start'), e = parseIso(end, 'end')
  if (e <= s) throw err('E_INVALID', 'end must be after start')
  if (e - s > MAX_EXCEPTION_S) throw err('E_INVALID', 'an exception may last at most 12 hours')
  if (e <= now) throw err('E_INVALID', 'end must be in the future')
  const why = scrub(String(reason ?? '')).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
  return savepointTx(db, () => {
    pruneExceptions(db, now)
    if (row(db, 'SELECT COUNT(*) n FROM worker_exceptions').n >= MAX_EXCEPTIONS) throw err('E_CONFLICT', 'too many active exceptions')
    const id = Number(db.prepare('INSERT INTO worker_exceptions(worker,starts,ends,kind,reason,created) VALUES(?,?,?,?,?,?)').run(worker, s, e, kind, why, now).lastInsertRowid)
    return excOut(row(db, 'SELECT * FROM worker_exceptions WHERE id=?', id))
  })
}
export function listExceptions(db, now) {
  if (!hasExceptions(db)) return []
  pruneExceptions(db, now)
  return rows(db, 'SELECT * FROM worker_exceptions ORDER BY starts, id').map(excOut)
}
export function removeException(db, id, now) {
  if (!hasExceptions(db)) throw err('E_NOT_FOUND', 'no such exception')
  pruneExceptions(db, now)
  if (!Number(db.prepare('DELETE FROM worker_exceptions WHERE id=?').run(id).changes)) throw err('E_NOT_FOUND', 'no such exception')
  return {removed: id}
}
// Normalized config plus the active exceptions from the database (when it has them).
const cfgAt = (db, cfg, now) => withExceptions(normalizeConfig(cfg), loadExceptions(db, now))
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2 }
// Expected duration in minutes: ledger median exec_s (last 50 finished jobs of this kind), else 10 min.
export function estimateMinutes(db, kind) {
  if (!db || !hasTable(db, 'compute_jobs')) return DEFAULT_EST_MIN
  // successful runs only (a fast failure says nothing about duration), and never below the default so short outliers cannot open the schedule gate
  const m = median(rows(db, 'SELECT exec_s FROM compute_jobs WHERE worker<>\'local\' AND job_kind=? AND exec_s IS NOT NULL AND finished IS NOT NULL AND (exit_status IS NULL OR exit_status=0) ORDER BY id DESC LIMIT 50', kind).map(r => r.exec_s))
  return m === null ? DEFAULT_EST_MIN : Math.max(DEFAULT_EST_MIN, m / 60)
}
// null when a new job of est minutes may start now; otherwise the refusal reason.
export function scheduleGate(av, now, estMin = DEFAULT_EST_MIN) {
  if (!av.available) return av.reason
  if (av.window_end != null && now + estMin * 60 > av.window_end - STOP_MARGIN_S) return 'window_closing'
  return null
}
// Alerts are raised only for unexpected trouble; a worker in scheduled downtime never alerts.
export function workerAlerts(db, cfg, now, statfs) {
  return listWorkers(db, cfg, now, statfs).filter(w => w.availability.available && ['unreachable', 'stale', 'unknown_capacity'].includes(w.state)).map(w => ({worker: w.name, state: w.state}))
}

// ---- evidence ledger (needs MIGRATION_SQL_V5; harmless no-op reporting when absent) ----
export const hasLedger = db => hasTable(db, 'compute_jobs')
const nn = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
export function recordJob(db, j) {
  if (!hasLedger(db)) return {ok: false, reason: 'ledger_unavailable'}
  if (!nameRe.test(j?.worker || '')) throw err('E_INVALID', 'invalid worker')
  if (!kindRe.test(j?.job_kind || '')) throw err('E_INVALID', 'invalid job_kind')
  if (j.repo_label != null && !labelRe.test(j.repo_label)) throw err('E_INVALID', 'invalid repo_label')
  if (j.snapshot_id != null && !/^[a-zA-Z0-9_-]{1,64}$/.test(String(j.snapshot_id))) throw err('E_INVALID', 'invalid snapshot_id')
  const exit = Number.isInteger(j.exit_status) ? j.exit_status : null
  const r = db.prepare('INSERT INTO compute_jobs(worker,job_kind,snapshot_prefix,repo_label,queued,started,finished,transfer_s,exec_s,exit_status,tests_pass,tests_fail,peak_mem_mb,local_baseline_s) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(j.worker, j.job_kind, j.snapshot_id == null ? null : String(j.snapshot_id).slice(0, 12), j.repo_label ?? null, nn(j.queued), nn(j.started), nn(j.finished), nn(j.transfer_s), nn(j.exec_s), exit,
      nn(j.tests_pass), nn(j.tests_fail), nn(j.peak_mem_mb), nn(j.local_baseline_s))
  return {ok: true, id: Number(r.lastInsertRowid)}
}
// Stats over finished jobs (finished >= since). time_saved_s counts only jobs with a recorded local baseline: baseline - (transfer + exec).
export function jobStats(db, {since = 0, worker = null, job_kind = null} = {}) {
  if (!hasLedger(db)) return {ok: false, reason: 'ledger_unavailable'}
  const all = rows(db, 'SELECT * FROM compute_jobs WHERE worker<>? AND COALESCE(finished,0) >= ? ORDER BY id', LOCAL_WORKER, since).filter(r => (!worker || r.worker === worker) && (!job_kind || r.job_kind === job_kind))
  const failed = all.filter(r => r.exit_status != null && r.exit_status !== 0).length, based = all.filter(r => r.local_baseline_s != null && r.exec_s != null)
  const sum = k => all.reduce((s, r) => s + (r[k] ?? 0), 0)
  return {ok: true, count: all.length, failures: failed, failure_rate: all.length ? failed / all.length : 0, median_exec_s: median(all.map(r => r.exec_s).filter(v => v != null)),
    tests_pass: sum('tests_pass'), tests_fail: sum('tests_fail'), peak_mem_mb: all.reduce((m, r) => Math.max(m, r.peak_mem_mb ?? 0), 0) || null,
    baseline_jobs: based.length, time_saved_s: based.length ? based.reduce((s, r) => s + r.local_baseline_s - ((r.transfer_s ?? 0) + r.exec_s), 0) : null}
}

// ---- drain planning (pure: reads the ledger and leases, performs nothing) ----
// When `worker`'s window closes within within_min (or it is already in downtime), list what to do with its active leases and held snapshots.
export function drainPlan(db, cfg, worker, now, {within_min = 30} = {}) {
  const c = cfgAt(db, cfg, now), av = availabilityC(c, worker, now)
  const base = {worker, availability: av, within_min, stop_dispatch_at: av.window_end == null ? null : av.window_end - STOP_MARGIN_S}
  if (av.available && (av.window_end == null || av.minutes_left > within_min)) return {...base, draining: false, actions: [], snapshots: []}
  const targets = Object.keys(c.workers).filter(n => n !== worker).sort().map(n => workerView(db, cfg, n, now)).filter(w => w.availability.available && w.admissible_slots > 0)
  const actions = []
  for (const l of rows(db, "SELECT * FROM compute_leases WHERE worker=? AND state='active' ORDER BY id", worker)) {
    const finish = l.created + estimateMinutes(db, l.job_kind) * 60, fits = av.available && finish <= av.window_end - STOP_MARGIN_S
    const tgt = targets.find(w => cn(l.classification) <= cn(w.allowed_classification) && l.cpus <= w.admissible.cpus && l.mem_mb <= w.admissible.mem_mb)
    actions.push({lease: l.id, project: l.project, job_key: l.job_key, job_kind: l.job_kind, checkpoint: l.checkpoint,
      action: fits ? 'let_finish' : tgt ? 'checkpoint_and_redistribute' : 'checkpoint_and_run_local', target: fits ? null : (tgt?.name ?? null), expected_finish: finish})
  }
  const snapshots = rows(db, "SELECT id, project, bytes FROM compute_snapshots WHERE worker=? AND state='held' ORDER BY id", worker).map(s => ({...s, action: 'retrieve_artifacts'}))
  return {...base, draining: true, actions, snapshots}
}

// ---- fleet plan (pure, advisory: records what to checkpoint and where to move it; never stops or moves anything) ----
// phase per worker: available | draining (window closes within within_min, lease work should checkpoint) | offline_expected (scheduled downtime, never an alert)
// | unknown (scheduled available but telemetry missing/stale/unreachable: unknown is never reported as available).
export function fleetPlan(db, cfg, now, statfs, {within_min = 30} = {}) {
  const c = normalizeConfig(cfg), views = listWorkers(db, cfg, now, statfs)
  const known = w => w.reachable && w.state !== 'stale' && w.state !== 'unknown' && w.cpu_visible != null && w.mem_available != null && w.cpu_load != null && (w.volumes.length > 0 || w.disk_free != null)
  const phases = {}, drains = []
  for (const w of views) {
    const av = w.availability, d = drainPlan(db, cfg, w.name, now, {within_min})
    phases[w.name] = !av.available ? 'offline_expected' : d.draining ? 'draining' : known(w) ? 'available' : 'unknown'
    if (d.draining) drains.push(d)
  }
  const always_on = views.filter(w => c.schedule?.[w.name]?.always === true || !c.schedule?.[w.name]).map(w => w.name)
  return {computed_at: now, within_min, phases, alerts: workerAlerts(db, cfg, now, statfs), drains, always_on}
}
// Transitions since `prev` ({worker: phase}); a worker never seen before counts as available. Notices only fire on these, not every tick.
export const fleetTransitions = (prev, phases) => Object.entries(phases).map(([worker, to]) => ({worker, from: prev?.[worker] ?? 'available', to})).filter(t => t.from !== t.to)
// Caller-visible plan: leases of other projects are counted, never named (compartment rule).
export function fleetPlanFor(plan, project) {
  if (!plan) return {computed_at: null, phases: {}, alerts: [], drains: [], note: 'no plan computed yet'}
  return {...plan, drains: plan.drains.map(d => ({...d, actions: d.actions.filter(a => a.project === project).map(({project: _p, ...a}) => a),
    other_projects_actions: d.actions.filter(a => a.project !== project).length, snapshots: d.snapshots.filter(s => s.project === project).map(({project: _p, ...x}) => x)}))}
}

// ---- dispatch: description only ----
export function dispatchPlan(lease, cfg, now = null, db = null, tier = 'standard') {
  const c = normalizeConfig(cfg)
  const av = now == null ? null : availabilityC(db ? cfgAt(db, cfg, now) : c, lease.worker, now)
  const gate = av ? scheduleGate(av, now, db ? estimateMinutes(db, lease.job_kind) : DEFAULT_EST_MIN) : null
  const auto = c.dispatch === 'auto' && cn(lease.classification) <= 1 && tier !== 'strict' && (tier !== 'elevated' || c.projects[lease.project]?.elevated_auto === true)
  return {description_only: true, executes: false, lease: lease.id, worker: lease.worker, job_kind: lease.job_kind, job_key: lease.job_key, volume: lease.volume ?? null,
    mode: c.dispatch, automatic_eligible: auto && !gate, ...(av ? {availability: av, schedule_blocked: !!gate, schedule_reason: gate} : {}),
    note: 'Dispatch stays manual or disabled until the owner has verified the fleet. L2 and above are never dispatched automatically; L3/L4 never run remotely.',
    manual_steps: ['owner reviews the repository and classification', 'node fleet.mjs send <worker> <repo>  (committed HEAD only; tracked secrets transfer)', 'node fleet.mjs run <worker> <snapshot-id> ' + lease.job_kind]}
}

// ---- storage report (read-only) ----
export function storageReport(db, cfg, now, statfs) {
  const c = normalizeConfig(cfg)
  return {pool: POOL, routing: ROUTES, never_used: ['C'], workers: Object.keys(c.workers).sort().map(n => {
    const w = workerView(db, cfg, n, now, statfs)
    return {name: n, volumes: w.volumes, hdd_active_io: w.volumes.filter(v => v.media === 'hdd').reduce((s, v) => s + v.active_io, 0)}
  })}
}

// ---- handlers ----
export function createHandlers({db, cfg, now, tx, probe = null, statfs, getPlan = null, tierOf = () => 'standard'}) {
  const c0 = () => normalizeConfig(cfg)
  const guard = () => { if (!c0().enabled) throw err('E_UNAVAILABLE', 'MrLAN is disabled') }
  const T = tx || (fn => savepointTx(db, fn))
  const deny = r => ({granted: false, reason: r.reason, fallback: r.fallback})
  return {
    compute_status(ctx) {
      const c = c0()
      const base = {pool: POOL, enabled: c.enabled, dispatch: c.dispatch, dispatch_configured: c.dispatch_configured, auto_refused: c.auto_refused}
      if (!c.enabled) return {...base, enabled: false, note: 'MrLAN adapter is disabled (default)'}
      const t = now()
      return {...base, verified: c.verified, workers: listWorkers(db, cfg, t, statfs), local: {disk_free: localDisk(c.stage_dir || tmpdir(), statfs)},
        leases: ctx?.project ? rows(db, "SELECT * FROM compute_leases WHERE project=? AND state='active' ORDER BY id", ctx.project) : [],
        active_total: row(db, "SELECT COUNT(*) n FROM compute_leases WHERE state='active'").n, probe_backoff: probe ? Object.fromEntries(Object.keys(c.workers).map(n => [n, probe.backoff(n)])) : undefined}
    },
    compute_storage() {
      const c = c0()
      return c.enabled ? {enabled: true, ...storageReport(db, cfg, now(), statfs)} : {pool: POOL, enabled: false, routing: ROUTES, workers: [], note: 'MrLAN adapter is disabled (default)'}
    },
    compute_lease(ctx, a) {
      guard()
      const r = T(() => acquireLease(db, {project: ctx.project, job_key: a.job_key, job_kind: a.job_kind, cpus: a.cpus, mem_mb: a.mem_mb, classification: a.classification,
        ttl: a.ttl, snapshot_id: a.snapshot_id, checkpoint: a.checkpoint, io_class: a.io_class, disk_mb: a.disk_mb, now: now(), cfg, statfs, tier: tierOf(ctx.project)}))
      return r.ok ? {granted: true, existing: r.existing, lease: r.lease, plan: dispatchPlan(r.lease, cfg, now(), db, tierOf(ctx.project))} : deny(r)
    },
    compute_release(ctx, a) { guard(); return T(() => releaseLease(db, {project: ctx.project, job_key: a.job_key, now: now()})) },
    compute_heartbeat(ctx, a) { guard(); return T(() => heartbeatLease(db, {project: ctx.project, job_key: a.job_key, ttl: a.ttl, checkpoint: a.checkpoint, now: now(), cfg})) },
    compute_snapshot(ctx, a) {
      guard()
      const r = T(() => createSnapshot(db, {project: ctx.project, classification: a.classification, bytes: a.bytes, worker: a.worker, now: now(), cfg, statfs, tier: tierOf(ctx.project)}))
      return r.ok ? {granted: true, snapshot: r.snapshot} : deny(r)
    },
    compute_cleanup(ctx, a = {}) { guard(); return T(() => cleanupSnapshots(db, cfg, now(), ctx.project, a.ack === true)) },
    fleet_plan(ctx) { guard(); return fleetPlanFor(getPlan?.() ?? fleetPlan(db, cfg, now(), statfs), ctx.project) },
    compute_job_record(ctx, a) { if (a?.worker === LOCAL_WORKER) throw err('E_INVALID', 'worker alias is reserved for local runs'); return recordJob(db, a) },
    compute_usage(ctx) { guard(); return usageReport(db, now(), ctx.project) },
    // Owner-only (spec.auth enforced by the dispatcher; the kind check here is defence in depth when called directly).
    worker_exception(ctx, a, rid = null) {
      if (ctx?.kind !== 'owner') throw err('E_FORBIDDEN', 'owner token required')
      const t = now(), audit = detail => hasTable(db, 'audit') && db.prepare('INSERT INTO audit(t,actor,op,request_id,detail) VALUES(?,?,?,?,?)').run(t, 'owner', 'worker_exception', rid, JSON.stringify(detail).slice(0, 2000))
      if (a.action === 'list') return {exceptions: listExceptions(db, t), max_hours: MAX_EXCEPTION_S / 3600}
      if (a.action === 'remove') {
        if (a.id == null) throw err('E_INVALID', 'id is required')
        const r = T(() => { const o = removeException(db, a.id, t); audit({action: 'remove', id: a.id}); return o }); return r
      }
      const x = T(() => { const o = addException(db, {worker: a.worker, start: a.start, end: a.end, kind: a.kind, reason: a.reason, now: t}); audit({action: 'add', id: o.id, worker: o.worker, kind: o.kind, start: o.start, end: o.end}); return o })
      return {exception: x}
    },
  }
}
