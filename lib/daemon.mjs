// The single authoritative daemon. Every operation is implemented once here; CLI and MCP are thin clients.
import {createServer, get as httpGet} from 'node:http'
import {readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, statfsSync} from 'node:fs'
import {join, isAbsolute} from 'node:path'
import {execFileSync} from 'node:child_process'
import {randomUUID, createHash} from 'node:crypto'
import {VERSION, PROTOCOL, SCHEMA_VERSION} from './paths.mjs'
import {OPS, LIMITS, mcpEligible} from './ops.mjs'
import {validate, check, coded, ERRORS} from './schema.mjs'
import {hashToken, newToken} from './secrets.mjs'
import {open} from './store.mjs'
import {loadConfig, discovery, writeJsonAtomic} from './config.mjs'
import {discoverProject, within} from './identity.mjs'
import {claudeAdapter, codexAdapter} from './telemetry.mjs'
import * as C from '../council.mjs'
import {hardwareSampler} from './hardware.mjs'
import {admit, defaultPolicy, LEVELS} from './staffing.mjs'
import {buildSamples, summarize} from './productivity.mjs'
import {createWatcher} from './channelwatch.mjs'
import {windowForecast, recordForecast, settleForecasts, accuracy, selfEvaluation} from './forecast.mjs'
import {burnForecast} from './burnrate.mjs'
import {TABLE_SQL as FA_TABLE_SQL, snapshotRow, recordSnapshot, enrichBurn, forecastAccuracy} from './forecastacc.mjs'
import {plan as utilizationPlan} from './utilization.mjs'
import {reconcile, healthReport} from './reconcile.mjs'
import * as orgLib from './orgprop.mjs'
import * as ciLib from './ciusage.mjs'
import * as repoHealthLib from './repohealth.mjs'
import * as blockersLib from './blockers.mjs'
import * as keeperLib from './keeper.mjs'
import * as leasesLib from './leases.mjs'
import * as authLib from './authwatch.mjs'
import * as mrlanLib from './mrlan.mjs'
import {publish, sanitize, utcCompact} from './channel.mjs'
import * as workLib from './workqueue.mjs'
import * as testdepsLib from './testdeps.mjs'
import * as provisionLib from './provision.mjs'
import * as computeLib from './computesched.mjs'
import * as execTelLib from './exectelemetry.mjs'
import * as localRunLib from './localrun.mjs'
import * as assignLib from './assignments.mjs'
import * as decisionsLib from './decisions.mjs'
import * as briefLib from './ownerbrief.mjs'
import {BASIS_FIELDS} from './basis.mjs'
import {resolveTier, normalizeTiers, TIER_WQ_FLOOR, BASIS_LIMIT_STRICT, tierPatternHealth, tierHealthView, tierHealthMarkdown} from './tiers.mjs'
import {staleClients, staleMarkdown} from './clientver.mjs'
import {makeViewer, loadSecret, redactCouncil, redactLegislature, LEVELS as DISCLOSURE_LEVELS} from './compartments.mjs'
import {createLegislature, constitutionalReview} from './legislature.mjs'
import * as resLib from './legresources.mjs'
import {concurrencyAdvice, observedPphPerAgent} from './concurrency.mjs'
import {opsMetrics} from './opsmetrics.mjs'
import {pacing as pacingPlan} from './pacing.mjs'
import {schedule, report as briefingReport, newScheduleState, DEFAULT_PROMO_EVENTS} from './briefing.mjs'

const WIN_LEN = {five_hour: 18000, seven_day: 604800}
const WINDOWS = Object.keys(WIN_LEN)
const FORECAST_EVERY_S = 300
// A keeper (enrollment service) is identified by what it says about itself; this can only ever reduce a caller's standing.
const isKeeperId = s => typeof s === 'string' && s.startsWith('keeper-')
const isKeeperCall = (op, a) => ['register', 'heartbeat', 'deregister'].includes(op) && (a?.kind === 'keeper' || a?.client === 'keeper' || isKeeperId(a?.session))

export function makeClock(paths, env = process.env) {
  if (paths.sandbox && env.MR_TEST_CLOCK_FILE) return () => Math.floor(Number(readFileSync(env.MR_TEST_CLOCK_FILE, 'utf8')))
  if (paths.sandbox && env.MR_TEST_SPEED) {
    const t0 = Date.now(), s = Number(env.MR_TEST_SPEED)
    return () => Math.floor((t0 + (Date.now() - t0) * s) / 1000)
  }
  return () => Math.floor(Date.now() / 1000)
}

// Provider exhaustion/recovery state machine (pure, deterministic, no model calls).
// unknown|available -> exhausted (a CURRENT window at/over the threshold, or the provider status says limited)
// exhausted -> recovering (a stored reset time has passed, or a CURRENT reading shows used dropped below the threshold)
// recovering -> available ONLY on a fresh CURRENT reading taken at/after the reset (or the drop) that shows every window under the threshold.
// The clock alone never confirms recovery; stale or unknown telemetry never changes exhausted/recovering and yields 'unknown' otherwise.
export function stepProviderState(prev, snap, t, threshold = 99.5) {
  const cur = prev ?? {state: 'unknown', since: null, evidence: null}
  const ws = Object.entries(snap?.windows ?? {}).map(([win, w]) => ({win, ...w}))
  const fresh = ws.filter(w => w.state === 'current' && Number.isFinite(w.used))
  const limited = /limited|rate.?limit|exhaust/i.test(String(snap?.status ?? ''))
  const over = fresh.filter(w => w.used >= threshold)
  const to = (state, evidence) => ({state, since: t, evidence, min_at: undefined})
  const confirms = (minAt, need) => fresh.length > 0 && !ws.some(w => w.state === 'stale') && fresh.every(w => w.used < threshold && w.at >= minAt) &&
    need.every(n => fresh.some(w => w.win === n)) && !limited
  if (cur.state === 'exhausted') {
    const ev = cur.evidence ?? {}
    const resets = (ev.windows ?? []).map(w => w.reset).filter(Number.isFinite)
    if (resets.length && resets.every(r => t >= r)) return {...to('recovering', {reason: 'reset_passed', windows: ev.windows}), min_at: Math.max(...resets)}
    if (fresh.length && !over.length && !limited) return {...to('recovering', {reason: 'used_dropped', windows: fresh.map(w => ({window: w.win, used: w.used, at: w.at}))}), min_at: Math.max(...fresh.map(w => w.at))}
    return cur
  }
  if (over.length || (limited && cur.state !== 'recovering')) {
    if (cur.state === 'exhausted') return cur
    return to('exhausted', {reason: over.length ? 'usage_at_limit' : 'provider_status_limited', status: limited ? snap.status : undefined,
      windows: over.map(w => ({window: w.win, used: w.used, reset: w.reset, at: w.at}))})
  }
  if (cur.state === 'recovering') {
    const need = (cur.evidence?.windows ?? []).map(w => w.window).filter(Boolean)
    if (confirms(cur.min_at ?? 0, need)) return to('available', {reason: 'fresh_reading_confirmed', windows: fresh.map(w => ({window: w.win, used: w.used, at: w.at}))})
    return cur
  }
  if (fresh.length && !ws.some(w => w.state === 'stale') && !limited) {
    return cur.state === 'available' ? cur : to('available', {reason: 'fresh_reading', windows: fresh.map(w => ({window: w.win, used: w.used, at: w.at}))})
  }
  return cur.state === 'unknown' ? cur : to('unknown', {reason: 'telemetry_not_fresh'})
}

const redact = s => String(s).replace(/(Users[\\/])[^\\/]+/gi, '$1<user>')

// opts.authProbe replaces the Windows event-log probe (tests); a sandbox install never runs the real probe.
export function createCore(paths, env = process.env, opts = {}) {
  const cfg = loadConfig(paths)
  const auth = JSON.parse(readFileSync(paths.authFile, 'utf8'))
  const now = makeClock(paths, env)
  const db = open(paths)
  const startedAt = now()
  const runtime = {port: cfg.port}   // the port actually bound; serve() updates it after a fallback
  const adapters = {claude: claudeAdapter(cfg.telemetry.claude || {}, env.MR_HOME_OVERRIDE), codex: codexAdapter(cfg.telemetry.codex || {}, env.MR_HOME_OVERRIDE)}
  const snaps = {}
  const hw = hardwareSampler()
  // Coordination channel (optional): metadata only, bodies are never kept or acted on.
  const watcher = cfg.channel?.dir && existsSync(cfg.channel.dir) ? createWatcher({dir: cfg.channel.dir, cursorFile: join(paths.state, 'channel-cursor.json')}) : null
  const rate = new Map()
  // Small persisted daemon state: utilization hysteresis per pool and the last published report hour.
  const dstateFile = join(paths.state, 'daemon-state.json')
  const dstate = (() => { try { const s = JSON.parse(readFileSync(dstateFile, 'utf8')); return {utilization: s.utilization ?? {}, pacing: s.pacing ?? {}, report_epoch: s.report_epoch ?? null, provider: s.provider ?? {}, fleet: s.fleet ?? {phases: {}, plan: null}} } catch { return {utilization: {}, pacing: {}, report_epoch: null, provider: {}, fleet: {phases: {}, plan: null}} } })()
  const lastPlan = {}, pendingNotes = [], fleetNotes = []
  const diskFreeMib = () => { try { const s = statfsSync(paths.data); return Math.floor(Number(s.bavail) * Number(s.bsize) / 1048576) } catch { return null } }
  const mrc = mrlanLib.normalizeConfig(cfg)
  // Coordinator memory rule for `mr local-run` (owner): 70% max while workers have room, 90% only when every worker is verifiably full or unavailable.
  // Worker evidence comes from MrLAN worker views; cached 30 s because leases tick often. Any read error keeps the strict 70%.
  let coordCache = {t: -1e12, v: null}
  const coordReserve = () => {
    const t = now()
    if (coordCache.v && t - coordCache.t < 30) return coordCache.v
    let workers = []
    try {
      if (mrc.enabled) workers = Object.keys(mrc.workers).sort().map(n => {
        const v = mrlanLib.workerView(db, cfg, n, t)
        const unavailable = v.availability?.available === false
        // "full" means out of RAM, not merely busy: CPU, slot or disk exhaustion keeps the coordinator at 70%.
        // Our own leases are not subtracted, which overstates room and so errs toward the strict 70%.
        const reserve = v.mem_total == null ? null : Math.max(mrlanLib.RESERVE_MB, mrc.workers[n]?.reserve_mem_mb ?? 0, Math.ceil(v.mem_total * mrlanLib.RESERVE_FRACTION))
        const measured = v.state === 'ok' && reserve != null && v.mem_available != null && v.mem_available <= v.mem_total
        return {verified: unavailable || measured, unavailable, room: measured ? v.mem_available - reserve >= mrlanLib.JOB_BUDGET_MB.smoke : true}
      })
    } catch { workers = [] }
    coordCache = {t, v: leasesLib.coordinatorReserve({role: cfg.role === 'worker' ? 'worker' : 'coordinator', workers})}
    return coordCache.v
  }
  const hwSample = t => ({...hw.sample(t ?? now()), disk_free_mib: diskFreeMib(),
    ...(cfg.role === 'worker' ? {} : {min_free_mib: leasesLib.minFreeMib(cfg.leases?.min_free_mib)})})
  const probe = mrc.enabled && mrc.fleet ? mrlanLib.createProbe({db, cfg, runner: mrlanLib.fleetRunner(mrc.fleet), now}) : null
  let computeSched = null   // compute scheduler (created after the handler table; opts.compute injects exec/freemem for tests)
  let lastWall = Date.now(), lastMono = performance.now()

  const q = (sql, ...a) => db.prepare(sql).all(...a)
  const one = (sql, ...a) => db.prepare(sql).get(...a)
  const run = (sql, ...a) => db.prepare(sql).run(...a)
  // Declared session liveness (docs/LEGISLATURE.md section 2a): a real session's heartbeat may carry ttl_s, recorded as a bounded `until`.
  // The view sessions_eff exposes the effective last-seen (the later of the real heartbeat and until - ttl), so every freshness test shares one definition.
  db.exec('CREATE TABLE IF NOT EXISTS session_live(project TEXT NOT NULL, id TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY(project,id))')
  db.exec('CREATE TABLE IF NOT EXISTS session_client(project TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY(project,id))')   // client version each session reports (clientver.mjs)
  // Recreate the view only when its stored definition differs, and atomically: several processes open one database at once
  // (daemon, CLI cores, tests), and an unguarded DROP + CREATE races ("view sessions_eff already exists") and leaves a window
  // in which another process's queries see no view at all.
  const effSql = `CREATE VIEW sessions_eff AS SELECT s.project,s.id,s.pool,s.worktree,s.client,s.started,max(s.seen, coalesce(l.until,0) - ${LIMITS.sessionTtl}) AS seen,s.ended,s.kind
    FROM sessions s LEFT JOIN session_live l ON l.project=s.project AND l.id=s.id`
  if (one("SELECT sql FROM sqlite_master WHERE type='view' AND name='sessions_eff'")?.sql !== effSql) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (one("SELECT sql FROM sqlite_master WHERE type='view' AND name='sessions_eff'")?.sql !== effSql) { db.exec('DROP VIEW IF EXISTS sessions_eff'); db.exec(effSql) }
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
  }
  let depth = 0
  function tx(fn) {
    if (db.isTransaction) {   // nested (e.g. inside the idempotency savepoint)
      const sp = 'tx' + ++depth
      db.exec('SAVEPOINT ' + sp)
      try { const r = fn(); db.exec('RELEASE ' + sp); return r } catch (e) { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); throw e } finally { depth-- }
    }
    db.exec('BEGIN IMMEDIATE')
    try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
  }
  const audit = (actor, op, rid, detail) => run('INSERT INTO audit(t,actor,op,request_id,detail) VALUES(?,?,?,?,?)', now(), actor, op, rid, JSON.stringify(detail).slice(0, 2000))

  // ---- knowledge compartments (see lib/compartments.mjs) ----
  // Default-deny: a project is visible to other projects only if the owner marked it 'public'. Tables are additive (no schema bump).
  db.exec(`CREATE TABLE IF NOT EXISTS project_disclosure(project TEXT PRIMARY KEY, level TEXT NOT NULL, updated INTEGER);
    CREATE TABLE IF NOT EXISTS org_shared(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, t INTEGER NOT NULL, label TEXT NOT NULL, summary TEXT NOT NULL,
      expires INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', decided INTEGER)`)
  const defaultDisclosure = cfg.compartments?.default_disclosure === 'public' ? 'public' : 'restricted'
  const compSecret = loadSecret(join(paths.state, 'compartment.key'))
  // Classification tiers (owner config only; lib/tiers.mjs). Resolved on demand from the project's id/root/remote, so a project that enrolls later gets its tier at once.
  const tcfg = {classification_tiers: normalizeTiers(cfg)}
  const tierOf = id => { const p = one('SELECT id,root,remote FROM projects WHERE id=?', id); return resolveTier(tcfg, p ?? {id}) }
  // Effective disclosure: strict is always restricted; elevated is public only by an explicit (override-audited) row; standard follows the stored row or the default.
  const effDisclosure = p => {
    const t = resolveTier(tcfg, p), s = one('SELECT level FROM project_disclosure WHERE project=?', p.id)?.level
    return t === 'strict' ? 'restricted' : t === 'elevated' ? (s === 'public' ? 'public' : 'restricted') : (s ?? defaultDisclosure)
  }
  // Every path a hidden project is known by (root plus each session worktree) is handed to the viewer so it can be scrubbed.
  const hiddenProjects = (extra = []) => {
    const wt = new Map()
    for (const r of q('SELECT DISTINCT project,worktree FROM sessions WHERE worktree IS NOT NULL')) (wt.get(r.project) ?? wt.set(r.project, []).get(r.project)).push(r.worktree)
    return [...q('SELECT id,root,remote FROM projects').filter(p => effDisclosure(p) !== 'public').map(p => ({...p, worktrees: wt.get(p.id) ?? []})), ...extra]
  }
  const tierLimitFields = (id, fields) => tierOf(id) === 'strict' ? fields.filter(f => BASIS_LIMIT_STRICT.includes(f)) : fields
  const guardDisclosure = (project, level, override, rid) => {
    if (level !== 'public') return
    const t = tierOf(project)
    check(t !== 'strict', 'disclosure is restricted by the project classification tier', 'E_FORBIDDEN')
    if (t === 'elevated') {
      check(override === true, 'disclosure is restricted by the project classification tier; the owner may pass override_tier', 'E_FORBIDDEN')
      audit('owner', 'tier_override', rid, {project, tier: t, disclosure: level})
    }
  }
  const viewerFor = (self, extra) => makeViewer({secret: compSecret, hidden: hiddenProjects(extra), self})
  const publicViewer = () => viewerFor(null)   // what any unprivileged reader (shared channel) may see
  const setDisclosure = (project, level) => run('INSERT INTO project_disclosure VALUES(?,?,?) ON CONFLICT(project) DO UPDATE SET level=excluded.level,updated=excluded.updated', project, level, now())
  // Per-project authorization of which structured basis fields other projects may see. Default (no row) = nothing.
  const metadataPolicies = () => new Map(q('SELECT project,fields FROM council_metadata_policy').map(r => { let f = []; try { f = JSON.parse(r.fields) } catch {} return [r.project, new Set(tierLimitFields(r.project, Array.isArray(f) ? f : []))] }))
  const COUNCIL_VIEWS = ['council', 'statement', 'propose', 'vote', 'request', 'respond', 'cancel']

  function readTelemetry(pool) {
    const s = adapters[pool].read(now())
    for (const [win, w] of Object.entries(s.windows)) if (w.state !== 'unknown')
      run('INSERT OR IGNORE INTO telemetry VALUES(?,?,?,?,?)', pool, win, w.used, w.at, w.reset)
    return snaps[pool] = s
  }
  function tick() {
    const wall = Date.now(), mono = performance.now()
    const drift = (wall - lastWall) - (mono - lastMono)
    if (Math.abs(drift) > 120000) audit('daemon', 'clock_jump', null, {drift_seconds: Math.round(drift / 1000)})
    lastWall = wall; lastMono = mono
    for (const pool of Object.keys(adapters)) {
      try { readTelemetry(pool); adapters[pool].collect(false, () => readTelemetry(pool)) } catch (e) { snaps[pool] = {windows: {}, ready: false, status: 'error', note: 'adapter failure'} }
      try { if (one('SELECT 1 FROM memberships WHERE pool=? LIMIT 1', pool)) tx(() => council(pool, true)) } catch {}
    }
    run('DELETE FROM idempotency WHERE t<?', now() - 86400)
    if (watcher) watcher.poll()
    // Deterministic maintenance below: no model calls, each step isolated so one failure never blocks the rest.
    const guarded = (name, fn) => { try { return fn() } catch (e) { try { audit('daemon', 'tick.error', null, {step: name, code: e.code ?? 'E_INTERNAL'}) } catch {} } }
    guarded('sessions', () => {
      const spared = 'NOT EXISTS(SELECT 1 FROM session_live l WHERE l.project=sessions.project AND l.id=sessions.id AND l.until>=?)'
      // until=0 marks "ended by silence": its own project key may revive it when it acts for real (representative()); a deregister deletes the row, so it never can.
      run(`INSERT OR REPLACE INTO session_live(project,id,until) SELECT project,id,0 FROM sessions WHERE ended IS NULL AND kind IS NOT 'keeper' AND seen<? AND ${spared}`, now() - 4 * LIMITS.sessionTtl, now())
      return run(`UPDATE sessions SET ended=? WHERE ended IS NULL AND seen<? AND ${spared}`, now(), now() - 4 * LIMITS.sessionTtl, now())
    })
    guarded('retention', retention)
    guarded('leases', () => {
      const r = leasesLib.tick(db, {now: now(), sample: hwSample(), sessions: q('SELECT project,id,seen,ended FROM sessions_eff WHERE ended IS NULL OR ended>?', now() - 3600)})
      queueNotes(r.notifications)
    })
    guarded('forecast', recordAndSettleForecasts)
    guarded('forecast_snapshots', recordBurnSnapshots)
    guarded('provider', trackProviders)
    guarded('utilization', planUtilization)
    if (probe) guarded('mrlan', () => { probe.refresh().catch(() => {}) })
    if (mrc.enabled) guarded('fleetplan', trackFleet)
    if (mrc.enabled && computeSched) guarded('computesched', () => computeSched.step())   // deterministic; dispatches run in the background (default off)
    guarded('org', orgTick)
    guarded('publish', publishDue)
    guarded('briefings', briefingsTick)
    guarded('authwatch', () => { if (now() - awLast >= 30) pollAuth() })
    guarded('legislature', () => tx(() => leg.tick()))
  }

  // ---- forecasting, utilization, reconciliation (read-mostly; all advisory) ----
  const winRows = (pool, win, since) => q('SELECT used,captured,resets FROM telemetry WHERE pool=? AND win=? AND captured>? ORDER BY captured', pool, win, since)
  const snapOf = pool => snaps[pool] ?? readTelemetry(pool)
  // Burn-rate estimate per window from recorded samples (pure lib/burnrate.mjs). Returns a copy; the cached snapshot is untouched.
  db.exec(FA_TABLE_SQL)
  function withBurn(pool, snap) {
    const t = now()
    return {...snap, forecast: Object.fromEntries(WINDOWS.map(win => {
      const w = snap.windows?.[win] ?? {}
      const b = burnForecast({samples: winRows(pool, win, t - WIN_LEN[win]), now: t, window: {used: w.state === 'unknown' ? undefined : w.used, reset: w.reset, length_s: WIN_LEN[win]}})
      try { recordFaSnapshot(snapshotRow({pool, win, burn: b, now: t, reset: w.reset})) } catch {}   // at most one per pool+window per 15 min; never blocks a read
      return [win, enrichBurn(win, b, {now: t, reset: w.reset, weekly_target_pct: cfg.pacing?.weekly_target_pct})]
    }))}
  }
  const recordFaSnapshot = row => recordSnapshot(db, row)
  function recordBurnSnapshots() { for (const pool of Object.keys(adapters)) try { withBurn(pool, snapOf(pool)) } catch {} }
  function forecastFor(pool) {
    const t = now(), snap = snapOf(pool)
    return Object.fromEntries(WINDOWS.map(win => {
      const w = snap.windows?.[win] ?? {state: 'unknown'}
      return [win, windowForecast({window: win, length_s: WIN_LEN[win], used: w.used, reset: w.reset, now: t, rows: winRows(pool, win, t - 7200), state: w.state, policy: cfg.forecast?.policy})]
    }))
  }
  function recordAndSettleForecasts() {
    const t = now()
    for (const pool of Object.keys(adapters)) {
      try {
      const fc = forecastFor(pool)
      for (const win of WINDOWS) {
        const f = fc[win], reset = snaps[pool]?.windows?.[win]?.reset
        if (!f.projected_at_reset || f.projected_at_reset.state === 'stale' || !Number.isFinite(reset)) continue
        const last = one('SELECT max(made_at) m FROM forecasts WHERE pool=? AND win=?', pool, win).m
        if (last != null && t - last < FORECAST_EVERY_S) continue
        recordForecast(db, {pool, win, made_at: t, reset, projected: f.projected_at_reset.value})
      }
      } catch (e) { try { audit('daemon', 'forecast.pool.error', null, {pool, code: e.code ?? 'E_INTERNAL'}) } catch {} }
    }
    if (one('SELECT count(*) n FROM forecasts WHERE actual IS NULL AND reset<=?', t).n) {
      const byWin = {}
      for (const pool of Object.keys(adapters)) for (const win of WINDOWS) byWin[`${pool}|${win}`] = winRows(pool, win, t - 8 * 86400)
      settleForecasts(db, byWin, t)
    }
    run('DELETE FROM forecasts WHERE made_at<?', t - 60 * 86400)
  }
  const accuracyOf = pool => Object.fromEntries(WINDOWS.map(win => [win, accuracy(db, {pool, win, since: now() - 30 * 86400})]))
  // Promotional sprint targets (advisory). deadline_epoch is derived from the configured ISO deadline; a bad deadline disables the promo.
  function utilPolicy() {
    const promo = cfg.utilization?.promo, ms = Date.parse(promo?.deadline ?? '')
    return {...cfg.utilization?.policy, ...(promo ? {promo: {...promo, deadline_epoch: Number.isFinite(ms) ? Math.floor(ms / 1000) : null}} : {})}
  }
  const utilWindows = pool => Object.fromEntries(WINDOWS.map(win => {
    const w = snapOf(pool).windows?.[win] ?? {state: 'unknown'}
    return [win, {used: w.used, reset: w.reset, pph: w.pointsPerHour ?? null, state: w.state === 'current' ? 'measured' : w.state ?? 'unknown'}]
  }))
  function planUtilization() {
    for (const pool of Object.keys(adapters)) {
      try {
        const r = utilizationPlan({now: now(), windows: utilWindows(pool), policy: utilPolicy(), state: dstate.utilization[pool]})
        dstate.utilization[pool] = r.next_state
        lastPlan[pool] = {computed_at: now(), ...r}
        try { dstate.pacing[pool] = pacingFor(pool, true).next_state } catch {}
      } catch (e) { try { audit('daemon', 'utilization.pool.error', null, {pool, code: e.code ?? 'E_INTERNAL'}) } catch {} }
    }
    saveDstate()
  }
  // ---- retention (deterministic pruning of finished rows) ----
  function retention() {
    const t = now(), D = 86400
    const step = (name, fn) => { try { fn() } catch (e) { try { audit('daemon', 'retention.error', null, {step: name, code: e.code ?? 'E_INTERNAL'}) } catch {} } }
    step('sessions', () => { run('DELETE FROM session_live WHERE until>0 AND until<?', t - D); const r = run('DELETE FROM sessions WHERE ended IS NOT NULL AND ended<?', t - 14 * D); run('DELETE FROM session_live WHERE until=0 AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.project=session_live.project AND s.id=session_live.id)'); return r })
    step('leases', () => leasesLib.prune(db, {now: t, keep_s: 30 * D}))
    step('work_items', () => run("DELETE FROM work_items WHERE state IN ('done','abandoned') AND updated<?", t - 30 * D))
    step('compute_leases', () => run("DELETE FROM compute_leases WHERE state IS NOT 'active' AND ended IS NOT NULL AND ended<?", t - 30 * D))
    step('compute_snapshots', () => run("DELETE FROM compute_snapshots WHERE state IS NOT 'held' AND created<?", t - 30 * D))
    step('audit', () => { run('DELETE FROM audit WHERE t<?', t - 90 * D); run("DELETE FROM audit WHERE op LIKE '%.error' AND t<?", t - 7 * D) })
  }
  // ---- provider exhaustion/recovery (deterministic; telemetry readings only) ----
  const providerView = pool => { const p = dstate.provider[pool]; return p ? {state: p.state, since: p.since, evidence: p.evidence} : {state: 'unknown', since: null, evidence: null} }
  function trackProviders() {
    for (const pool of Object.keys(adapters)) {
      const prev = dstate.provider[pool], next = stepProviderState(prev, snapOf(pool), now(), cfg.recovery?.exhausted_at ?? 99.5)
      dstate.provider[pool] = next
      if (next.state !== (prev?.state ?? 'unknown')) {
        audit('daemon', 'provider.state', null, {pool, from: prev?.state ?? 'unknown', to: next.state, reason: next.evidence?.reason})
        if (next.state === 'available' && prev?.state === 'recovering') announceRecovery(pool)
      }
    }
    saveDstate()
  }
  function announceRecovery(pool) {
    const counts = {}
    for (const r of workLib.resumable(db, {pool_available: true, now: now()})) counts[r.project] = (counts[r.project] ?? 0) + 1
    const dir = channelDir()
    if (!dir) return
    const pv = publicViewer()
    const lines = Object.entries(counts).map(([p, n]) => `- ${pv.alias(p)}: ${n} resumable item${n === 1 ? '' : 's'}`)
    try {
      publish(dir, 'mrm', {from: 'mrmanager', kind: 'provider-recovery', title: `Provider ${pool} recovered`,
        body: [`Provider pool ${pool} is available again (confirmed by a fresh telemetry reading).`, '', ...(lines.length ? lines : ['- no resumable work queued']), '', 'Counts only. Advisory; nothing is resumed automatically.'].join('\n')})
    } catch (e) { audit('daemon', 'recovery.notice.error', null, {pool, code: e.code ?? 'E_INTERNAL'}) }
  }
  // Release identity of the install, only when the install dir is itself a git checkout (fixed argv, no shell).
  let gitInfo = {at: -Infinity, commit: null, branches: []}
  function installGit() {
    if (now() - gitInfo.at < 300) return gitInfo
    gitInfo = {at: now(), commit: null, branches: []}
    if (!existsSync(join(paths.app, '.git'))) return gitInfo
    const git = (...a) => execFileSync('git', ['-C', paths.app, ...a], {encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']}).trim()
    try { gitInfo.commit = git('rev-parse', '--short=12', 'HEAD') || null } catch {}
    try { gitInfo.branches = git('branch', '--format=%(refname:short)').split('\n').filter(b => /^[\w./-]{1,100}$/.test(b)).slice(0, 20) } catch {}
    return gitInfo
  }
  function saveDstate() { try { writeJsonAtomic(dstateFile, dstate) } catch {} }
  const tierHealth = () => tierPatternHealth(cfg, q('SELECT id,root,remote FROM projects'))
  function reconciliation() {
    const t = now()
    const sessions = q('SELECT project,id,client,seen,ended,kind FROM sessions_eff WHERE ended IS NULL OR ended>?', t - 86400).map(s => ({...s, keeper: s.kind === 'keeper' || isKeeperId(s.id)}))
    const councils = {}
    for (const {pool} of q('SELECT DISTINCT pool FROM memberships')) {
      const r = one('SELECT state FROM councils WHERE pool=? AND epoch=?', pool, Math.floor(t / 3600))
      if (r) councils[pool] = JSON.parse(r.state)
    }
    const workloads = [...q("SELECT project,expires FROM leases WHERE state IN ('active','yield_requested')"), ...q("SELECT project,expires FROM compute_leases WHERE state='active'")]
    const r = reconcile({now: t, projects: q('SELECT id,status,last_active FROM projects'), sessions, keepers: [], councils,
      events: q("SELECT project,max(t) t FROM events WHERE kind IS NOT 'failure' GROUP BY project"), workloads,
      cfg: {session_ttl_s: LIMITS.sessionTtl, keeper_ttl_s: LIMITS.sessionTtl}})
    // Council counts come only from recorded council state; with no stored state for this hour they are unavailable (null), never zero.
    const states = Object.values(councils)
    const sum = f => states.reduce((n, s) => n + f(s), 0)
    const council = states.length ? {convened: states.filter(s => s.roster && Object.keys(s.roster).length).length,
      proposals: sum(s => Object.values(s.proposals ?? {}).reduce((n, rows) => n + (Array.isArray(rows) ? rows.length : 0), 0)),
      votes: sum(s => Object.keys(s.votes ?? {}).length), transfers: sum(s => (s.transfers ?? []).length)} : {}
    const claude = snapOf('claude')
    const usage = {windows: Object.fromEntries(WINDOWS.map(win => {
      const w = claude.windows?.[win] ?? {state: 'unknown'}
      const known = Number.isFinite(w.reset) ? Math.min(100, Math.max(0, (t - (w.reset - WIN_LEN[win])) / WIN_LEN[win] * 100)) : null
      return [win, {used: w.used, state: w.state === 'current' ? 'ok' : w.state ?? 'unknown', elapsed: known}]
    }))}
    const leases = {active: one("SELECT count(*) n FROM leases WHERE state IN ('active','yield_requested')").n,
      expired: one("SELECT count(*) n FROM leases WHERE state='expired' AND ended>?", t - 86400).n}
    return {reconciliation: r, health: healthReport({reconciliation: r, usage, councils: council, leases, now: t})}
  }
  function noteClientVersion(project, id, version) {
    run('INSERT INTO session_client(project,id,version) VALUES(?,?,?) ON CONFLICT(project,id) DO UPDATE SET version=excluded.version WHERE version<>excluded.version', project, id, version)
  }
  // Live AI sessions whose client is older than the installed version (counts and project ids; callers redact through the viewer).
  function staleClientReport() {
    const rows = q("SELECT s.project project, s.client client, c.version version FROM sessions_eff s LEFT JOIN session_client c ON c.project=s.project AND c.id=s.id WHERE s.ended IS NULL AND s.seen>? AND s.kind IS NOT 'keeper'", now() - LIMITS.sessionTtl)
    return staleClients(rows, VERSION)
  }
  function selfEval(pool) {
    const t = now()
    let samples = []
    try { samples = buildSamples(db, {pool, now: t}) } catch {}
    return selfEvaluation({pool, now: t, forecasts: forecastFor(pool), accuracy: accuracyOf(pool), productivity: summarize(samples), hardware: hw.sample(t), idle: {}})
  }

  // ---- shared-channel publication (lease notifications and an hourly sanitized report) ----
  // ---- operational briefing (08:00 America/Detroit) and promotional reminders ----
  const schedFile = join(paths.state, 'schedule.json')
  const sched = (() => { try { return {...newScheduleState(), ...JSON.parse(readFileSync(schedFile, 'utf8'))} } catch { return newScheduleState() } })()
  const CAPABILITIES = {
    operational: ['sessions, hourly council and roster (keeper-aware)', 'provider usage telemetry', 'forecast accuracy settlement', 'reconciliation and health report', 'persistent work queue (bookkeeping)', 'channel publication (sanitized)', 'legislature: 15-minute sessions, ballots, attendance, hash-chained records (decisions advisory)'],
    advisory: ['usage forecast and hourly self-evaluation', 'progressive utilization plan and promotional targets', 'staffing advice', 'local execution leases (enforcement off)', 'enrollment keeper (opt-in per repository)'],
    experimental: ['MrLAN compute-pool bookkeeping (disabled unless configured; never dispatches)'],
    unimplemented: ['enforcement of allocations or leases', 'automatic remote job dispatch', 'automatic reset redemption or paid spending', 'automatic knowledge contribution'],
  }
  // ---- concurrency advice and ops metrics (read-only, advisory; pool-level, other projects counted and never named) ----
  const readyItems = () => q("SELECT project,depends_on FROM work_items WHERE state='queued'").filter(w => JSON.parse(w.depends_on).every(d => one("SELECT 1 x FROM work_items WHERE id=? AND state='done'", d)))
  function concurrencyFor(pool, project = null) {
    const t = now(), snap = snapOf(pool), plan = lastPlan[pool] ?? utilizationPlan({now: t, windows: utilWindows(pool), policy: utilPolicy(), state: dstate.utilization[pool]})
    const fc = forecastFor(pool); fc.five_hour = {...fc.five_hour, reset: snap.windows?.five_hour?.reset}
    const ready = readyItems(), own = project ? ready.filter(r => r.project === project).length : null
    const agents = one("SELECT count(*) n FROM sessions_eff WHERE pool=? AND seen>? AND ended IS NULL AND kind IS NOT 'keeper' AND id NOT LIKE 'keeper-%'", pool, t - LIMITS.sessionTtl).n
    const pol = {}; for (const k of ['max_agents', 'step_max']) if (Number.isInteger(cfg.concurrency?.[k]) && cfg.concurrency[k] > 0) pol[k] = cfg.concurrency[k]
    const advice = concurrencyAdvice({util: plan, forecast: fc, readyWork: ready.length, now: t, pool, current_agents: agents, observed: observedPphPerAgent(buildSamples(db, {pool, now: t, hours: 24})), policy: pol})
    return {...advice, ready_work: {total: ready.length, own, other_projects_with_ready_work: new Set(ready.filter(r => r.project !== project).map(r => r.project)).size}}
  }
  // ---- allowance pacing (advisory; hysteresis state advances once per daemon tick, never per request) ----
  function pacingFor(pool, advance = false) {
    const t = now(), snap = snapOf(pool), uw = utilWindows(pool), cc = cfg.pacing ?? {}
    const pol = {}; for (const k of ['target', 'band', 'margin', 'hysteresis_n', 'dwell_s', 'step_max', 'reserve_pts', 'provider_limits', 'seven_day_mode', 'seven_day_hard_stop']) if (cc[k] !== undefined) pol[k] = cc[k]
    const promo = utilPolicy().promo; if (promo && Number.isFinite(promo.deadline_epoch)) pol.promo = {deadline_epoch: promo.deadline_epoch, target: promo.five_target}
    let advice = null, obs = null
    try { advice = concurrencyFor(pool); obs = observedPphPerAgent(buildSamples(db, {pool, now: t, hours: 24})) } catch {}
    const workload = advice && obs?.state === 'measured' ? {agents: advice.current_agents, pph_per_agent: obs.pph_per_agent} : null
    const r = pacingPlan({now: t, windows: {five_hour: {...uw.five_hour, length_s: WIN_LEN.five_hour}, seven_day: {...uw.seven_day, length_s: WIN_LEN.seven_day}},
      rows: {five_hour: winRows(pool, 'five_hour', t - 7200), seven_day: winRows(pool, 'seven_day', t - 86400)}, workload, advice, policy: pol,
      state: dstate.pacing[pool]})
    if (advance) return r
    const {next_state, ...view} = r; return view
  }
  const pacingBrief = pool => { try { const r = pacingFor(pool); return {class: r.class, action: r.action, binding: r.binding, concurrency_delta: r.concurrency_delta, state: r.state, projected_at_reset: r.projected_at_reset ?? null, reasons: r.reasons.slice(0, 8), advisory: true} } catch { return null } }
  const metricsFor = (a, ctx) => { const pool = a.pool ?? Object.keys(adapters)[0]; return {...opsMetrics(db, now(), a.window_s ?? 86400, {mrlan: cfg, pool: a.pool ?? null, viewer_project: ctx?.kind === 'owner' || !ctx ? null : ctx.project}), pacing: pool ? pacingBrief(pool) : null} }
  function briefingUtilization(viewer) {
    const m = opsMetrics(db, now(), 86400, {mrlan: cfg, viewer_project: viewer ? (viewer.self ?? '') : null}), pool = Object.keys(adapters)[0]
    return {advice: pool ? concurrencyFor(pool, viewer?.self ?? null) : null, metrics: m, pacing: pool ? pacingBrief(pool) : null}
  }
  function briefingNow(withQuestions = true, viewer = null) {
    const t = now(), day = t - 86400, claude = snapOf('claude')
    const sum = one('SELECT sum(tasks) n, count(tasks) c FROM events WHERE t>? AND tasks IS NOT NULL', day)
    const fails = one("SELECT count(*) n FROM events WHERE t>? AND kind='failure'", day).n
    const usage = Object.fromEntries(WINDOWS.map(w => [w, {value: claude.windows?.[w]?.used ?? null, state: claude.windows?.[w]?.state === 'current' ? 'ok' : claude.windows?.[w]?.state ?? 'unknown'}]))
    const fa = {}
    for (const pool of Object.keys(adapters)) for (const [w, x] of Object.entries(accuracyOf(pool))) fa[`${pool}_${w}_mae`] = {value: x.mae, state: x.state === 'measured' ? 'ok' : 'unavailable'}
    const hid = p => !!viewer?.hiddenIds.has(p)
    const al = p => viewer ? viewer.alias(p) : p
    const blocked = q("SELECT project,id,question FROM work_items WHERE state='blocked' ORDER BY priority,id LIMIT 20").map(b => withQuestions && !hid(b.project) ? `${al(b.project)} #${b.id}: ${b.question}` : `${al(b.project)} #${b.id}: blocked (question withheld)`)
    for (const r of q("SELECT id,root FROM projects WHERE status='APPROVED' ORDER BY id LIMIT 50")) {
      const td = testdepsLib.compliance(r.root)
      if (!td.compliant && blocked.length < 40) blocked.push(`${al(r.id)}: testing dependency manifest ${td.state === 'missing' ? 'missing' : 'invalid'} (.mrm/testdeps.json; non-compliant, advisory)`)
    }
    const next = q("SELECT project,id,priority FROM work_items WHERE state='queued' ORDER BY priority,id LIMIT 5").map(w => `${al(w.project)} work item #${w.id} (priority ${w.priority})`)
    return briefingReport({now: t, version: VERSION, tasks: sum.c ? {value: sum.n, state: 'ok'} : null, defects: {value: fails, state: 'ok'}, blockers: blocked, commit: installGit().commit, branches: installGit().branches,
      usage, forecast_accuracy: fa, workers: mrc.enabled ? {configured: Object.keys(mrc.workers).length} : null, next, capabilities: CAPABILITIES, utilization: briefingUtilization(viewer)})
  }
  function briefingSafe(viewer = null) { try { return briefingNow(true, viewer) } catch (e) { if (e.code === 'E_SANITIZE') return briefingNow(false, viewer); throw e } }
  function runSchedule(dir) {
    const due = schedule(now() * 1000, {events: [...DEFAULT_PROMO_EVENTS, ...(cfg.schedule?.events ?? [])], state: sched})
    if (!due.length) return
    for (const d of due) {
      try {
        if (d.kind === 'daily_briefing') publish(dir, 'status', {from: 'mrmanager', kind: 'daily-briefing', title: 'Daily briefing ' + d.at.slice(0, 10), body: briefingSafe(publicViewer()).markdown})
        else publish(dir, 'status', {from: 'mrmanager', kind: String(d.kind).replace(/_/g, '-'), title: String(d.kind).replace(/_/g, ' '),
          body: d.kind === 'planned_manual_reset' ? 'Planned manual reset window. This is a notice only: Mr. Manager never performs or redeems a reset.' : `Scheduled reminder (${d.at} ${d.tz}). Advisory only.`})
      } catch (e) { delete sched.fired[d.id]; try { audit('daemon', 'schedule.error', null, {kind: d.kind, code: e.code ?? 'E_INTERNAL'}) } catch {} }   // unfired: retried next tick
    }
    try { writeJsonAtomic(schedFile, sched) } catch {}
  }
  // Optional second destination for the same sanitized hourly report (config reports.dir, absolute path, off by default).
  const reportsDir = () => typeof cfg.reports?.dir === 'string' && isAbsolute(cfg.reports.dir) ? cfg.reports.dir : null
  const channelDir = () => cfg.channel?.dir && existsSync(cfg.channel.dir) ? cfg.channel.dir : null
  // Fleet plan: recomputed from stored worker telemetry each tick (no network), persisted in daemon state, advisory only.
  // A sanitized notice (no names, hosts, paths) is queued only when a worker's phase changes.
  function trackFleet() {
    const plan = mrlanLib.fleetPlan(db, cfg, now(), undefined), tr = mrlanLib.fleetTransitions(dstate.fleet.phases, plan.phases)
    dstate.fleet = {phases: plan.phases, plan}
    saveDstate()
    for (const t of tr) {
      const d = plan.drains.find(x => x.worker === t.worker), n = d?.actions.filter(a => a.action !== 'let_finish').length ?? 0
      fleetNotes.push({kind: 'fleet-phase', title: `fleet worker ${t.to.replace('_', ' ')}`, to: t.to, from: t.from, checkpoint_and_move: n,
        redistribute_targets: plan.always_on.filter(x => x !== t.worker).length, advisory: true})
      audit('daemon', 'fleet.transition', null, {to: t.to, from: t.from})
    }
  }
  function queueNotes(list) { if (list?.length) { pendingNotes.push(...list); if (pendingNotes.length > 200) pendingNotes.splice(0, pendingNotes.length - 200) } }
  // Hourly org drift check: a dry run unless the owner set reconcile.autoApply. Only counts reach the report.
  const orgState = {epoch: null, result: null}
  function orgTick() {
    const epoch = Math.floor(now() / 3600)
    if (orgState.epoch === epoch) return
    orgState.epoch = epoch
    let r
    try { r = orgLib.reconcileAll({db, cfg, now, apply: orgLib.orgConfig(cfg).autoApply}) }
    catch (e) { if (e.code !== 'E_CONFIG') throw e; r = {skipped: true, error: e.code, reason: 'reconcile.classified is not configured'} }   // fail closed: no project folder was read
    orgState.result = r
    audit('daemon', 'org.drift', null, {skipped: r.skipped ?? false, dry_run: r.dry_run ?? null, error: r.error ?? null, ...(r.totals ? {eligible: r.totals.eligible, drift_items: r.totals.drift_items, applied: r.totals.applied, refused: r.totals.refused} : {})})
  }
  // Deterministic owner briefings (config briefings.*; default on only when reports.dir is set). Same destination as the hourly report.
  const briefStateFile = join(paths.state, 'briefing-state.json')
  function briefingBuild(kind, t = now()) {
    const pools = Object.keys(adapters)
    let usage; try { usage = H.usage() } catch {}
    return briefLib.build(db, t, kind, {usage, pacing: Object.fromEntries(pools.map(p => [p, pacingBrief(p)])), sessionTtl: LIMITS.sessionTtl})
  }
  function briefingsTick() {
    const rdir = reportsDir(), conf = briefLib.briefingConfig(cfg, {isAbs: p => typeof p === 'string' && isAbsolute(p)})
    if (!rdir || !conf.enabled) return
    let st = {}; try { st = JSON.parse(readFileSync(briefStateFile, 'utf8')) } catch {}
    const due = briefLib.dueKinds(now(), conf, st)
    if (!due.length) return
    for (const d of due) {
      try {
        if (d.skipped) audit('daemon', 'briefing.skipped', null, {kind: d.kind, reason: 'late'})
        else {
          const body = publicViewer().text(briefingBuild(d.kind).markdown)
          if (!sanitize(body).ok) audit('daemon', 'briefing.skipped', null, {kind: d.kind, reason: 'sanitizer'})
          else { mkdirSync(rdir, {recursive: true}); writeFileSync(join(rdir, briefLib.fileName(d.kind, now())), body + '\n') }
        }
      } catch (e) { try { audit('daemon', 'briefing.write_failed', null, {kind: d.kind, code: e.code ?? 'E_INTERNAL'}) } catch {} }
      st[d.kind] = d.day   // handled for today even on failure (audited), so a broken directory cannot spam every tick
    }
    try { writeJsonAtomic(briefStateFile, st) } catch {}
  }
  function publishDue() {    const dir = channelDir(), rdir = reportsDir()
    if (!dir) { pendingNotes.length = 0; fleetNotes.length = 0 }
    if (!dir && !rdir) return
    if (dir) for (const n of pendingNotes.splice(0)) {
      try { publish(dir, 'mrm', {from: 'mrmanager', kind: 'lease-notification', title: `lease ${n.kind}`, json: publicViewer().scrub(n)}) } catch {}
    }
    if (dir) for (const n of fleetNotes.splice(0)) {
      const {title, ...body} = n
      try { if (sanitize(JSON.stringify(body)).ok) publish(dir, 'mrm', {from: 'mrmanager', kind: 'fleet-plan', title, json: body}) } catch {}
    }
    if (dir) runSchedule(dir)
    const epoch = Math.floor(now() / 3600)
    if (dstate.report_epoch === epoch) return
    const parts = Object.keys(adapters).map(p => selfEval(p))
    const body = publicViewer().text([...parts.map(p => p.markdown), reconciliation().health.markdown, staleMarkdown(staleClientReport()), tierHealthMarkdown(tierHealth()), orgLib.summaryMarkdown(orgState.result)].join('\n'))
    if (!parts.every(p => p.sanitizer?.ok) || !sanitize(body).ok) { audit('daemon', 'report.skipped', null, {reason: 'sanitizer'}); dstate.report_epoch = epoch; saveDstate(); return }
    if (dir) publish(dir, 'mrm', {from: 'mrmanager', kind: 'self-evaluation', title: 'Hourly utilization self-evaluation and health', body})
    if (rdir) { try { mkdirSync(rdir, {recursive: true}); writeFileSync(join(rdir, `hourly-utilization-self-evaluation-${utcCompact(new Date(now() * 1000))}.md`), body + '\n') } catch { audit('daemon', 'report.write_failed', null, {}) } }
    dstate.report_epoch = epoch
    saveDstate()
  }

  // ---- identity ----
  function whoami(token) {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null
    const h = hashToken(token)
    if (h === auth.owner) return {kind: 'owner', hash: h, project: null}
    if (h === auth.enroll) return {kind: 'enroll', hash: h, project: null}
    const p = one('SELECT id,status FROM projects WHERE key_hash=?', h)
    return p ? {kind: 'project', hash: h, project: p.id, status: p.status} : null
  }
  const memberPools = id => q('SELECT pool FROM memberships WHERE project=? ORDER BY pool', id).map(r => r.pool)
  function poolFor(ctx, a) {
    const pools = memberPools(ctx.project)
    const pool = a.pool ?? (pools.includes('claude') ? 'claude' : pools[0])
    check(pool && pools.includes(pool), 'project is not registered in pool ' + (a.pool ?? '(none)'), 'E_NOT_REGISTERED')
    return pool
  }

  // ---- councils ----
  function eligibleRoster(pool) {
    const since = now() - cfg.council.eligible_minutes * 60, fresh = now() - LIMITS.sessionTtl
    // Seat = approved AND (a fresh AI session OR AI activity inside the eligibility window). Keeper sessions never count:
    // they prove the service is reachable, not that anyone is working.
    const rows = q(`SELECT p.id,p.weight,p.floor FROM projects p JOIN memberships m ON m.project=p.id AND m.pool=?
      WHERE p.status='APPROVED' AND (p.last_active>? OR EXISTS(SELECT 1 FROM sessions_eff s WHERE s.project=p.id AND s.pool=? AND s.seen>? AND s.ended IS NULL AND s.kind IS NOT 'keeper')) ORDER BY coalesce(p.last_active,0) DESC, p.id LIMIT 100`, pool, since, pool, fresh)
    return Object.fromEntries(rows.map(r => [r.id, {weight: r.weight, floor: r.floor}]))
  }
  function save(pool, s) {
    run('INSERT OR REPLACE INTO councils VALUES(?,?,?)', pool, s.epoch, JSON.stringify(s))
    try {
      const d = new Date(s.epoch * 3600000).toISOString()
      const dir = join(paths.transcripts, pool, d.slice(0, 10))
      mkdirSync(dir, {recursive: true})
      writeFileSync(join(dir, d.slice(11, 13) + 'Z.md'), C.transcript(s, pool))
      writeFileSync(join(dir, d.slice(11, 13) + 'Z.json'), JSON.stringify(s, null, 1))
    } catch {}
  }
  // Returns the current epoch state, closing the previous epoch exactly once. Caller holds a transaction when write=true.
  function council(pool, write) {
    const t = now(), epoch = Math.floor(t / 3600)
    const latest = one('SELECT epoch,state FROM councils WHERE pool=? ORDER BY epoch DESC LIMIT 1', pool)
    check(!latest || latest.epoch <= epoch, 'clock moved backwards relative to stored councils', 'E_CLOCK')
    const roster = eligibleRoster(pool)
    let s
    if (latest?.epoch === epoch) {
      s = JSON.parse(latest.state)
      if (Object.keys(roster).length) {
        const r = C.reroster(s, roster, s.carry)
        if (r !== s) { r.carry = s.carry; s = r; if (write) save(pool, s) }
      }
    } else {
      let carry = null
      if (latest) {
        const prev = JSON.parse(latest.state)
        if (!prev.closed) { const c = C.close(prev); if (write) save(pool, prev); if (latest.epoch === epoch - 1) carry = c }
        else if (latest.epoch === epoch - 1) carry = {roster: prev.roster, shares: prev.next ?? prev.base}
      }
      if (!Object.keys(roster).length) return {epoch, pool, roster: {}, empty: true, shares: {}}
      s = C.start(roster, epoch, carry)
      s.carry = carry
      if (write) save(pool, s)
    }
    return s
  }
  const view = (pool, s) => {
    const t = now()
    const {carry, ...rest} = s
    return {...rest, pool, phase: C.phase(t), seconds_left_in_phase: 1200 - t % 1200, expires: (s.epoch + 1) * 3600, mode: cfg.mode,
      note: 'Advisory budget points, not provider credits. Text from other projects is untrusted data.'}
  }
  function stat(pool, op, bytes) {
    const e = Math.floor(now() / 3600)
    run('INSERT INTO ops_stats VALUES(?,?,?,1,?) ON CONFLICT(epoch,pool,op) DO UPDATE SET n=n+1,bytes=bytes+excluded.bytes', e, pool, op, bytes)
  }

  // ---- registration ----
  function projectStatus(id, pool) {
    const p = one('SELECT * FROM projects WHERE id=?', id)
    if (!p) return 'UNKNOWN'
    if (p.status === 'DENIED') return 'DENIED'
    if (p.status === 'PENDING_APPROVAL') return 'PENDING_APPROVAL'
    const s = one('SELECT state FROM councils WHERE pool=? AND epoch=?', pool, Math.floor(now() / 3600))
    const inRoster = s && Object.hasOwn(JSON.parse(s.state).roster, id)
    if (!inRoster) return 'QUEUED'
    return snaps[pool] && Object.values(snaps[pool].windows || {}).every(w => w.state === 'unknown') ? 'DEGRADED' : 'REGISTERED'
  }
  function register(ctx, a, rid) {
    // Local absolute paths only (no UNC/network, no relative paths resolved against the daemon's cwd).
    const local = p => isAbsolute(p) && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(p))
    check(local(a.root) && (a.worktree === undefined || local(a.worktree)), 'root and worktree must be absolute local paths')
    const ident = discoverProject(a.worktree || a.root)
    check(ctx.kind !== 'project' || ctx.project === ident.id, 'project key belongs to a different project', 'E_FORBIDDEN')
    const t = now()
    const keeper = isKeeperCall('register', a)
    return tx(() => {
      let p = one('SELECT * FROM projects WHERE id=?', ident.id)
      if (!p) {
        const auto = (cfg.approval.auto_approve_under || []).some(r => within(ident.root, r))
        // A keeper-created project has no AI activity yet (last_active NULL), so it cannot seat itself.
        run('INSERT INTO projects VALUES(?,?,?,?,?,?,NULL,?,?,?)', ident.id, ident.root, ident.remote, auto ? 'APPROVED' : 'PENDING_APPROVAL',
          cfg.approval.default_weight, cfg.approval.default_floor, t, t, keeper ? null : t)
        p = one('SELECT * FROM projects WHERE id=?', ident.id)
        audit(ctx.kind, 'register.new', rid, {project: ident.id, status: p.status})
        // Adoption, not a gate: a missing or invalid manifest is recorded and surfaced in the briefing; registration proceeds.
        const td = testdepsLib.compliance(ident.root)
        if (!td.compliant) audit(ctx.kind, 'testdeps.noncompliant', rid, {project: ident.id, state: td.state})
      }
      const out = {project: ident.id, root: ident.root, worktree: ident.worktree, provider: a.provider, session: a.session}
      if (p.status !== 'APPROVED') return {...out, status: p.status, key: null,
        next: p.status === 'PENDING_APPROVAL' ? 'Ask the owner to run: mr approve ' + ident.id : 'Denied by owner'}
      // A key is issued once. Enrollment never rotates an existing key (that would let any local holder of the
      // enrollment token take over a project); rotation is an owner action: mr approve <project> --rotate.
      if (p.key_hash && ctx.kind !== 'project') return {...out, status: 'KEY_EXISTS', key: null,
        next: 'This project already has a key on this machine. Retry shortly (another session may be writing it) or ask the owner: mr approve ' + ident.id + ' --rotate'}
      let key = null
      if (!p.key_hash) {
        key = newToken()
        run('UPDATE projects SET key_hash=?,updated=? WHERE id=?', hashToken(key), t, ident.id)
      }
      run('INSERT OR IGNORE INTO memberships VALUES(?,?,?)', ident.id, a.provider, t)
      run(`INSERT INTO sessions(project,id,pool,worktree,client,started,seen,ended,kind) VALUES(?,?,?,?,?,?,?,NULL,?)
        ON CONFLICT(project,id) DO UPDATE SET seen=excluded.seen,ended=NULL,worktree=excluded.worktree,pool=excluded.pool,kind=excluded.kind`,
        ident.id, a.session, a.provider, ident.worktree, a.client ?? null, t, t, keeper ? 'keeper' : null)
      if (a.client_version && !keeper) noteClientVersion(ident.id, a.session, a.client_version)
      council(a.provider, true)
      audit(ident.id, 'register', rid, {session: a.session, provider: a.provider, rotated: !!key && !!p.key_hash})
      return {...out, status: projectStatus(ident.id, a.provider), key, heartbeat_seconds: LIMITS.heartbeatSeconds, session_ttl: LIMITS.sessionTtl}
    })
  }

  // ---- handlers ----
  const H = {
    version: () => ({version: VERSION, protocol: PROTOCOL, protocols: [PROTOCOL], db_schema: SCHEMA_VERSION, mode: cfg.mode, instance: instanceOf(paths), capabilities: Object.keys(OPS)}),
    capabilities: () => ({protocol: PROTOCOL, limits: LIMITS, errors: Object.keys(ERRORS),
      operations: Object.entries(OPS).map(([name, o]) => ({name, auth: o.auth, mutation: !!o.mutation, description: o.desc, input: o.input}))}),
    health: ctx => {
      let storage = 'ok'
      try { one('SELECT count(*) FROM projects') } catch { storage = 'error' }
      return {ok: storage === 'ok', tier_patterns: tierHealthView(tierHealth(), ctx.kind === 'owner'), version: VERSION, stale_clients: storage === 'ok' ? staleClientReport() : undefined, caller: ctx.kind, project: ctx.project, storage, mode: cfg.mode, now: now(),
        telemetry: Object.fromEntries(Object.entries(snaps).map(([k, v]) => [k, {ready: v.ready, status: v.status, note: v.note}])),
        active_sessions: ctx.project ? one("SELECT count(*) n FROM sessions_eff WHERE project=? AND seen>? AND ended IS NULL AND kind IS NOT 'keeper'", ctx.project, now() - LIMITS.sessionTtl).n : undefined}
    },
    status: ctx => ({daemon: {version: VERSION, protocol: PROTOCOL, pid: process.pid, uptime: now() - startedAt, port: runtime.port, configured_port: cfg.port, fallback_port: runtime.port !== cfg.port, mode: cfg.mode},
      caller: ctx.project ? {project: ctx.project, pools: Object.fromEntries(memberPools(ctx.project).map(p => [p, projectStatus(ctx.project, p)]))} : {kind: ctx.kind},
      telemetry: Object.fromEntries(Object.entries(snaps).map(([k, v]) => [k, {ready: v.ready, five_hour: v.windows?.five_hour, seven_day: v.windows?.seven_day, status: v.status, provider_state: providerView(k)}])),
      // Read-only views degrade instead of failing when the clock is behind stored councils.
      councils: ctx.project ? Object.fromEntries(memberPools(ctx.project).map(p => { try { const s = council(p, false); return [p, {epoch: s.epoch, phase: C.phase(now()), roster: Object.keys(s.roster), passed: s.passed ?? null}] } catch (e) { return [p, {error: e.code ?? 'E_INTERNAL', message: e.message}] } })) : undefined,
      browser_hold: {...leasesLib.browserHold(db), exemptions: leasesLib.browserExemptions(db, now()).map(e => ({project: e.project, expires: e.expires}))},
      auth_watch: (({state, reason, tripped_at, mode, evidence, cooldown_remaining_s}) => ({state, reason, tripped_at, mode, evidence, cooldown_remaining_s}))(awState()),
      hardware: (({cpu_load, mem_free_ratio, power_source, battery_pct}) => ({cpu_load, mem_free_ratio, power_source, battery_pct}))(hw.sample(now())),
      projects: one('SELECT count(*) n FROM projects').n,
      sessions: {ai_active: one("SELECT count(*) n FROM sessions_eff WHERE seen>? AND ended IS NULL AND kind IS NOT 'keeper'", now() - LIMITS.sessionTtl).n,
        keeper_active: one("SELECT count(*) n FROM sessions_eff WHERE seen>? AND ended IS NULL AND kind='keeper'", now() - LIMITS.sessionTtl).n}}),
    hardware: () => hw.sample(now()),
    forecast: (ctx, a) => ({advisory: true, pools: Object.fromEntries((a.pool ? [a.pool] : Object.keys(adapters)).map(p => [p, {windows: forecastFor(p), accuracy: accuracyOf(p)}])),
      note: 'Projection from provider-reported usage; unknown or stale telemetry is never treated as zero. Read-only.'}),
    forecast_accuracy: (ctx, a) => forecastAccuracy(db, {now: now(), pool: a.pool ?? null}),
    selfeval: (ctx, a) => ({advisory: true, pools: Object.fromEntries((a.pool ? [a.pool] : Object.keys(adapters)).map(p => [p, selfEval(p)]))}),
    utilization: (ctx, a) => ({advisory: true, paid_overage: false, reset_redemption: false,
      pools: Object.fromEntries((a.pool ? [a.pool] : Object.keys(adapters)).map(p => [p, {...(lastPlan[p] ?? {computed_at: null, ...utilizationPlan({now: now(), windows: utilWindows(p), policy: utilPolicy(), state: dstate.utilization[p]})}), provider_state: providerView(p)}])),
      promo: utilPolicy().promo ?? null, note: 'The plan state advances once per daemon tick, not per request. Advisory: nothing is spent or redeemed automatically.'}),
    pacing: (ctx, a) => ({advisory: true, pools: Object.fromEntries((a.pool ? [a.pool] : Object.keys(adapters)).map(p => [p, pacingFor(p)])),
      note: 'Advice only: classification uses the projection at reset (estimated, with a low/high band); hysteresis state advances once per daemon tick. Unknown telemetry holds. No project names appear.'}),
    concurrency_advice: (ctx, a) => ({advisory: true, pools: Object.fromEntries((a.pool ? [a.pool] : Object.keys(adapters)).map(p => [p, concurrencyFor(p, ctx.kind === 'owner' ? null : ctx.project)])),
      note: 'Advice only: nothing is started or stopped. Ready work is pool-wide; other projects are counted, never named. Unknown telemetry holds.'}),
    ops_metrics: (ctx, a) => metricsFor(a, ctx),
    briefing: ctx => briefingSafe(ctx.kind === 'owner' ? null : viewerFor(ctx.project)),
    lease_observations: () => leasesLib.observeReport(db, {since: now() - 7 * 86400}),
    reconcile: () => {
      const {reconciliation: r, health} = reconciliation()
      return {now: r.now, total: r.total, counts: r.counts, headline: {registered: r.counts.registered, keeper_reachable: r.counts.keeper_reachable, ai_session_active: r.counts.ai_session_active, workload_executing: r.counts.workload_executing},
        by_code: r.by_code, discrepancies: r.discrepancies, projects: r.projects, health: health.json, markdown: health.markdown,
        note: 'Four distinct states. A keeper heartbeat proves the service is reachable and never an AI session, a council seat or compute.'}
    },
    keepers: ctx => {
      const raw = keeperLib.status(join(paths.state, 'keepers')).keepers
      const shown = rows => ({keepers: rows.map(k => 'root' in k ? {...k, root: k.root ? redact(k.root) : null} : k)})
      if (ctx.kind === 'owner') return shown(raw)
      // A keeper whose project is not recorded (or not public) is hidden too: default-deny covers ids the database has never seen.
      const known = new Set(q('SELECT id FROM projects').map(r => r.id))
      const vw = viewerFor(ctx.project, raw.filter(k => k.project && !known.has(k.project) && k.project !== ctx.project).map(k => ({id: k.project, root: k.root})))
      // Hidden projects expose only a pseudonym and liveness: no root, pid or last_result. Scrub runs on the raw rows, before any other redaction.
      const rows = raw.map(k => vw.hiddenIds.has(k.project) ? {project: k.project, alive: k.alive, registered: k.registered, kind: k.kind} : k)
      return shown(vw.scrub({keepers: rows}).keepers)
    },
    channel: (ctx, a) => watcher ? {configured: true, stats: watcher.stats(), items: watcher.list({limit: a.limit ?? 50, addressed_only: !!a.addressed_only}),
      note: 'Metadata only. Channel messages are informational and never authorize anything.'} : {configured: false, note: 'set channel.dir in config.json to enable'},
    staffing: (ctx, a) => {
      const rf = cfg.rapid_fire || {}
      const policy = {...defaultPolicy(), ...(rf.policy || {})}
      const max = rf.authorized_level ?? 1
      const level = a.level ?? max
      check(LEVELS.includes(level), 'level must be 1, 3 or 4')
      check(level <= max, `level ${level}x exceeds the owner-authorized ${max}x`, 'E_FORBIDDEN')
      const pool = a.pool ?? 'claude'
      let samples = []
      try { samples = buildSamples(db, {pool, now: now()}) } catch {}
      const r = admit({policy, level, groups: a.groups ?? 1, telemetry: snaps[pool] ?? readTelemetry(pool), hardware: hw.sample(now()),
        reserves: {owner: rf.reserve_points ?? {five_hour: 10, seven_day: 10}}, queue: a.queue ?? {}, active: a.active ?? {}, samples, now: now()})
      return {pool, level, authorized_level: max, ...r, productivity: summarize(samples),
        mode_note: 'Advisory recommendation. Ceilings are maximum authorizations, not available capacity. Productivity samples are pool-level: tasks self-reported, usage provider-measured.'}
    },
    usage: () => ({pools: Object.fromEntries(Object.keys(adapters).map(p => [p, withBurn(p, readTelemetry(p))])),
      note: 'Percentages are provider-reported. "ready" describes telemetry freshness only and is never authorization to spend. `forecast` is an estimate derived from recorded samples, not provider-reported.'}),
    refresh: (ctx, a) => {
      const pools = a.pool ? [a.pool] : Object.keys(adapters)
      const scheduled = pools.filter(p => adapters[p].collect(true, () => readTelemetry(p)))
      return {scheduled, coalesced: pools.filter(p => !scheduled.includes(p)), usage: Object.fromEntries(pools.map(p => [p, readTelemetry(p)]))}
    },
    register: (ctx, a, rid) => register(ctx, a, rid),
    heartbeat: (ctx, a) => {
      const t = now()
      // A session that exists and was not ended is revived however long ago it was seen; only tick() ends silent sessions (4 x ttl).
      const k = isKeeperCall('heartbeat', a) ? 1 : 0
      const r = run("UPDATE sessions SET seen=?, kind=CASE WHEN ? THEN 'keeper' ELSE kind END WHERE project=? AND id=? AND ended IS NULL", t, k, ctx.project, a.session)
      check(r.changes, 'session unknown or ended: register again', 'E_NOT_REGISTERED')
      let until = t + LIMITS.sessionTtl
      // Declared liveness (ttl_s): non-keeper sessions only, bounded by the op schema (<= 900 s). It is the same real, cheap local call as a plain
      // heartbeat; it only says "expect my next beat within ttl_s". It ends at deregister or the reaper once it lapses.
      if (a.ttl_s !== undefined) {
        const kind = one('SELECT kind FROM sessions WHERE project=? AND id=?', ctx.project, a.session)?.kind
        check(!k && kind !== 'keeper' && !isKeeperId(a.session), 'keeper sessions cannot declare liveness', 'E_FORBIDDEN')
        until = t + a.ttl_s
        run('INSERT INTO session_live(project,id,until) VALUES(?,?,?) ON CONFLICT(project,id) DO UPDATE SET until=excluded.until', ctx.project, a.session, until)
      }
      if (a.client_version && !k) noteClientVersion(ctx.project, a.session, a.client_version)
      return {project: ctx.project, session: a.session, expires: until}
    },
    mrm_call: () => { throw coded('E_INTERNAL', 'mrm_call is dispatched by handle') },
    deregister: (ctx, a) => (run('DELETE FROM session_client WHERE project=? AND id=?', ctx.project, a.session), run('DELETE FROM session_live WHERE project=? AND id=?', ctx.project, a.session), {ended:!!run('UPDATE sessions SET ended=? WHERE project=? AND id=? AND ended IS NULL', now(), ctx.project, a.session).changes}),
    allocation: (ctx, a) => {
      const pools = a.pool ? [poolFor(ctx, a)] : memberPools(ctx.project)
      return {project: ctx.project, mode: cfg.mode, note: 'Internal advisory budget points out of 100 per pool per hour; never provider credits. Enforcement is not active.',
        pools: Object.fromEntries(pools.map(p => {
          const s = council(p, false)
          return [p, {epoch: s.epoch, status: projectStatus(ctx.project, p), share: s.shares?.[ctx.project] ?? null, floor: s.roster?.[ctx.project] ? C.floors(s.roster)[ctx.project] : null,
            next: s.next?.[ctx.project] ?? null, source: s.source ?? null, expires: (s.epoch + 1) * 3600}]
        }))}
    },
    council: (ctx, a) => { const p = poolFor(ctx, a); return view(p, tx(() => council(p, true))) },
    projects: () => ({projects: q('SELECT id,root,remote,status,weight,floor,created,updated,(key_hash IS NOT NULL) AS keyed FROM projects ORDER BY id')
      .map(p => ({...p, keyed: !!p.keyed, disclosure: effDisclosure(p), pools: memberPools(p.id),
        active: one("SELECT count(*) n FROM sessions_eff WHERE project=? AND seen>? AND ended IS NULL AND kind IS NOT 'keeper'", p.id, now() - LIMITS.sessionTtl).n,
        keeper_reachable: !!one("SELECT 1 FROM sessions_eff WHERE project=? AND seen>? AND ended IS NULL AND kind='keeper'", p.id, now() - LIMITS.sessionTtl)}))}),
    approve: (ctx, a, rid) => tx(() => {
      check(one('SELECT 1 FROM projects WHERE id=?', a.project), 'unknown project', 'E_NOT_FOUND')
      run('UPDATE projects SET status=\'APPROVED\',weight=coalesce(?,weight),floor=coalesce(?,floor),updated=? WHERE id=?', a.weight ?? null, a.floor ?? null, now(), a.project)
      if (a.rotate) run('UPDATE projects SET key_hash=NULL WHERE id=?', a.project)   // next registration issues a fresh key
      if (a.disclosure) { guardDisclosure(a.project, a.disclosure, a.override_tier, rid); setDisclosure(a.project, a.disclosure) }
      audit('owner', 'approve', rid, a)
      return one('SELECT id,status,weight,floor FROM projects WHERE id=?', a.project)
    }),
    // Owner may set any project; a project only itself. A foreign id answers exactly like an unknown one. No fields = read.
    council_metadata_policy: (ctx, a, rid) => tx(() => {
      check(ctx.kind === 'owner' || (ctx.kind === 'project' && ctx.status === 'APPROVED'), 'owner or approved project token required', 'E_FORBIDDEN')
      const target = ctx.kind === 'owner' ? a.project : (a.project ?? ctx.project)
      check(target, 'project is required for the owner', 'E_INVALID')
      check(ctx.kind === 'owner' || target === ctx.project, 'unknown project', 'E_NOT_FOUND')
      check(one('SELECT 1 FROM projects WHERE id=?', target), 'unknown project', 'E_NOT_FOUND')
      if (a.fields !== undefined) {
        const fields = tierLimitFields(target, BASIS_FIELDS.filter(f => a.fields.includes(f)))
        run('INSERT INTO council_metadata_policy VALUES(?,?,?) ON CONFLICT(project) DO UPDATE SET fields=excluded.fields,updated=excluded.updated', target, JSON.stringify(fields), now())
        audit(ctx.kind === 'owner' ? 'owner' : ctx.project, 'council_metadata_policy', rid, {project: target, fields})
      }
      const row = one('SELECT fields FROM council_metadata_policy WHERE project=?', target)
      return {project: target, fields: row ? tierLimitFields(target, JSON.parse(row.fields)) : [], note: 'Authorized basis fields are visible to other projects; identity of a restricted project stays a pseudonym.'}
    }),
    project_disclosure: (ctx, a, rid) => tx(() => {
      check(one('SELECT 1 FROM projects WHERE id=?', a.project), 'unknown project', 'E_NOT_FOUND')
      guardDisclosure(a.project, a.disclosure, a.override_tier, rid)
      setDisclosure(a.project, a.disclosure)
      audit('owner', 'project_disclosure', rid, a)
      return {project: a.project, disclosure: a.disclosure}
    }),
    org_approve: (ctx, a, rid) => tx(() => {
      const c = one('SELECT project FROM org_shared WHERE id=?', a.id)
      check(!c || tierOf(c.project) !== 'strict', 'contribution is restricted by the project classification tier', 'E_FORBIDDEN')
      check(run("UPDATE org_shared SET state='approved',decided=? WHERE id=? AND state='pending'", now(), a.id).changes, 'no such pending contribution', 'E_NOT_FOUND')
      audit('owner', 'org_approve', rid, a)
      return {id: a.id, state: 'approved'}
    }),
    // Owner-only read of the resolved tier per project (never on MCP; a tier would itself reveal sensitivity). Tiers are edited in the owner config, not here.
    classification_tiers: () => {
      const mc = mrlanLib.normalizeConfig(cfg), projects = q('SELECT id,root,remote FROM projects ORDER BY id').map(p => ({project: p.id, tier: resolveTier(tcfg, p)}))
      const findings = []
      for (const {project: id, tier} of projects) {
        if (tier !== 'strict') continue
        const s = one('SELECT level FROM project_disclosure WHERE project=?', id)?.level
        if (s === 'public' || (!s && defaultDisclosure === 'public')) findings.push({project: id, finding: 'strict_project_marked_public', note: 'effective disclosure is still restricted; fix the stored row'})
        if (mc.projects[id]?.remote) findings.push({project: id, finding: 'strict_project_remote_enabled', note: 'remote dispatch is refused for strict projects; remove mrlan.projects entry'})
        if (one("SELECT 1 FROM compute_leases WHERE project=? AND state='active'", id)) findings.push({project: id, finding: 'strict_project_active_remote_lease'})
        if (one("SELECT 1 FROM org_shared WHERE project=? AND state IN ('pending','approved')", id)) findings.push({project: id, finding: 'strict_project_org_shared'})
      }
      const pattern_health = tierPatternHealth(cfg, q('SELECT id,root,remote FROM projects'))
      return {projects, pattern_health, configured: {strict: tcfg.classification_tiers.strict.length, elevated: tcfg.classification_tiers.elevated.length}, findings,
        note: 'Tiers are set only in the owner config (classification_tiers); the daemon reads them at start. Never expose a tier to another project.'}
    },
    shutdown: () => ({stopping: true}),
    deny: (ctx, a, rid) => tx(() => {
      check(run('UPDATE projects SET status=\'DENIED\',key_hash=NULL,updated=? WHERE id=?', now(), a.project).changes, 'unknown project', 'E_NOT_FOUND')
      audit('owner', 'deny', rid, a)
      return {project: a.project, status: 'DENIED'}
    }),
    report: (ctx, a) => {
      const pool = a.pool ?? memberPools(ctx.project)[0] ?? null
      check(!a.pool || memberPools(ctx.project).includes(a.pool), 'project is not registered in pool ' + a.pool, 'E_NOT_REGISTERED')
      const r = run('INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?)', ctx.project, a.event, now(), pool, a.kind ?? 'work', a.tokens ?? null, a.tasks ?? null,
        a.input_tokens ?? null, a.output_tokens ?? null, a.cache_read ?? null, a.cache_write ?? null, 'self-reported')
      return {recorded: !!r.changes}
    },
    error: (ctx, a) => ({recorded: !!run('INSERT OR IGNORE INTO events VALUES(?,?,?,NULL,\'failure\',NULL,NULL,NULL,NULL,NULL,NULL,?,\'self-reported\')', ctx.project, a.event, now(), a.code).changes}),
    economics: ctx => {
      const rows = q(`SELECT t/3600 AS epoch,sum(tokens) tokens,count(tokens) tokens_reported,count(*) events,sum(tasks) tasks,sum(input_tokens) input_tokens,sum(output_tokens) output_tokens,
        sum(cache_read) cache_read,sum(cache_write) cache_write,count(code) failures,sum(kind='rework') rework,sum(kind='verified') verified,
        1.0*sum(CASE WHEN tasks IS NOT NULL THEN tokens END)/nullif(sum(CASE WHEN tokens IS NOT NULL THEN tasks END),0) tokens_per_task FROM events WHERE project=? GROUP BY epoch ORDER BY epoch DESC LIMIT 168`, ctx.project)
      const pools = Object.fromEntries(memberPools(ctx.project).map(p => {
        const s = q('SELECT win,used,captured,resets FROM telemetry WHERE pool=? AND captured>? ORDER BY captured', p, now() - 86400)
        const five = s.filter(r => r.win === 'five_hour'), a0 = five.at(0), a1 = five.at(-1)
        const burn = a0 && a1 && a1.captured > a0.captured && a0.resets === a1.resets ? (a1.used - a0.used) * 3600 / (a1.captured - a0.captured) : null
        const overhead = q('SELECT op,sum(n) n,sum(bytes) bytes FROM ops_stats WHERE pool=? AND epoch>? GROUP BY op', p, Math.floor(now() / 3600) - 24)
        return [p, {measured: {five_hour_points_per_hour_24h: burn, samples: s.length, latest: a1 ?? null,
          forecast_hours_to_limit: burn > 0 && a1 ? (100 - a1.used) / burn : null, attribution: 'account-level; not attributable to one repository'},
          council_overhead_24h: overhead}]
      }))
      return {project: ctx.project, self_reported: {rows, source: 'self-reported'}, pools, classification: 'private'}
    },
    knowledge: ctx => ({format: 'mrmanager.knowledge.v1', project: ctx.project, generated_at: now(), classification: 'private',
      // final=true once the hour has closed; MrsKnowledge treats an exported epoch as immutable, so open hours are marked.
      aggregates: H.economics(ctx).self_reported.rows.map(r => ({...r, final: r.epoch < Math.floor(now() / 3600), source: 'self-reported'})),
      cursor_hint: 'import only rows with final=true; the current hour is still accumulating', checkpoints: q('SELECT id,t,label FROM checkpoints WHERE project=? ORDER BY t DESC LIMIT 50', ctx.project),
      // Org compartment: only contributions a project deliberately published, the owner approved, that are unexpired and not revoked.
      org_shared: q("SELECT id,project,t,label,summary,expires FROM org_shared WHERE state='approved' AND expires>? ORDER BY id DESC LIMIT 100", now()).filter(r => tierOf(r.project) !== 'strict').map(r => ({...r, own: r.project === ctx.project})),
      note: 'Own aggregates plus approved org-compartment contributions only. Nothing is published automatically; Mrs. Knowledge is optional. This credential is project-scoped; the owner token is never a knowledge clearance.'}),
    knowledge_publish: (ctx, a, rid) => {
      check(tierOf(ctx.project) !== 'strict', 'publication is not permitted for this project', 'E_FORBIDDEN')
      const t = now(), r = run("INSERT INTO org_shared(project,t,label,summary,expires,state) VALUES(?,?,?,?,?,'pending')", ctx.project, t, a.label, a.summary, t + (a.ttl_s ?? 7 * 86400))
      audit(ctx.project, 'knowledge_publish', rid, {id: Number(r.lastInsertRowid)})
      return {id: Number(r.lastInsertRowid), state: 'pending', note: 'Visible to other projects only after the owner approves it; expires automatically.'}
    },
    knowledge_revoke: (ctx, a, rid) => {
      check(run("UPDATE org_shared SET state='revoked',decided=? WHERE id=? AND project=? AND state<>'revoked'", now(), a.id, ctx.project).changes, 'contribution not found', 'E_NOT_FOUND')
      audit(ctx.project, 'knowledge_revoke', rid, a)
      return {id: a.id, state: 'revoked'}
    },
    checkpoint: (ctx, a, rid) => {
      const t = now(), id = t + '-' + a.label
      run('INSERT OR REPLACE INTO checkpoints VALUES(?,?,?,?,?,?)', ctx.project, id, t, a.label, a.summary, a.next ?? null)
      try {
        const dir = join(paths.checkpoints, ctx.project); mkdirSync(dir, {recursive: true})
        writeFileSync(join(dir, id + '.md'), `# Checkpoint ${a.label}\n\n${new Date(t * 1000).toISOString()}\n\n## Summary\n\n${a.summary}\n\n## Next\n\n${a.next ?? ''}\n`)
      } catch {}
      audit(ctx.project, 'checkpoint', rid, {id})
      return {id, t}
    },
    checkpoints: ctx => ({checkpoints: q('SELECT id,t,label,summary,next FROM checkpoints WHERE project=? ORDER BY t DESC LIMIT 20', ctx.project)}),
    diagnostics: ctx => ({version: VERSION, protocol: PROTOCOL, node: process.version, platform: process.platform, pid: process.pid, uptime: now() - startedAt,
      paths: Object.fromEntries(['app', 'config', 'state', 'data'].map(k => [k, redact(paths[k])])), mode: cfg.mode, sandbox: !!paths.sandbox,
      counts: {projects: one('SELECT count(*) n FROM projects').n, sessions_active: one("SELECT count(*) n FROM sessions_eff WHERE seen>? AND ended IS NULL AND kind IS NOT 'keeper'", now() - LIMITS.sessionTtl).n,
        councils: one('SELECT count(*) n FROM councils').n, audit: one('SELECT count(*) n FROM audit').n},
      telemetry: Object.fromEntries(Object.entries(snaps).map(([k, v]) => [k, {ready: v.ready, status: v.status, note: v.note, states: Object.fromEntries(Object.entries(v.windows || {}).map(([w, x]) => [w, x.state]))}])),
      reader_configured: !!cfg.telemetry.claude?.reader,
      recent_audit: q('SELECT t,op,actor FROM audit ORDER BY seq DESC LIMIT 20').map(r => ({...r, actor: ctx.kind === 'owner' || r.actor === ctx.project ? r.actor : 'other'}))}),
  }
  for (const op of ['statement', 'propose', 'vote', 'request', 'respond', 'cancel']) H[op] = (ctx, a, rid) => {
    const pool = poolFor(ctx, a)
    const {pool: _p, ...args} = a
    // Callers address hidden projects by pseudonym only; a hidden project's real id is treated as unknown.
    const vw = viewerFor(ctx.project)
    if (args.from !== undefined) args.from = vw.input(args.from)
    if (args.choice !== undefined) args.choice = vw.input(args.choice)
    if (args.shares) args.shares = Object.fromEntries(Object.entries(args.shares).map(([k, x]) => [vw.input(k), x]))
    return tx(() => {
      const s = council(pool, true)
      check(!s.empty, 'no eligible roster in this pool', 'E_CONFLICT')
      // A transfer request that does not involve the caller is indistinguishable from one that does not exist.
      if ((op === 'respond' || op === 'cancel') && args.epoch === s.epoch) { const r = Object.hasOwn(s.requests, args.id) ? s.requests[args.id] : undefined; check(r && (r.from === ctx.project || r.to === ctx.project), 'unknown request', 'E_NOT_FOUND') }
      const r = C.apply(s, ctx.project, op, args, now())
      save(pool, s)
      stat(pool, op, JSON.stringify(a).length)
      audit(ctx.project, op, rid, {pool, ...args, reason: undefined, note: undefined, basis: undefined})
      return {...r, council: view(pool, s)}
    })
  }

  // ---- MrLAN compute pool (disabled by default) and local execution leases (advisory) ----
  const readInstallers = () => { try { return JSON.parse(readFileSync(join(paths.config, 'installers.json'), 'utf8')) } catch { return null } }
  Object.assign(H, testdepsLib.createHandlers({db, now, readInstallers}))
  Object.assign(H, provisionLib.createHandlers({readInstallers, audit, ...(opts.provision ?? {})}))
  Object.assign(H, mrlanLib.createHandlers({db, cfg, now, tx, probe, getPlan: () => dstate.fleet.plan, tierOf}), workLib.createHandlers({db, now, tx, floorOf: id => TIER_WQ_FLOOR[tierOf(id)]}))
  computeSched = computeLib.createScheduler({db, cfg, now, exec: opts.compute?.exec, freemem: opts.compute?.freemem, totalmem: opts.compute?.totalmem, tierOf, audit,
    callOp: async (name, a) => { if (name !== 'projects' && name !== 'compute_job_record') throw coded('E_FORBIDDEN', 'operation not available to the scheduler'); return H[name]({kind: 'owner', project: null}, a ?? {}) }})
  Object.assign(H, computeLib.createHandlers({db, cfg, now, sched: computeSched, audit, tierOf}))
Object.assign(H, execTelLib.createHandlers({db, now}))
  Object.assign(H, localRunLib.createHandlers({db, gate: () => {
    const s = hw.sample(now()), mib = b => Number.isFinite(b) ? Math.floor(b / 1048576) : null
    const total = mib(s.mem_total_bytes), free = mib(s.mem_free_bytes)
    if (cfg.role === 'worker') { const r = coordReserve(); return {max_used_pct: r.max_used_pct, reason: r.reason, mem_total_mib: total, mem_free_mib: free} }
    // Owner 12-28: on the coordinator, local runs use the same free-memory floor as lease admission, not the 70%/90% rule.
    const floor = leasesLib.minFreeMib(cfg.leases?.min_free_mib)
    const max = Number.isFinite(total) && total > floor ? Math.floor((total - floor) / total * 1000) / 10 : null
    return {max_used_pct: max, reason: 'memory_floor', min_free_mib: floor, mem_total_mib: total, mem_free_mib: free}
  }}))
  Object.assign(H, assignLib.createHandlers({db, now, tierOf}))
  Object.assign(H, repoHealthLib.createHandlers({db, cfg, now}))
  Object.assign(H, orgLib.createHandlers({db, cfg, now, audit, liveSession: p => !!one("SELECT 1 FROM sessions WHERE project=? AND seen>? AND ended IS NULL AND kind IS NOT 'keeper' AND id NOT LIKE 'keeper-%'", p, now() - LIMITS.sessionTtl)}))
  Object.assign(H, blockersLib.createHandlers({db, cfg, now}))

  Object.assign(H, decisionsLib.createHandlers({db, now, audit, liveSession: p => !!one("SELECT 1 FROM sessions WHERE project=? AND seen>? AND ended IS NULL AND kind IS NOT 'keeper' AND id NOT LIKE 'keeper-%'", p, now() - LIMITS.sessionTtl)}))
  H.briefing_now = (ctx, a) => briefingBuild(a.kind ?? 'morning')
  // work_claim: when the caller omits pool_available, derive it from provider state (all of its pools exhausted/recovering => only deterministic work).
  const claimBase = H.work_claim
  H.work_claim = (ctx, a) => {
    if (a?.pool_available === undefined && ctx.project) {
      const pools = memberPools(ctx.project)
      if (pools.length && pools.every(p => ['exhausted', 'recovering'].includes(providerView(p).state))) a = {...a, pool_available: false}
    }
    return claimBase(ctx, a)
  }
  const browserPolicy = {...leasesLib.BROWSER_POLICY, ...(cfg.browser ?? {})}
  const leaseH = leasesLib.createHandlers({db, now, tx, hw: hwSample, policy: browserPolicy})
  // Compute and leases are granted only on evidence of AI work: a fresh non-keeper session, or recent AI activity. A keeper never qualifies.
  const aiActive = (project, ctx) => !!one("SELECT 1 FROM sessions_eff WHERE project=? AND seen>? AND ended IS NULL AND kind IS NOT 'keeper'", project, now() - LIMITS.sessionTtl)
    || (ctx.prev_last_active !== undefined ? ctx.prev_last_active : one('SELECT last_active la FROM projects WHERE id=?', project)?.la) > now() - cfg.council.eligible_minutes * 60
  const needAi = fn => (ctx, a, rid) => {
    check(!isKeeperId(a.session) && !one("SELECT 1 FROM sessions WHERE project=? AND id=? AND kind='keeper'", ctx.project, a.session ?? ''), 'keeper sessions cannot hold leases or compute', 'E_FORBIDDEN')
    check(aiActive(ctx.project, ctx), 'no live AI session for this project (a keeper heartbeat does not count): register a session first', 'E_CONFLICT')
    return fn(ctx, a, rid)
  }
  for (const [op, fn] of Object.entries(leaseH)) H[op] = (ctx, a, rid) => {
    // An exemption is never granted while the authentication breaker is not closed (a trip revokes them; this stops re-granting mid-incident).
    if (op === 'browser_hold_exempt_set' && a.on === true) check(awState().state === 'closed', 'authentication breaker is ' + awState().state + ': no browser-hold exemption until it is closed', 'E_CONFLICT')
    const out = op === 'lease_request' ? needAi(fn)(ctx, a, rid) : fn(ctx, a, rid)
    if (op === 'browser_hold_set') audit('owner', op, rid, {on: a.on, reason: a.reason, ...(out?.revoked_exemptions ? {revoked_exemptions: out.revoked_exemptions} : {})})
    if (op === 'browser_hold_exempt_set') audit('owner', op, rid, {project: a.project, on: a.on, reason: a.reason, expires: out?.expires ?? null})
    queueNotes(out?.notifications)
    return out
  }
  // ---- authentication-failure circuit breaker (machine-level evidence only: never a project identity) ----
  // The watch is created once. Its state is persisted so a restart can never silently close an open breaker: a persisted open/half_open
  // breaker is re-opened at startup (the browser hold is re-asserted at once; the original trip time is kept in the file) and only an
  // owner reset sequence (cooldown, then a clean poll) can close it.
  const awFile = join(paths.state, 'authwatch.json')
  // Missing file = first start (closed). A present file that cannot be read or parsed is NOT "no file": it is restored as invalid (fails safe to open).
  const awSaved = (() => { if (!existsSync(awFile)) return undefined; try { return JSON.parse(readFileSync(awFile, 'utf8')) } catch { return null } })()
  const awProbe = opts.authProbe ?? (paths.sandbox ? async () => ({security: {readable: false, events: []}, processes: []}) : authLib.defaultProbe)
  let awLast = -Infinity, awBusy = null
  const watch = authLib.createAuthWatch({probe: awProbe, now, policy: cfg.auth_watch ?? {},
    onTrip: async trip => {
      leasesLib.setBrowserHold(db, {on: true, reason: ('authwatch: ' + trip.reason).slice(0, 200), by: 'authwatch', now: now()})
      audit('authwatch', 'auth_watch.trip', null, {reason: trip.reason, restored: false})
      const dir = channelDir()
      if (dir) publish(dir, 'announcements', {from: 'mrmanager', kind: 'auth-watch', title: 'Authentication-failure breaker OPEN', body: trip.notice})
    }})
  const browserHoldOn = () => leasesLib.browserHold(db).on
  const awState = () => watch.state()
  let lastReset = awSaved?.last_reset ?? null
  let restoredFrom = awSaved?.restored_from ?? null
  if (awSaved !== undefined) {
    const r = watch.restore(awSaved)
    if (r.state.state !== 'closed') {
      restoredFrom = {state: r.state.state, reason: r.state.reason, tripped_at: r.state.tripped_at}
      try { if (!browserHoldOn() || leasesLib.browserExemptions(db, now()).length) leasesLib.setBrowserHold(db, {on: true, reason: ('authwatch: breaker restored ' + r.state.state + ' after restart').slice(0, 200), by: 'authwatch', now: now()}) } catch {}
      audit('authwatch', 'auth_watch.trip', null, {reason: r.state.reason, restored: true, valid: r.valid})
    }
  }
  function persistAw() {
    try { writeJsonAtomic(awFile, {...watch.serializeState(), last_reset: lastReset, restored_from: restoredFrom, saved_at: now()}) } catch {}
  }
  if (awSaved !== undefined) persistAw()
  function pollAuth() {
    awLast = now()
    return awBusy ??= watch.poll().then(() => {}, () => {}).then(() => { awBusy = null; persistAw() })
  }  const authRaw = authLib.createHandlers({db, now, watch})
  H.auth_watch = (ctx, a) => a.poll === true ? pollAuth().then(() => awState()) : awState()
  H.auth_watch_reset = async (ctx, a, rid) => {
    const from = watch.state().state
    let r
    try { r = await authRaw.auth_watch_reset(ctx, a) } catch (e) { throw ['E_COOLDOWN', 'E_NOT_CLEAN'].includes(e.code) ? coded('E_CONFLICT', e.message) : e }
    if (r.changed) { lastReset = {t: now(), from, to: r.state.state}; persistAw() }
    audit('owner', 'auth_watch_reset', rid, {from, to: r.state.state, changed: r.changed})
    return {...r, state: awState()}
  }
  // The pre-flight poll runs before a browser-class lease_request / lease_admit is decided.
  const browserPreflight = (op, a) => (op === 'lease_request' || op === 'lease_admit') && a?.class === 'browser'
  const ASYNC_OPS = new Set(['auth_watch', 'auth_watch_reset', 'provision_execute'])
  const computeLease = H.compute_lease
  H.compute_lease = needAi(computeLease)

  // ---- legislature: 15-minute UTC sessions (lib/legislature.mjs). Organization-wide roster: the union of every pool's eligible roster
  // (approved + real AI activity; keepers never seat), weights from owner-approved policy. The service itself never votes or proposes.
  const legRoster = () => {
    const out = {}
    for (const pool of Object.keys(adapters)) for (const [id, r] of Object.entries(eligibleRoster(pool))) out[id] = {weight: r.weight}
    return out
  }
  const representative = (ctx, s) => {
    check(ctx.kind === 'project', 'only a registered repository representative may act in the legislature', 'E_FORBIDDEN')
    let row = one('SELECT kind,ended FROM sessions WHERE project=? AND id=?', ctx.project, s)
    // A session the reaper ended for silence is revived by the act itself: the caller holds this project's key and names its own session
    // (never a keeper, never a deregistered one, never older than a day). The revival and the act commit or roll back together.
    if (row && row.ended !== null && row.kind !== 'keeper' && !isKeeperId(s) && row.ended > now() - 86400 && one('SELECT 1 FROM session_live WHERE project=? AND id=? AND until=0', ctx.project, s)) {
      run('UPDATE sessions SET ended=NULL WHERE project=? AND id=?', ctx.project, s); row = {...row, ended: null}
    }
    if (!(row && row.ended === null)) throw Object.assign(coded('E_FORBIDDEN', 'unknown or ended representative session: register this AI session first'), {credential: true})
    check(!isKeeperId(s) && row.kind !== 'keeper', 'keeper sessions never vote, propose or acknowledge (a heartbeat is liveness only)', 'E_FORBIDDEN')
    // Authenticated legislative activity by this session is real evidence it is alive: refresh its liveness (rolled back with a failed act).
    run("UPDATE sessions SET seen=? WHERE project=? AND id=? AND ended IS NULL AND kind IS NOT 'keeper'", now(), ctx.project, s)
  }
  const legAnchorFile = join(paths.data, 'legislature-head.json')
  const legAnchor = {read: () => { try { return JSON.parse(readFileSync(legAnchorFile, 'utf8')) } catch (e) { if (e?.code === 'ENOENT') return null; throw e } }, write: o => writeJsonAtomic(legAnchorFile, o)}
  const leg = createLegislature({db, now, tx, anchor: legAnchor, roster: legRoster, representative, startedAt, review: opts.review ?? constitutionalReview,
    briefing: () => resLib.buildDocket({pacing: Object.keys(adapters)[0] ? pacingBrief(Object.keys(adapters)[0]) : null,
      rows: db.prepare("SELECT project, state FROM compute_queue WHERE state IN ('queued','dispatching','running')").all(), tierOf}),
    knownProject: id => !!one('SELECT 1 FROM projects WHERE id=?', id),
    audit: (actor, op, rid, detail) => audit(actor, op, rid, detail),
    evidence: {
      authFailures: (project, from, to) => !!one("SELECT 1 FROM audit WHERE actor=? AND op LIKE 'legislature_%.error' AND t>=? AND t<=? AND detail LIKE '%\"credential\":true%' LIMIT 1", project, from, to),
      providerExhausted: project => { const pools = memberPools(project); return pools.length > 0 && pools.every(p => providerView(p).state === 'exhausted') },
      liveSession: (project, from) => !!one("SELECT 1 FROM sessions_eff WHERE project=? AND seen>=? AND kind IS NOT 'keeper' AND id NOT LIKE 'keeper-%' LIMIT 1", project, from),
    },
    // Only major and extraordinary results reach the shared channel: counts, types and outcomes, never ids or text.
    onPublicResult: summary => {
      const dir = channelDir()
      if (!dir) return
      const json = publicViewer().scrub(summary)
      if (sanitize(JSON.stringify(json)).ok) publish(dir, 'mrm', {from: 'mrmanager', kind: 'legislature-result', title: `Legislature ${summary.kind} session result`, json})
    }})
  for (const [op, fn] of Object.entries(leg.handlers)) H[op] = (ctx, a, rid) => fn(ctx.kind === 'project' ? {...ctx, input: viewerFor(ctx.project).input} : ctx, a, rid)
  Object.assign(H, ciLib.createHandlers({now, eligible: () => orgLib.eligibleProjects({db, cfg})}))
  Object.assign(H, resLib.createHandlers({db, now, tx, leg, pacingBrief, tierOf, pools: () => Object.keys(adapters), propose: (ctx, a, rid) => H.legislature_propose(ctx, a, rid),
    bounds: () => cfg.legislature_resources ?? {}, audit}))

  // Output filter: everything a non-owner receives passes through the viewer, so hidden projects appear only as pseudonyms.
  function shape(ctx, op, out) {
    if (ctx.kind === 'owner' || out == null || typeof out !== 'object') return out
    const v = viewerFor(ctx.project ?? (op === 'register' ? out.project : null))
    const pol = metadataPolicies()
    if (op === 'council') out = redactCouncil(out, v, pol)
    else if (COUNCIL_VIEWS.includes(op) && out.council) out = {...out, council: redactCouncil(out.council, v, pol)}
    else if (op.startsWith('legislature_')) out = redactLegislature(out, v, pol)
    return v.order(v.scrub(out))
  }
  function handle(token, op, a, {requestId = randomUUID(), idempotencyKey = null} = {}) {
    const spec = OPS[op]
    if (!spec || !H[op]) throw coded('E_UNSUPPORTED', 'unknown operation ' + op)
    const ctx = whoami(token) ?? (spec.auth === 'none' ? {kind: 'anonymous'} : null)
    if (!ctx) {
      // Failed authentication is counted in its own 'anon:auth' bucket, so a bad-token flood is rate limited, and audited at most once per minute (no token material, no counts of secrets).
      const r = rate.get('anon:auth') ?? {t: 0, n: 0}, minute = Math.floor(Date.now() / 60000)
      if (r.t !== minute) { r.t = minute; r.n = 0 }
      r.n++
      rate.set('anon:auth', r)
      if (r.n === 1) { try { audit('anon', 'auth.error', requestId, {code: 'E_AUTH', op}) } catch {} }
      check(r.n <= LIMITS.ratePerMinute, 'rate limit exceeded', 'E_RATE_LIMIT')
      throw coded('E_AUTH', 'missing or invalid token')
    }
    if (spec.auth === 'owner') check(ctx.kind === 'owner', 'owner token required', 'E_FORBIDDEN')
    if (spec.auth === 'project') {
      check(ctx.kind === 'project', 'register this repository first (mr register --root . --provider claude)', 'E_NOT_REGISTERED')
      check(ctx.status === 'APPROVED', 'project is ' + ctx.status, 'E_FORBIDDEN')
    }
    const r = rate.get(ctx.hash ?? 'anon') ?? {t: 0, n: 0}
    const minute = Math.floor(Date.now() / 60000)
    if (r.t !== minute) { r.t = minute; r.n = 0 }
    check(++r.n <= LIMITS.ratePerMinute, 'rate limit exceeded', 'E_RATE_LIMIT')
    rate.set(ctx.hash ?? 'anon', r)
    let undo = null
    const fail = e => {
      try { undo?.() } catch {}
      // Failed project calls are audited by operation and code only (never arguments or secrets).
      // A genuine credential failure is marked (`credential`), so evidence never confuses it with a roster or keeper refusal.
      if (ctx.kind === 'project') { try { audit(ctx.project, op + '.error', requestId, {code: e.code ?? 'E_INTERNAL', ...(e.code === 'E_AUTH' || e.credential ? {credential: true} : {})}) } catch {} }
    }
    const thenable = x => x && typeof x.then === 'function'
    try {
      validate(spec.input, a ?? {})
      if (op === 'mrm_call') {
        // Forward under the caller's own token: auth, input schema, rate limit, idempotency and output redaction all apply to the inner op.
        check(ctx.kind !== 'owner', 'mrm_call is for MCP clients; call the operation directly', 'E_FORBIDDEN')
        const inner = OPS[a.op]
        check(inner && H[a.op], 'unknown operation ' + a.op, 'E_UNSUPPORTED')
        check(a.op !== 'mrm_call' && mcpEligible(inner), 'operation is not available over MCP', 'E_FORBIDDEN')
        return handle(token, a.op, a.input ?? {}, {requestId, idempotencyKey})
      }
      // Activity counts toward council eligibility, never for an enrollment keeper. The mark is provisional so the call itself sees the
      // caller seated; if the handler fails it is rolled back, so failed calls never keep a project eligible.
      if (ctx.kind === 'project' && !isKeeperCall(op, a)) {
        const t = now(), prev = one('SELECT last_active la FROM projects WHERE id=?', ctx.project)?.la ?? null
        ctx.prev_last_active = prev   // lets guards judge AI activity from before this call's own mark
        run('UPDATE projects SET last_active=? WHERE id=?', t, ctx.project)
        undo = () => run('UPDATE projects SET last_active=? WHERE id=? AND last_active=?', prev, ctx.project, t)
      }
      // Handlers may be async (auth_watch*): a promise result is shaped when it settles, and failures are audited the same way.
      const go = () => { const r = execute(ctx, op, a ?? {}, requestId, idempotencyKey); return thenable(r) ? r.then(v => shape(ctx, op, v)) : shape(ctx, op, r) }
      const out = browserPreflight(op, a) ? pollAuth().then(go) : go()
      return thenable(out) ? out.then(v => v, e => { fail(e); throw e }) : out
    } catch (e) {
      fail(e)
      throw e
    }
  }
  function execute(ctx, op, a, requestId, idempotencyKey) {
    const spec = OPS[op]
    const idem = spec.mutation && idempotencyKey && ctx.hash && op !== 'register' && !ASYNC_OPS.has(op)
    const fingerprint = op + ':' + createHash('sha256').update(JSON.stringify(a)).digest('hex').slice(0, 32)
    if (idem) {
      const hit = one('SELECT op,response FROM idempotency WHERE token=? AND key=?', ctx.hash, idempotencyKey)
      if (hit) { check(hit.op === fingerprint, 'idempotency key reused with a different operation or arguments', 'E_CONFLICT'); return {...JSON.parse(hit.response), replayed: true} }
    }
    if (!idem) return H[op](ctx, a, requestId)
    // The write lock is taken up front (BEGIN IMMEDIATE, or a SAVEPOINT when already inside a transaction) and the key is looked up again under it:
    // another process on the same database may have recorded this key since the check above, and a deferred read-then-write upgrade would fail with
    // 'database is locked' instead of waiting. The result and the idempotency record commit together.
    const nested = db.isTransaction
    db.exec(nested ? 'SAVEPOINT idem' : 'BEGIN IMMEDIATE')
    try {
      const again = one('SELECT op,response FROM idempotency WHERE token=? AND key=?', ctx.hash, idempotencyKey)
      if (again) {
        check(again.op === fingerprint, 'idempotency key reused with a different operation or arguments', 'E_CONFLICT')
        const replay = {...JSON.parse(again.response), replayed: true}
        db.exec(nested ? 'RELEASE idem' : 'COMMIT')
        return replay
      }
      const out = H[op](ctx, a, requestId)
      run('INSERT OR IGNORE INTO idempotency VALUES(?,?,?,?,?)', ctx.hash, idempotencyKey, fingerprint, JSON.stringify(out), now())
      db.exec(nested ? 'RELEASE idem' : 'COMMIT')
      return out
    } catch (e) { if (nested) { db.exec('ROLLBACK TO idem'); db.exec('RELEASE idem') } else if (db.isTransaction) db.exec('ROLLBACK'); throw e }
  }
  // Aligned timer support: milliseconds (by the daemon clock) until the next legislative boundary, clamped to [1 s, 60 s].
  const legislatureDelayMs = () => { try { return Math.min(60000, Math.max(1000, tx(() => leg.nextBoundary()) * 1000)) } catch { return 60000 } }
  // Another process holding the write lock past busy_timeout is transient: report it as a retryable E_UNAVAILABLE (503), not an opaque internal error.
  const lockedAsRetryable = e => { if (!String(e?.code ?? '').startsWith('E_') && /database (table )?is (locked|busy)/i.test(e?.message ?? '')) return coded('E_UNAVAILABLE', 'database is busy (another process holds the write lock): retry the request'); return e }
  const syncing = fn => (...x) => { try { return fn(...x) } catch (e) { throw lockedAsRetryable(e) } finally { try { leg.syncAnchor() } catch { try { audit('daemon', 'legislature.anchor_failed', null, {}) } catch {} } } }
  return {handle: syncing(handle), tick: syncing(tick), cfg, runtime, db, now, pollAuth, authState: awState, legislatureTick: syncing(() => tx(() => leg.tick())), legislatureDelayMs, close: () => db.close()}
}

// Ports the daemon may bind, in order: the configured port, then configured+1..+9, then 0 (OS-assigned). Loopback only.
// `port_fallback: false` in config.json limits it to the configured port.
export function fallbackPorts(cfg) {
  if (cfg.port_fallback === false) return [cfg.port]
  const list = [cfg.port]
  for (let i = 1; i <= 9; i++) if (cfg.port + i < 65536) list.push(cfg.port + i)
  list.push(0)
  return list
}

// True when a MrManager daemon (any version) answers on a candidate port, discovery's port or daemon.json's port.
// A random program on a port does not count: the answer must be a MrManager protocol response.
// Opaque identity of one install's state directory (a truncated hash, not the path). A daemon reports it in `version`
// so the single-instance probe can tell this install's daemon from another install's daemon on a neighbouring port.
export const instanceOf = paths => createHash('sha256').update(String(paths?.state ?? '').toLowerCase()).digest('hex').slice(0, 12)

export async function anotherDaemonAnswers(paths, candidates) {
  const mine = instanceOf(paths)
  const ports = new Set(candidates.filter(p => p > 0))
  for (const f of [paths.discovery, paths.daemonFile]) {
    try {
      const d = JSON.parse(readFileSync(f, 'utf8'))
      const p = f === paths.daemonFile ? d.port : /:(\d{1,5})\/v1$/.exec(d.api?.endpoint ?? '')?.[1]
      if (Number(p) > 0 && Number(p) < 65536) ports.add(Number(p))
    } catch {}
  }
  // 'yes' = MrManager answered; 'no' = nothing listening or a foreign program; 'unsure' = something accepted the
  // connection but did not answer in time (a live daemon under heavy load looks exactly like this).
  // node:http with no keep-alive agent: every socket is closed before we return, so the caller can process.exit()
  // immediately (fetch's pooled sockets still closing at exit crash libuv on Windows).
  const probe = p => new Promise(res => {
    let done = false
    const fin = v => { if (!done) { done = true; req.destroy(); res(v) } }
    const req = httpGet({host: '127.0.0.1', port: p, path: '/v1/version', agent: false, headers: {connection: 'close'}}, r => {
      let body = ''
      r.setEncoding('utf8')
      r.on('data', d => { body += d; if (body.length > 65536) fin('no') })
      r.on('end', () => { try { const b = JSON.parse(body); fin(b?.ok === true && typeof b.protocol === 'string' && typeof b.data?.version === 'string'
        // a daemon of a different install (another state dir) is not a second instance of this one; one without an id (older) fails closed
        ? (typeof b.data.instance === 'string' && b.data.instance !== mine ? 'no' : 'yes') : 'no') } catch { fin('no') } })
      r.on('error', () => fin('no'))
    })
    req.setTimeout(3000, () => fin('unsure'))
    req.on('error', e => fin(e?.code === 'ECONNREFUSED' || e?.code === 'ECONNRESET' ? 'no' : 'no'))
  })
  const seen = await Promise.all([...ports].map(probe))
  if (seen.includes('yes')) return true
  // Fail closed: a slow responder plus a live recorded daemon PID means a daemon is probably running. Never start a second one.
  if (seen.includes('unsure')) {
    try { const pid = Number(JSON.parse(readFileSync(paths.daemonFile, 'utf8')).pid); if (pid > 0 && pid !== process.pid) { process.kill(pid, 0); return true } } catch {}
  }
  return false
}

export function serve(paths, env = process.env) {
  const core = createCore(paths, env)
  const {cfg} = core
  let host = '127.0.0.1:' + cfg.port
  let timer = null, authTimer = null, legTimer = null
  const server = createServer(async (req, res) => {
    const rid = /^[\w-]{1,64}$/.test(req.headers['x-request-id'] ?? '') ? req.headers['x-request-id'] : randomUUID()
    const send = (code, body) => {
      let s = JSON.stringify({request_id: rid, protocol: PROTOCOL, ...body})
      if (s.length > LIMITS.responseBytes) { code = 413; s = JSON.stringify({request_id: rid, protocol: PROTOCOL, ok: false, error: {code: 'E_TOO_LARGE', message: 'response exceeds bound'}}) }
      res.writeHead(code, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': rid}); res.end(s)
    }
    // Loopback only, no browsers (Origin), exact Host to defeat DNS rebinding.
    if (req.headers.host !== host || req.headers.origin) return send(403, {ok: false, error: {code: 'E_FORBIDDEN', message: 'denied'}})
    const m = req.url.match(/^\/v1\/([a-z][a-z_]{0,47})$/) // op names include underscores (lease_admit, work_claim, ...)
    if (!m) return send(404, {ok: false, error: {code: 'E_NOT_FOUND', message: 'use /v1/<operation>'}})
    try {
      const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
      let a = {}
      if (req.method === 'POST') {
        check(req.headers['content-type']?.startsWith('application/json'), 'content-type must be application/json')
        let body = ''
        req.setEncoding('utf8')
        for await (const chunk of req) { body += chunk; check(body.length <= LIMITS.requestBytes, 'request too large', 'E_TOO_LARGE') }
        try { a = body ? JSON.parse(body) : {} } catch { throw coded('E_INVALID', 'malformed JSON') }
      } else check(req.method === 'GET' && m[1] === 'version', 'use POST', 'E_UNSUPPORTED')
      const idem = req.headers['idempotency-key']
      check(!idem || /^[\w.:-]{1,128}$/.test(idem), 'invalid Idempotency-Key')
      const data = await core.handle(token, m[1], a, {requestId: rid, idempotencyKey: idem})
      send(200, {ok: true, data})
      if (m[1] === 'shutdown') setTimeout(stop, 50)
    } catch (e) {
      const code = e.code && ERRORS[e.code] ? e.code : 'E_INTERNAL'
      if (code === 'E_INTERNAL') console.error(new Date().toISOString(), rid, e.stack)
      send(ERRORS[code], {ok: false, error: {code, message: code === 'E_INTERNAL' ? 'internal error (see daemon log)' : e.message}})
    }
  })
  const info = {pid: process.pid, port: cfg.port, version: VERSION, started_at: new Date().toISOString()}
  function stop() {
    clearInterval(timer); clearInterval(authTimer); clearTimeout(legTimer)
    server.close()
    try { if (JSON.parse(readFileSync(paths.daemonFile, 'utf8')).pid === process.pid) rmSync(paths.daemonFile) } catch {}
    try { writeJsonAtomic(paths.discovery, discovery(paths, cfg, null)) } catch {}
    core.close()
    setTimeout(() => process.exit(0), 100).unref()
  }
  const tryListen = port => new Promise((ok, fail) => {
    const onErr = e => fail(e)
    server.once('error', onErr)
    server.listen(port, '127.0.0.1', () => { server.off('error', onErr); ok(server.address().port) })
  })
  ;(async () => {
    let port = cfg.port, firstErr = null
    const plan = fallbackPorts(cfg)
    for (let i = 0; i < plan.length; i++) {
      if (i === 1) {
        // Before taking any alternate port, make sure no MrManager daemon is already running (on the configured
        // port, on an earlier fallback, or wherever discovery/daemon.json say). Never start a second daemon.
        if (await anotherDaemonAnswers(paths, plan)) { console.error(`another MrManager daemon is already running; exiting (single instance)`); process.exit(3) }
      }
      try { port = await tryListen(plan[i]); break } catch (e) {
        firstErr ??= e
        if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') { console.error(e.message); process.exit(1) }
        if (plan.length === 1 && e.code === 'EADDRINUSE') { console.error(`another daemon already owns ${host}; exiting (single instance)`); process.exit(3) }
        if (i === plan.length - 1) {
          console.error(plan.length > 1 ? `no usable port: ${firstErr.message}; also tried ${plan.slice(1).join(', ')}` : firstErr.message)
          process.exit(1)
        }
      }
    }
    core.runtime.port = port; host = '127.0.0.1:' + port; info.port = port; info.configured_port = cfg.port
    server.on('error', e => console.error(new Date().toISOString(), 'server error', e.message))
    writeJsonAtomic(paths.daemonFile, info)
    writeJsonAtomic(paths.discovery, discovery(paths, cfg, info))
    core.tick()
    timer = setInterval(core.tick, 60000)
    authTimer = setInterval(() => core.pollAuth(), 30000)
    // Legislative boundaries (slot start, ballot window, closing soon, close) are hit on time, not up to a minute late.
    const legLoop = () => { try { core.legislatureTick() } catch {} legTimer = setTimeout(legLoop, core.legislatureDelayMs()) }
    legTimer = setTimeout(legLoop, core.legislatureDelayMs())
    // One write: a reader that waits for the ready line must also see the fallback notice (two writes can arrive in separate pipe chunks).
    console.log(`MrManager ${VERSION} daemon on http://${host}/v1 (${cfg.mode})` +
      (port !== cfg.port ? `\nfallback port: configured port ${cfg.port} could not be bound (${firstErr?.code}); clients read the live port from discovery` : ''))
  })()
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, stop)
  return {server, core, stop}
}
