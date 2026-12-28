// Protected execution leases (advisory). Local machine resource reservations that repos consult before heavy work.
// Distinct from lib/mrlan.mjs compute_leases (remote workers): nothing here dispatches, kills or runs anything.
// Admission is against a MEASURED hardware sample (lib/hardware.mjs, optionally with disk_free_mib). Time is in seconds.
import {coded} from './schema.mjs'

export const MODE = 'advisory'
export const ENFORCEMENT = false          // enforcement stays off; leases inform, they never kill or block processes
export const RESERVE_MIB = 2048          // memory always left free for the OS and the user (absolute floor)
export const RESERVE_FRACTION = 0.10     // owner rule: at most 90% of RAM may ever be in use, so at least 10% stays free
// Effective reserve for a machine: the larger of the absolute floor and 10% of its measured total memory.
// Lease admission on the coordinator uses the memory floor below instead (see minFreeMib).
export const reserveFor = (totalMib, fraction = RESERVE_FRACTION) =>
  Math.max(RESERVE_MIB, Math.ceil((Number(totalMib) || 0) * Math.max(RESERVE_FRACTION, Number.isFinite(fraction) && fraction < 1 ? fraction : RESERVE_FRACTION)))
// Used by `mr local-run` (not by lease admission). Owner rule for the coordinator: at most 70% of its RAM in use (30% stays free) while the worker machines still have room.
// The 90% ceiling (10% reserve) applies only when EVERY configured worker is verifiably out of room: measured with no admissible
// slot, or outside its availability window. Unknown, stale or missing worker telemetry is not evidence of "full", so it keeps 70%.
export const COORDINATOR_RESERVE_FRACTION = 0.30
// workers: [{verified: bool, unavailable: bool, room: bool}]; role: 'coordinator' (default) or 'worker'
export function coordinatorReserve({role = 'coordinator', workers = []} = {}) {
  if (role === 'worker') return {fraction: RESERVE_FRACTION, max_used_pct: 90, reason: 'worker_role'}
  const full = w => w?.verified === true && (w.unavailable === true || w.room === false)
  if (workers.length && workers.every(full)) return {fraction: RESERVE_FRACTION, max_used_pct: 90, reason: 'all_workers_verified_full'}
  return {fraction: COORDINATOR_RESERVE_FRACTION, max_used_pct: 70, reason: workers.length ? 'workers_have_room_or_unverified' : 'no_worker_evidence'}
}
export const PRIORITIES = {0: 'critical (release gates, production verification)', 1: 'high', 2: 'normal-high', 3: 'normal', 4: 'low', 5: 'background / opportunistic'}
export const IO_LEVELS = ['low', 'med', 'high']
export const HEAVY = {cpu_pct: 25, mem_mib: 1024, disk_mib: 1024}   // at or above any of these (or io:'high') the lease is "heavy"
export const GRACE_S = 180               // session heartbeat grace; owner stale beyond 2x this => crash reclaim
export const MAX_QUEUED_PER_PROJECT = 20
const LIVE = "('active','yield_requested')"

export const MIGRATION_SQL = `CREATE TABLE leases(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, session TEXT, priority INTEGER NOT NULL,
     purpose TEXT, cpu_pct INTEGER NOT NULL DEFAULT 0, mem_mib INTEGER NOT NULL DEFAULT 0, disk_mib INTEGER NOT NULL DEFAULT 0, io TEXT NOT NULL DEFAULT 'low',
     heavy INTEGER NOT NULL DEFAULT 0, ttl_s INTEGER NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL, granted INTEGER, renewed INTEGER, expires INTEGER, ended INTEGER, end_reason TEXT);
   CREATE INDEX leases_state ON leases(state, priority, created);
   CREATE INDEX leases_project ON leases(project, state);`

// Observation layer (V3, additive; coordinator wires it after MIGRATION_SQL). Records every admit()/request() decision so
// enforcement can be evaluated against real traffic before it is ever activated. Recording is skipped if this table is absent.
export const MIGRATION_SQL_V3 = `CREATE TABLE observations(id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, kind TEXT NOT NULL, project TEXT, priority INTEGER NOT NULL,
     heavy INTEGER NOT NULL DEFAULT 0, decision TEXT NOT NULL, would_block INTEGER NOT NULL DEFAULT 0, blocking_lease INTEGER, reason TEXT,
     measured_mem_free INTEGER, measured_cpu_idle REAL);
   CREATE INDEX observations_t ON observations(t);`
// Browser scheduling (V4, additive; coordinator wires it after V3). P0 incident: Windows Chromium automation caused account lockouts,
// so browser leases are held by default. V4 adds the browser_hold table (seeded ON), leases.class/browser_reuse/max_browsers and observations.class.
// Until V4 is applied the hold is treated as ON (BROWSER_HOLD_DEFAULT): fail safe, browser work is never granted on an unmigrated schema.
export const MIGRATION_SQL_V4 = `CREATE TABLE browser_hold(id INTEGER PRIMARY KEY CHECK(id=1), hold INTEGER NOT NULL, reason TEXT, by TEXT, t INTEGER NOT NULL);
   INSERT INTO browser_hold(id,hold,reason,by,t) VALUES(1,1,'P0 Windows account lockout incident: Chromium automation suspended','migration',0);
   ALTER TABLE leases ADD COLUMN class TEXT NOT NULL DEFAULT 'general';
   ALTER TABLE leases ADD COLUMN browser_reuse INTEGER;
   ALTER TABLE leases ADD COLUMN max_browsers INTEGER;
   ALTER TABLE observations ADD COLUMN class TEXT NOT NULL DEFAULT 'general';`
// V5 (additive): per-project exemptions from the global hold. Owner-set, always expiring, revoked whenever the hold is switched (or re-asserted) on.
// The global hold stays authoritative for every project without an unexpired row; any read error means "no exemption" (fail safe).
export const MIGRATION_SQL_V5 = `CREATE TABLE IF NOT EXISTS browser_hold_exempt(project TEXT PRIMARY KEY, reason TEXT NOT NULL, by TEXT NOT NULL, t INTEGER NOT NULL, expires INTEGER NOT NULL);`
export const EXEMPT_TTL_DEFAULT_S = 86400, EXEMPT_TTL_MAX_S = 7 * 86400
export const BROWSER_HOLD_DEFAULT = true
export const CLASSES = ['general', 'browser']
export const BROWSER_POLICY = {max_browser_leases: 1, allow_fresh_profiles: false}
export const READY = {min_observations: 200, min_span_s: 86400, max_would_block_rate: 0.25, false_positive_window_s: 60}

// ---- ops (same format as lib/ops.mjs; auth agent = project key, not owner) ----
const S = (extra = {}) => ({type: 'string', maxLength: 256, ...extra})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const label = S({maxLength: 64, pattern: '^[a-zA-Z0-9_-]{1,64}$'})
const prio = I(0, 5)
const leaseId = I(1, 1e12)
export const OPS_FRAGMENT = {
  lease_request: {auth: 'project', mutation: true, desc: 'Request an advisory execution lease for heavy local work: granted, queued or denied against measured hardware (the larger of 2 GiB or 10% of total memory is always kept free). Never runs or kills anything.',
    input: obj({session: label, priority: prio, purpose: S({maxLength: 128}), cpu_pct: I(0, 100), mem_mib: I(0, 1048576), disk_mib: I(0, 1e7), io: S({enum: IO_LEVELS}), ttl_s: I(10, 3600), class: S({enum: CLASSES}), browser_reuse: {type: 'boolean'}, max_browsers: I(1, 4)}, ['priority', 'purpose'])},
  lease_renew: {auth: 'project', mutation: true, desc: 'Extend an own lease ttl (granted, queued-wait or yield_requested leases)', input: obj({id: leaseId, ttl_s: I(10, 3600)}, ['id'])},
  lease_release: {auth: 'project', mutation: true, desc: 'Release an own lease or cancel a queued request (idempotent); promotes queued requests that now fit', input: obj({id: leaseId}, ['id'])},
  lease_list: {auth: 'project', desc: 'Own leases and fleet-wide lease totals (counts and reserved resources only)', input: obj()},
  lease_admit: {auth: 'project', desc: 'Advisory pre-flight: may this priority start heavy work now? Not ok while a P0/P1 lease of another project is active and the caller is P3+ heavy',
    input: obj({priority: prio, heavy: {type: 'boolean'}, class: S({enum: CLASSES})}, ['priority'])},
  browser_hold: {auth: 'any', desc: 'Read-only: is browser-test automation globally held (default ON until released by the owner)?', input: obj()},
  browser_hold_set: {auth: 'owner', mutation: true, desc: 'Owner-only: turn the global browser-test hold on or off, with a reason. While on, every class:browser lease request/admit is denied (reason browser_hold), P0 included.',
    input: obj({on: {type: 'boolean'}, reason: S({maxLength: 200})}, ['on', 'reason'])},
  browser_hold_exempt_set: {auth: 'owner', mutation: true, desc: 'Owner-only: exempt one project from the global browser hold (on:true, expiring after ttl_s, default 24 h, max 7 d) or remove its exemption (on:false). Switching the hold on, or an authentication-breaker trip, revokes every exemption. Refused while the breaker is open.',
    input: obj({project: S({maxLength: 40, pattern: '^[a-z][a-z0-9-]{0,39}$'}), on: {type: 'boolean'}, reason: S({maxLength: 200}), ttl_s: I(60, EXEMPT_TTL_MAX_S)}, ['project', 'on', 'reason'])},
}

// ---- helpers ----
const err = (code, msg) => coded(code, msg)
const row = (db, sql, ...a) => db.prepare(sql).get(...a)
const rows = (db, sql, ...a) => db.prepare(sql).all(...a)
function savepointTx(db, fn) {
  if (db.isTransaction) {
    db.exec('SAVEPOINT mrlease')
    try { const r = fn(); db.exec('RELEASE mrlease'); return r } catch (e) { db.exec('ROLLBACK TO mrlease'); db.exec('RELEASE mrlease'); throw e }
  }
  db.exec('BEGIN IMMEDIATE')
  try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
}
const int = (v, lo, hi, what) => { if (!Number.isSafeInteger(v) || v < lo || v > hi) throw err('E_INVALID', what + ' out of range'); return v }
const out = r => r && ({...r, heavy: !!r.heavy, ...(r.browser_reuse == null ? {} : {browser_reuse: !!r.browser_reuse})})
const get = (db, id) => out(row(db, 'SELECT * FROM leases WHERE id=?', id))
const projRe = /^[a-z][a-z0-9-]{0,39}$/, labelRe = /^[a-zA-Z0-9_-]{1,64}$/
const note = (to_project, kind, lease_id, reason) => ({to_project, kind, lease_id, reason})   // generic by construction: no paths or purposes

export function isHeavy(o) { return o.cpu_pct >= HEAVY.cpu_pct || o.mem_mib >= HEAVY.mem_mib || o.disk_mib >= HEAVY.disk_mib || o.io === 'high' }

// Coordinator memory floor (owner): lease admission on the coordinator keeps this much RAM free, in place of the 70%/90% ceilings.
// A new heavy lease that would leave less is refused. Config (leases.min_free_mib) may set another value, never below the lower bound.
// A sample without min_free_mib (worker role) keeps the fraction-based reserve. Existing leases are never revoked.
export const MIN_FREE_MIB = 2048, MIN_FREE_FLOOR_MIB = 1024
export const minFreeMib = v => Number.isFinite(v) ? Math.max(MIN_FREE_FLOOR_MIB, Math.ceil(v)) : MIN_FREE_MIB
const belowFloor = (cap, memMib) => cap.min_free_mib != null && cap.mem_free_mib != null && cap.mem_free_mib - memMib < cap.min_free_mib

// Normalise a hardware sample. Anything not a finite measured number is null (unknown), never zero or "plenty".
export function capacityOf(sample) {
  const fin = v => Number.isFinite(v) && v >= 0 ? v : null
  const s = sample && typeof sample === 'object' ? sample : {}
  const total = fin(s.mem_total_bytes), free = fin(s.mem_free_bytes), load = fin(s.cpu_load), disk = fin(s.disk_free_mib)
  return {
    mem_total_mib: total == null ? null : Math.floor(total / 1048576), mem_free_mib: free == null ? null : Math.floor(free / 1048576),
    cpu_idle_pct: load == null || load > 1 ? null : (1 - load) * 100, disk_free_mib: disk == null ? null : Math.floor(disk),
    reserve_fraction: fin(s.reserve_fraction) != null && s.reserve_fraction < 1 ? Math.max(RESERVE_FRACTION, s.reserve_fraction) : RESERVE_FRACTION,
    min_free_mib: s.min_free_mib == null ? null : minFreeMib(s.min_free_mib),
  }
}
const usedBy = (db, skipIds = []) => {
  const r = row(db, `SELECT COALESCE(SUM(cpu_pct),0) cpu, COALESCE(SUM(mem_mib),0) mem, COALESCE(SUM(disk_mib),0) disk, COUNT(*) n FROM leases WHERE state IN ${LIVE}`)
  for (const id of skipIds) { const l = row(db, 'SELECT cpu_pct, mem_mib, disk_mib FROM leases WHERE id=?', id); r.cpu -= l.cpu_pct; r.mem -= l.mem_mib; r.disk -= l.disk_mib }
  return r
}

// Admission check. reasons[] empty => fits. 'telemetry_unknown' means a needed measurement is missing (never treated as free).
// Reservations (sum of live leases + reserve <= measured total) and measured free (request + reserve <= free) must both hold:
// reservations are never counted twice because only the single new request is compared against measured free.
export function fit(cap, used, req) {
  const reasons = []
  if (cap.mem_total_mib == null || cap.mem_free_mib == null) reasons.push('telemetry_unknown')
  if (req.heavy && cap.cpu_idle_pct == null) reasons.push('telemetry_unknown')
  if (req.disk_mib > 0 && req.heavy && cap.disk_free_mib == null) reasons.push('telemetry_unknown')
  if (reasons.length) return {reasons: [...new Set(reasons)], unknown: true, exceeds: false}
  let exceeds = false
  if (req.heavy && belowFloor(cap, req.mem_mib)) reasons.push('memory_floor')
  const reserve = cap.min_free_mib ?? reserveFor(cap.mem_total_mib, cap.reserve_fraction)
  if (req.mem_mib + reserve > cap.mem_total_mib || req.cpu_pct > 100 || (cap.disk_free_mib != null && req.disk_mib > cap.disk_free_mib)) exceeds = true
  if (used.mem + req.mem_mib + reserve > cap.mem_total_mib || req.mem_mib + reserve > cap.mem_free_mib) reasons.push('insufficient_memory')
  if (used.cpu + req.cpu_pct > 100 || (cap.cpu_idle_pct != null && req.cpu_pct > cap.cpu_idle_pct)) reasons.push('insufficient_cpu')
  if (req.disk_mib > 0 && cap.disk_free_mib != null && used.disk + req.disk_mib > cap.disk_free_mib) reasons.push('insufficient_disk')
  return {reasons, unknown: false, exceeds}
}

// ---- browser hold / scheduling ----
const hasTable = (db, n) => { try { return !!row(db, "SELECT 1 x FROM sqlite_master WHERE type='table' AND name=?", n) } catch { return false } }
const hasCol = (db, table, col) => { try { return rows(db, `PRAGMA table_info(${table})`).some(c => c.name === col) } catch { return false } }
const hasV4 = db => hasTable(db, 'browser_hold') && hasCol(db, 'leases', 'class')
// Fail safe: missing table, missing row or any read error => hold ON (BROWSER_HOLD_DEFAULT when the table is simply absent).
export function browserHold(db) {
  try {
    if (!hasTable(db, 'browser_hold')) return {on: BROWSER_HOLD_DEFAULT, reason: 'browser_hold_table_missing', by: null, t: null, source: 'default'}
    const r = row(db, 'SELECT hold, reason, by, t FROM browser_hold WHERE id=1')
    if (!r) return {on: BROWSER_HOLD_DEFAULT, reason: 'browser_hold_row_missing', by: null, t: null, source: 'default'}
    return {on: !!r.hold, reason: r.reason, by: r.by, t: r.t, source: 'table'}
  } catch { return {on: true, reason: 'browser_hold_unreadable', by: null, t: null, source: 'default'} }
}
// Unexpired exemptions. Missing table or any error => [] (no exemption: the hold applies).
export function browserExemptions(db, now) {
  try {
    if (!hasTable(db, 'browser_hold_exempt') || !Number.isSafeInteger(now)) return []
    return rows(db, 'SELECT project, reason, by, t, expires FROM browser_hold_exempt WHERE expires>? ORDER BY project', now)
  } catch { return [] }
}
// Is browser work held for this project? Global hold off => not held. Hold on => held unless the project has an unexpired exemption.
export function browserHeldFor(db, project, now) {
  if (!browserHold(db).on) return false
  if (!project || !projRe.test(project)) return true
  return !browserExemptions(db, now).some(e => e.project === project)
}
export function setBrowserExemption(db, {project, on, reason, ttl_s, by, now}) {
  if (!projRe.test(project || '')) throw err('E_INVALID', 'invalid project')
  if (typeof on !== 'boolean') throw err('E_INVALID', 'on must be boolean')
  if (typeof reason !== 'string' || !reason || reason.length > 200) throw err('E_INVALID', 'invalid reason')
  if (typeof by !== 'string' || !by || by.length > 64) throw err('E_INVALID', 'invalid by')
  int(now, 0, 1e12, 'now')
  const ttl = int(ttl_s ?? EXEMPT_TTL_DEFAULT_S, 60, EXEMPT_TTL_MAX_S, 'ttl_s')
  if (!hasTable(db, 'browser_hold_exempt')) throw err('E_UNAVAILABLE', 'browser_hold_exempt table missing: apply MIGRATION_SQL_V5')
  return savepointTx(db, () => {
    if (on) db.prepare('INSERT INTO browser_hold_exempt(project,reason,by,t,expires) VALUES(?,?,?,?,?) ON CONFLICT(project) DO UPDATE SET reason=excluded.reason, by=excluded.by, t=excluded.t, expires=excluded.expires').run(project, reason, by, now, now + ttl)
    else db.prepare('DELETE FROM browser_hold_exempt WHERE project=?').run(project)
    return {project, exempt: on, expires: on ? now + ttl : null, hold: browserHold(db), exemptions: browserExemptions(db, now)}
  })
}
// Live browser leases are NOT killed or revoked when the hold is switched on (advisory); they are reported so the owner can stop them.
export function setBrowserHold(db, {on, reason, by, now}) {
  if (typeof on !== 'boolean') throw err('E_INVALID', 'on must be boolean')
  if (typeof reason !== 'string' || !reason || reason.length > 200) throw err('E_INVALID', 'invalid reason')
  if (typeof by !== 'string' || !by || by.length > 64) throw err('E_INVALID', 'invalid by')
  int(now, 0, 1e12, 'now')
  if (!hasTable(db, 'browser_hold')) throw err('E_UNAVAILABLE', 'browser_hold table missing: apply MIGRATION_SQL_V4')
  return savepointTx(db, () => {
    db.prepare('INSERT INTO browser_hold(id,hold,reason,by,t) VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET hold=excluded.hold, reason=excluded.reason, by=excluded.by, t=excluded.t').run(on ? 1 : 0, reason, by, now)
    // Switching (or re-asserting) the hold on revokes every exemption: a breaker trip or an owner re-hold leaves no project exempt.
    const revoked = on && hasTable(db, 'browser_hold_exempt') ? rows(db, 'SELECT project FROM browser_hold_exempt ORDER BY project').map(r => r.project) : []
    if (revoked.length) db.exec('DELETE FROM browser_hold_exempt')
    const live = hasCol(db, 'leases', 'class') ? rows(db, `SELECT id, project FROM leases WHERE class='browser' AND state IN ${LIVE} ORDER BY id`) : []
    return {...browserHold(db), live_browser_leases: live, ...(revoked.length ? {revoked_exemptions: revoked} : {})}
  })
}
const browserPolicy = p => ({...BROWSER_POLICY, ...(p || {})})
const liveBrowserCount = db => row(db, `SELECT COUNT(*) n FROM leases WHERE class='browser' AND state IN ${LIVE}`).n

// ---- observation layer ----
const hasObs = db => { try { return !!row(db, "SELECT 1 x FROM sqlite_master WHERE type='table' AND name='observations'") } catch { return false } }
// Best-effort and read-only w.r.t. decisions: never throws, never changes a result. No-op if the observations table is absent.
function observe(db, o) {
  try {
    if (!hasObs(db)) return
    const cap = capacityOf(o.sample)
    if (hasCol(db, 'observations', 'class')) {
      db.prepare('INSERT INTO observations(t,kind,project,priority,heavy,decision,would_block,blocking_lease,reason,measured_mem_free,measured_cpu_idle,class) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(o.t, o.kind, o.project ?? null, o.priority, o.heavy ? 1 : 0, o.decision, o.would_block ? 1 : 0, o.blocking_lease ?? null, o.reason ?? null, cap.mem_free_mib, cap.cpu_idle_pct, o.class === 'browser' ? 'browser' : 'general')
      return
    }
    db.prepare('INSERT INTO observations(t,kind,project,priority,heavy,decision,would_block,blocking_lease,reason,measured_mem_free,measured_cpu_idle) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(o.t, o.kind, o.project ?? null, o.priority, o.heavy ? 1 : 0, o.decision, o.would_block ? 1 : 0, o.blocking_lease ?? null, o.reason ?? null, cap.mem_free_mib, cap.cpu_idle_pct)
  } catch { /* observation must never affect admission */ }
}

// Evidence summary for the enforcement decision. Read-only; never changes ENFORCEMENT (a human/code change does that).
// Unknown telemetry = memory free unmeasured, or a heavy decision with cpu idle unmeasured. A GRANT on unknown telemetry
// (e.g. admit ok:true with no hardware sample) disqualifies readiness: enforcement must never rest on a guessed grant.
export function observeReport(db, {since = 0, minObservations = READY.min_observations, minSpanS = READY.min_span_s,
  maxWouldBlockRate = READY.max_would_block_rate, fpWindowS = READY.false_positive_window_s} = {}) {
  if (!hasObs(db)) return {available: false, enforcement_ready: false, reasons: ['observations_table_missing'], enforced: ENFORCEMENT, mode: MODE}
  const all = rows(db, 'SELECT * FROM observations WHERE t>=? ORDER BY t, id', since)
  const total = all.length, span = total ? all[total - 1].t - all[0].t : 0
  const prioOf = id => (id == null ? null : row(db, 'SELECT priority FROM leases WHERE id=?', id)?.priority ?? null)
  const unknown = o => o.measured_mem_free == null || (o.heavy && o.measured_cpu_idle == null)
  const isGrant = o => o.decision === 'granted' || o.decision === 'ok'
  const pairs = {}, fps = []
  let wouldBlock = 0
  for (const o of all) {
    if (!o.would_block) continue
    wouldBlock++
    const bp = prioOf(o.blocking_lease), k = 'P' + o.priority + '<-' + (bp == null ? 'none' : 'P' + bp)
    pairs[k] = (pairs[k] || 0) + 1
    if (o.blocking_lease != null) {
      const l = row(db, 'SELECT state, ended FROM leases WHERE id=?', o.blocking_lease)
      if (l && l.ended != null && l.state !== 'active' && l.state !== 'yield_requested' && l.ended >= o.t && l.ended - o.t <= fpWindowS)
        fps.push({observation: o.id, t: o.t, project: o.project, priority: o.priority, blocking_lease: o.blocking_lease, released_after_s: l.ended - o.t})
    }
  }
  const unk = all.filter(unknown), unkGrants = unk.filter(isGrant)
  const rate = total ? wouldBlock / total : 0
  const reasons = []
  if (total < minObservations) reasons.push('insufficient_observations')
  if (span < minSpanS) reasons.push('insufficient_span')
  if (unkGrants.length) reasons.push('grants_on_unknown_telemetry')
  if (rate >= maxWouldBlockRate) reasons.push('would_block_rate_too_high')
  return {available: true, since, mode: MODE, enforced: ENFORCEMENT, total, span_s: span, would_block: wouldBlock, would_block_rate: rate,
    would_block_by_priority: pairs, false_positive_candidates: fps,
    unknown_telemetry: {decisions: unk.length, grants: unkGrants.length},
    thresholds: {minObservations, minSpanS, maxWouldBlockRate, fpWindowS}, enforcement_ready: reasons.length === 0, reasons}
}

// Retention: delete finished lease rows and observation rows older than keep_s. Live/queued leases are never touched.
export function prune(db, {now, keep_s = 7 * 86400} = {}) {
  int(now, 0, 1e12, 'now'); int(keep_s, 0, 1e9, 'keep_s')
  const cut = now - keep_s
  return savepointTx(db, () => {
    const leases = Number(db.prepare("DELETE FROM leases WHERE state IN ('released','expired','reclaimed','cancelled') AND ended IS NOT NULL AND ended<?").run(cut).changes)
    const observations = hasObs(db) ? Number(db.prepare('DELETE FROM observations WHERE t<?').run(cut).changes) : 0
    return {leases, observations}
  })
}

// ---- lifecycle ----
// Reclaim: ttl-expired live leases, queued requests that waited past their ttl, and leases (live or queued) whose owning
// session ended or has a heartbeat older than 2x grace. sessions = [{project, id, seen, ended?}]; omit to skip crash reclaim.
export function expire(db, now, {sessions, graceS = GRACE_S} = {}) {
  return savepointTx(db, () => {
    const res = {expired: [], reclaimed: [], cancelled: []}
    const by = new Map((sessions || []).map(s => [s.project + '\0' + s.id, s]))
    for (const r of rows(db, `SELECT * FROM leases WHERE state IN ('active','yield_requested','queued') ORDER BY id`)) {
      const live = r.state !== 'queued'
      let state = null, reason = null
      if (sessions && r.session) {
        const s = by.get(r.project + '\0' + r.session)
        if (s?.ended || (s && now - s.seen > 2 * graceS) || (!s && now - (r.renewed ?? r.created) > 2 * graceS)) { state = 'reclaimed'; reason = 'owner_session_stale' }
      }
      if (!state && r.expires <= now) { state = 'expired'; reason = live ? 'ttl' : 'queue_wait_ttl' }
      if (!state) continue
      db.prepare('UPDATE leases SET state=?, ended=?, end_reason=? WHERE id=?').run(state, state === 'expired' ? r.expires : now, reason, r.id)
      ;(state === 'expired' ? (live ? res.expired : res.cancelled) : res.reclaimed).push({id: r.id, project: r.project})
    }
    return res
  })
}

// Grant queued requests in strict priority then FIFO order. Stops at the first that does not fit (no starvation of big P0 by small P5).
export function promote(db, now, sample, policy) {
  return savepointTx(db, () => {
    const cap = capacityOf(sample), granted = [], notifications = [], pol = browserPolicy(policy)
    const v4 = hasV4(db)
    for (const q of rows(db, "SELECT * FROM leases WHERE state='queued' ORDER BY priority, created, id")) {
      if (q.class === 'browser' && (!v4 || browserHeldFor(db, q.project, now) || liveBrowserCount(db) >= pol.max_browser_leases)) continue   // held / slot busy: skip without starving non-browser work
      const f = fit(cap, usedBy(db), {...q, heavy: !!q.heavy})
      if (f.reasons.length) break
      db.prepare("UPDATE leases SET state='active', granted=?, expires=? WHERE id=?").run(now, now + q.ttl_s, q.id)
      granted.push(q.id); notifications.push(note(q.project, 'granted', q.id, 'capacity_available'))
    }
    return {granted, notifications}
  })
}

// One maintenance pass: expire/reclaim then promote. Callers (handlers, daemon timer) run this; every op does so implicitly.
export function tick(db, {now, sample, sessions, graceS, policy}) {
  return savepointTx(db, () => {
    const e = expire(db, now, {sessions, graceS}), p = promote(db, now, sample, policy)
    return {...e, promoted: p.granted, notifications: p.notifications}
  })
}

export function request(db, o) {
  const project = o.project, now = int(o.now, 0, 1e12, 'now')
  if (!projRe.test(project || '')) throw err('E_INVALID', 'invalid project')
  if (o.session != null && !labelRe.test(o.session)) throw err('E_INVALID', 'invalid session')
  const priority = int(o.priority, 0, 5, 'priority')
  if (typeof o.purpose !== 'string' || !o.purpose || o.purpose.length > 128) throw err('E_INVALID', 'invalid purpose')
  const req = {cpu_pct: int(o.cpu_pct ?? 0, 0, 100, 'cpu_pct'), mem_mib: int(o.mem_mib ?? 0, 0, 1048576, 'mem_mib'), disk_mib: int(o.disk_mib ?? 0, 0, 1e7, 'disk_mib'), io: o.io ?? 'low'}
  if (!IO_LEVELS.includes(req.io)) throw err('E_INVALID', 'invalid io')
  const ttl = int(o.ttl_s ?? 300, 10, 3600, 'ttl_s')
  req.heavy = isHeavy(req)
  const cls = o.class ?? 'general'
  if (!CLASSES.includes(cls)) throw err('E_INVALID', 'invalid class')
  const pol = browserPolicy(o.policy), isBrowser = cls === 'browser'
  const done = (decision, reasons, extra = {}) => ({ok: decision !== 'denied', decision, reasons, mode: MODE, enforced: ENFORCEMENT, notifications: [], ...extra})
  return savepointTx(db, () => {
    const r = decide()
    observe(db, {t: now, kind: 'request', project, priority, heavy: req.heavy, decision: r.decision, would_block: r.decision !== 'granted', blocking_lease: null,
      reason: r.reasons.length ? r.reasons.join(',') : 'ok', sample: o.sample, class: cls})
    return r
  })
  function decide() {
    const t = tick(db, {now, sample: o.sample, sessions: o.sessions, graceS: o.graceS, policy: o.policy})
    const notifications = [...t.notifications]
    let browserBlocked = false
    if (isBrowser) {
      // Order matters: the hold wins over everything (P0 included), then declaration checks, then fresh-profile policy, then concurrency.
      if (!hasV4(db)) return done('denied', [browserHold(db).on ? 'browser_hold' : 'browser_schema_missing'], {notifications})
      if (browserHeldFor(db, project, now)) return done('denied', ['browser_hold'], {notifications})
      if (typeof o.browser_reuse !== 'boolean') throw err('E_INVALID', 'browser_reuse must be declared (true|false)')
      int(o.max_browsers, 1, 4, 'max_browsers')
      if ((o.browser_reuse === false || o.max_browsers > 1) && pol.allow_fresh_profiles !== true) return done('denied', ['fresh_profile_per_test_disallowed'], {notifications})
      browserBlocked = liveBrowserCount(db) >= int(pol.max_browser_leases, 0, 64, 'max_browser_leases')
    } else if (o.browser_reuse != null || o.max_browsers != null) throw err('E_INVALID', 'browser_reuse/max_browsers require class browser')
    const cap = capacityOf(o.sample)
    const f = fit(cap, usedBy(db), req)
    if (f.unknown) return done('denied', f.reasons, {notifications})                 // unknown telemetry is NOT free capacity
    if (f.exceeds) return done('denied', ['exceeds_capacity'], {notifications})
    if (f.reasons.includes('memory_floor')) return done('denied', ['memory_floor'], {notifications})   // refused, not queued, at every priority
    // Browser requests wait behind everything queued ahead; general requests ignore queued browser leases (those wait on the browser slot, not on resources).
    const ahead = row(db, `SELECT COUNT(*) n FROM leases WHERE state='queued' AND priority<=?${isBrowser || !hasV4(db) ? '' : " AND class<>'browser'"}`, priority).n
    const reasons = [...f.reasons]
    if (browserBlocked) reasons.push('browser_concurrency')
    if (!reasons.length && ahead) reasons.push('queue_ahead')
    const insert = (state, exp) => {
      const r = db.prepare('INSERT INTO leases(project,session,priority,purpose,cpu_pct,mem_mib,disk_mib,io,heavy,ttl_s,state,created,granted,renewed,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(project, o.session ?? null, priority, o.purpose, req.cpu_pct, req.mem_mib, req.disk_mib, req.io, req.heavy ? 1 : 0, ttl, state, now, state === 'active' ? now : null, now, exp)
      const id = Number(r.lastInsertRowid)
      if (isBrowser) db.prepare("UPDATE leases SET class='browser', browser_reuse=?, max_browsers=? WHERE id=?").run(o.browser_reuse ? 1 : 0, o.max_browsers, id)
      return get(db, id)
    }
    if (!reasons.length) return done('granted', [], {lease: insert('active', now + ttl), notifications})
    if (row(db, "SELECT COUNT(*) n FROM leases WHERE state='queued' AND project=?", project).n >= MAX_QUEUED_PER_PROJECT) return done('denied', ['queue_full'], {notifications})
    const lease = insert('queued', now + ttl)
    // Advisory yield: mark the fewest/lowest-priority/newest strictly-lower leases whose release would let this request fit.
    // No yield is requested for a browser-slot wait: yielding unrelated leases cannot free the browser slot.
    const cand = browserBlocked ? [] : rows(db, `SELECT * FROM leases WHERE state IN ${LIVE} AND priority>? ORDER BY priority DESC, created DESC, id DESC`, priority)
    const chosen = []
    const free = {cpu: 0, mem: 0, disk: 0}
    let ok = false
    for (const c of cand) {
      chosen.push(c); free.cpu += c.cpu_pct; free.mem += c.mem_mib; free.disk += c.disk_mib
      const u = usedBy(db)
      if (!fit(cap, {cpu: u.cpu - free.cpu, mem: u.mem - free.mem, disk: u.disk - free.disk}, req).reasons.length) { ok = true; break }
    }
    if (ok) for (const c of chosen) {
      if (c.state === 'yield_requested') continue
      db.prepare("UPDATE leases SET state='yield_requested' WHERE id=?").run(c.id)
      notifications.push(note(c.project, 'yield', c.id, 'higher_priority_work_pending'))
    }
    return done('queued', reasons, {lease, position: row(db, "SELECT COUNT(*) n FROM leases WHERE state='queued' AND (priority<? OR (priority=? AND id<=?))", priority, priority, lease.id).n, notifications})
  }
}

function owned(db, project, id) {
  const r = get(db, int(id, 1, 1e12, 'id'))
  if (!r || r.project !== project) throw err('E_NOT_FOUND', 'lease not found')   // identical for missing and foreign: no id-enumeration oracle
  return r
}
export function renew(db, o) {
  const now = int(o.now, 0, 1e12, 'now')
  return savepointTx(db, () => {
    const t = tick(db, {now, sample: o.sample, sessions: o.sessions, graceS: o.graceS, policy: o.policy})
    const r = owned(db, o.project, o.id)
    if (!['active', 'yield_requested', 'queued'].includes(r.state)) return {ok: false, state: r.state, mode: MODE, notifications: t.notifications}
    const ttl = int(o.ttl_s ?? r.ttl_s, 10, 3600, 'ttl_s')
    db.prepare('UPDATE leases SET ttl_s=?, renewed=?, expires=? WHERE id=?').run(ttl, now, now + ttl, r.id)
    return {ok: true, state: r.state, lease: get(db, r.id), mode: MODE, notifications: t.notifications}
  })
}
export function release(db, o) {
  const now = int(o.now, 0, 1e12, 'now')
  return savepointTx(db, () => {
    const r = owned(db, o.project, o.id)
    if (['active', 'yield_requested', 'queued'].includes(r.state)) db.prepare("UPDATE leases SET state='released', ended=?, end_reason='released' WHERE id=?").run(now, r.id)
    const t = tick(db, {now, sample: o.sample, sessions: o.sessions, graceS: o.graceS, policy: o.policy})   // idempotent: a second release only re-ticks
    return {ok: true, state: get(db, r.id).state, promoted: t.promoted, notifications: t.notifications, mode: MODE}
  })
}
export function list(db, o) {
  const t = tick(db, {now: int(o.now, 0, 1e12, 'now'), sample: o.sample, sessions: o.sessions, graceS: o.graceS, policy: o.policy})
  const tot = rows(db, `SELECT state, COUNT(*) n, COALESCE(SUM(cpu_pct),0) cpu_pct, COALESCE(SUM(mem_mib),0) mem_mib, COALESCE(SUM(disk_mib),0) disk_mib FROM leases WHERE state IN ('active','yield_requested','queued') GROUP BY state`)
  return {mode: MODE, enforced: ENFORCEMENT, reserve_mib: RESERVE_MIB, reserve_fraction: RESERVE_FRACTION, effective_reserve_fraction: capacityOf(o.sample).min_free_mib == null ? capacityOf(o.sample).reserve_fraction : null, min_free_mib: capacityOf(o.sample).min_free_mib,
    leases: rows(db, "SELECT * FROM leases WHERE project=? AND state IN ('active','yield_requested','queued') ORDER BY id", o.project).map(out),
    totals: Object.fromEntries(tot.map(r => [r.state, {n: r.n, cpu_pct: r.cpu_pct, mem_mib: r.mem_mib, disk_mib: r.disk_mib}])), notifications: t.notifications}
}
// What other repos consult before heavy work. Advisory only. A P0/P1 lease of ANOTHER project blocks P3+ heavy callers.
// Optional now/sample are used only to record an observation (wall clock if now omitted); they never affect the answer.
// class:'browser' is refused with reason 'browser_hold' while the global browser hold is on, whatever the priority.
export function admit(db, {project, priority, heavy, now, sample, class: cls = 'general'}) {
  if (!CLASSES.includes(cls)) throw err('E_INVALID', 'invalid class')
  const r = admitDecision(db, {project, priority, heavy, cls, sample, now: Number.isSafeInteger(now) ? now : Math.floor(Date.now() / 1000)})
  observe(db, {t: Number.isSafeInteger(now) ? now : Math.floor(Date.now() / 1000), kind: 'admit', project, priority, heavy: !!heavy, decision: r.ok ? 'ok' : 'blocked',
    would_block: !r.ok, blocking_lease: r.blocking_lease?.id, reason: r.reason, sample, class: cls})
  return r
}
function admitDecision(db, {project, priority, heavy, cls, sample, now}) {
  int(priority, 0, 5, 'priority')
  if (cls === 'browser' && browserHeldFor(db, project, now)) return {ok: false, reason: 'browser_hold', blocking_lease: null, mode: MODE, enforced: ENFORCEMENT}
  if (heavy && belowFloor(capacityOf(sample), 0)) return {ok: false, reason: 'memory_floor', blocking_lease: null, mode: MODE, enforced: ENFORCEMENT}
  if (!heavy || priority < 3) return {ok: true, reason: 'ok', blocking_lease: null, mode: MODE, enforced: ENFORCEMENT}
  const b = row(db, `SELECT id, project, priority FROM leases WHERE state IN ${LIVE} AND priority<=1 AND project<>? ORDER BY priority, id LIMIT 1`, project || '')
  return b ? {ok: false, reason: 'higher_priority_lease_active', blocking_lease: {id: b.id, project: b.project, priority: b.priority}, mode: MODE, enforced: ENFORCEMENT}
    : {ok: true, reason: 'ok', blocking_lease: null, mode: MODE, enforced: ENFORCEMENT}
}

// ---- handlers ----
// hw: () => sample (e.g. () => hardwareSampler().sample(), optionally merged with {disk_free_mib}). now: () => seconds.
// policy: {max_browser_leases = 1, allow_fresh_profiles = false}
export function createHandlers({db, now, tx, hw, policy}) {
  const T = tx || (fn => savepointTx(db, fn))
  const sample = () => { try { return hw ? hw(now()) : null } catch { return null } }
  const sessions = () => {   // live session heartbeats from the sessions table; null (skip crash reclaim) if unreadable
    // sessions_eff (daemon view) honours a session's declared heartbeat ttl; a bare database falls back to the raw table.
    try { return rows(db, 'SELECT project, id, seen, ended FROM sessions_eff') } catch {}
    try { return rows(db, 'SELECT project, id, seen, ended FROM sessions') } catch { return null }
  }
  const base = () => ({now: now(), sample: sample(), sessions: sessions() ?? undefined, policy})
  return {
    lease_request: (ctx, a) => T(() => request(db, {...a, ...base(), project: ctx.project})),
    lease_renew: (ctx, a) => T(() => renew(db, {...a, ...base(), project: ctx.project})),
    lease_release: (ctx, a) => T(() => release(db, {...a, ...base(), project: ctx.project})),
    lease_list: ctx => T(() => list(db, {...base(), project: ctx.project})),
    lease_admit: (ctx, a) => T(() => { const b = base(); tick(db, b); return admit(db, {project: ctx.project, priority: a.priority, heavy: a.heavy === true, class: a.class, now: b.now, sample: b.sample}) }),
    // Read-only. `on` is the global hold; `exemptions` lists unexpired per-project exemptions; `held_for_caller` answers for the calling project.
    browser_hold: ctx => { const t = now(); return {...browserHold(db), exemptions: browserExemptions(db, t).map(e => ({project: e.project, expires: e.expires})), ...(ctx?.project ? {held_for_caller: browserHeldFor(db, ctx.project, t)} : {})} },
    browser_hold_set: (ctx, a) => T(() => setBrowserHold(db, {on: a.on, reason: a.reason, by: ctx?.project || 'owner', now: now()})),
    browser_hold_exempt_set: (ctx, a) => T(() => setBrowserExemption(db, {project: a.project, on: a.on, reason: a.reason, ttl_s: a.ttl_s, by: ctx?.project || 'owner', now: now()})),
  }
}
