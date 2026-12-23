// Authentication-failure watch + circuit breaker for Playwright-launched Chromium (Windows 4625 failed logons, 4740 lockouts).
// Read-only: it never changes auth/lockout policy, never elevates, never touches the browser. It only reports and (via onTrip)
// lets the coordinator publish a sanitized notice and set a browser hold. Time is in seconds.
// Pure logic (createAuthWatch) is separate from the probe (defaultProbe), so tests inject fake probe results.
//
// probe() resolves to {security: {readable: bool, events: RawEvent[]}, processes: RawProc[]}
//   RawEvent: {t, id, status?, substatus?, logon_type?, image?, current?}   (extra fields are dropped)
//   RawProc : {pid, image, path?, top_level?, profile?}                      (profile string is hashed, never stored)
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'

export const DEFAULT_POLICY = Object.freeze({threshold: 3, window_s: 600, cooldown_s: 3600, max_launch_per_min: 30, correlate_s: 120})
const KEEP_S = 86400, MAX_EVENTS = 1000, MAX_LAUNCHES = 5000
const PROBE_TIMEOUT = 20000

const HEX = /^0x[0-9a-f]{1,8}$/i
const BUILD = /^chromium(?:_headless_shell)?-\d{1,8}$/i
const IMAGE = /^[A-Za-z0-9._-]{1,64}$/
const pwRe = /[\\/]ms-playwright[\\/](chromium(?:_headless_shell)?-\d{1,8})(?:[\\/]|$)/i
const hex = v => typeof v === 'string' && HEX.test(v) ? v.toLowerCase() : null
const baseName = p => String(p ?? '').split(/[\\/]/).pop()

// Reduces a raw record to the allowed fields only. Everything else (user, workstation, IP, SID, path prefix) is dropped.
export function normalizeEvent(e) {
  if (!e || typeof e !== 'object' || !Number.isFinite(e.t) || (e.id !== 4625 && e.id !== 4740)) return null
  const path = String(e.path ?? e.image ?? '')
  const m = pwRe.exec(path)
  const b = baseName(path)
  const lt = Number.isInteger(e.logon_type) && e.logon_type >= 0 && e.logon_type <= 12 ? e.logon_type : null
  return {
    t: e.t, id: e.id, status: hex(e.status), substatus: hex(e.substatus), logon_type: lt,
    image: IMAGE.test(b) ? b : null, playwright: !!m, build: m ? m[1].toLowerCase() : null, current: e.current === true,
  }
}

const profileKey = p => p ? createHash('sha256').update(String(p).toLowerCase()).digest('hex').slice(0, 12) : null

function normalizeProc(p) {
  if (!p || typeof p !== 'object' || !Number.isInteger(p.pid)) return null
  const m = pwRe.exec(String(p.path ?? ''))
  if (!m) return null
  return {pid: p.pid, build: m[1].toLowerCase(), top_level: p.top_level === true, profile: profileKey(p.profile)}
}

export function buildNotice(trip) {
  const ev = trip.evidence
  return `AUTHWATCH OPEN: ${trip.reason}. Browser automation on Windows should be held. ` +
    `failures=${ev.failed_logons} lockouts=${ev.lockouts} launches_last_min=${ev.launches_last_min} builds=${ev.builds.join(',') || 'none'}. Owner reset required.`
}

const E = (code, msg) => Object.assign(new Error(msg), {code})

// onTrip({state, reason, evidence, tripped_at, notice}) is called once per transition into open (sync or async; errors are swallowed
// and surfaced as state.hook_error). onReset({state, from}) is called on owner-reset transitions.
export function createAuthWatch({probe = defaultProbe, now = () => Date.now() / 1000, policy = {}, onTrip = null, onReset = null} = {}) {
  const P = {...DEFAULT_POLICY, ...Object.fromEntries(Object.entries(policy).filter(([, v]) => Number.isFinite(v) && v >= 0))}
  let state = 'closed', reason = null, tripped_at = null, resetAt = -Infinity, halfAt = null
  let events = [], seen = new Set(), launches = [], pids = new Set(), runningAt = [], profiles = new Map()
  let readable = null, lastPoll = null, probeErr = null, hookErr = null, cleanPollsSinceHalf = 0
  let evidence = emptyEvidence()

  function emptyEvidence() { return {failed_logons: 0, lockouts: 0, launches_last_min: 0, distinct_profiles_last_min: 0, builds: [], codes: []} }

  function running(t) { return runningAt.some(x => Math.abs(x - t) <= P.correlate_s) || events.some(e => e.playwright && Math.abs(e.t - t) <= P.correlate_s) }

  function evaluate(t) {
    const fresh = events.filter(e => e.t > resetAt)
    const fails = fresh.filter(e => e.id === 4625 && e.playwright && e.t >= t - P.window_s && e.t <= t + P.correlate_s)
    const locks = fresh.filter(e => e.id === 4740 && e.current && running(e.t))
    const l1 = launches.filter(x => x.t > t - 60 && x.t > resetAt)
    const ev = {
      failed_logons: fails.length, lockouts: locks.length, launches_last_min: l1.length,
      distinct_profiles_last_min: new Set(l1.map(x => x.profile).filter(Boolean)).size,
      builds: [...new Set([...fails, ...locks].map(e => e.build).filter(Boolean))].sort(),
      codes: [...new Set(fails.map(e => e.substatus ?? e.status).filter(Boolean))].sort(),
    }
    const need = state === 'half_open' ? 1 : P.threshold
    let why = null
    if (locks.length) why = 'account lockout (4740) correlated with ms-playwright browser activity'
    else if (fails.length >= need) why = `${fails.length} failed logons (4625) from ms-playwright browsers within ${P.window_s}s`
    else if (readable === false && l1.length > P.max_launch_per_min) why = `browser launch rate ${l1.length}/min exceeds ${P.max_launch_per_min}/min (Security log unreadable; process fallback)`
    return {ev, why}
  }

  function prune(t) {
    events = events.filter(e => e.t >= t - KEEP_S).slice(-MAX_EVENTS)
    launches = launches.filter(x => x.t >= t - KEEP_S).slice(-MAX_LAUNCHES)
    runningAt = runningAt.filter(x => x >= t - KEEP_S).slice(-MAX_LAUNCHES)
    seen = new Set(events.map(keyOf))
  }
  const keyOf = e => `${e.t}|${e.id}|${e.status}|${e.substatus}|${e.logon_type}|${e.image}|${e.build}`

  function snapshot() {
    return {
      state, reason, tripped_at, evidence, mode: readable ? 'security_log' : readable === false ? 'process_fallback' : 'unknown',
      security_log_readable: readable, half_open_at: halfAt, cooldown_s: P.cooldown_s,
      cooldown_remaining_s: state === 'open' && tripped_at != null ? Math.max(0, Math.ceil(tripped_at + P.cooldown_s - now())) : 0,
      policy: {...P}, last_poll: lastPoll, probe_error: probeErr, hook_error: hookErr,
    }
  }

  async function poll() {
    const t = now()
    let res = null
    try { res = await probe({since: t - KEEP_S}); probeErr = null } catch (e) { probeErr = 'probe failed: ' + String(e?.code ?? e?.name ?? 'error').slice(0, 40) }
    const newEvents = []
    if (res && typeof res === 'object') {
      readable = res.security?.readable === true
      for (const raw of readable && Array.isArray(res.security.events) ? res.security.events : []) {
        const e = normalizeEvent(raw)
        if (!e) continue
        const k = keyOf(e)
        if (seen.has(k)) continue
        seen.add(k); events.push(e); newEvents.push(e)
      }
      const procs = (Array.isArray(res.processes) ? res.processes : []).map(normalizeProc).filter(Boolean)
      if (procs.length) runningAt.push(t)
      const live = new Set()
      for (const p of procs) {
        live.add(p.pid)
        if (p.top_level && !pids.has(p.pid)) launches.push({t, profile: p.profile, build: p.build})
      }
      pids = live
    }
    prune(t)
    lastPoll = t
    const {ev, why} = evaluate(t)
    evidence = ev
    if (state === 'half_open') cleanPollsSinceHalf += why ? 0 : 1
    let trip = null
    if (why && state !== 'open') {
      state = 'open'; reason = why; tripped_at = t; halfAt = null; cleanPollsSinceHalf = 0
      trip = {state, reason, evidence: ev, tripped_at, notice: null}
      trip.notice = buildNotice(trip)
    }
    const snap = snapshot()
    if (trip && onTrip) {
      try { await onTrip(trip); hookErr = null } catch (e) { hookErr = 'onTrip failed: ' + String(e?.code ?? e?.name ?? 'error').slice(0, 40) }
      snap.hook_error = hookErr
    }
    return {events: newEvents, state: snap}
  }

  // Owner-only action (auth enforced by the op layer). open -> half_open needs the cooldown; half_open -> closed needs a clean poll
  // since entering half_open. Never called by poll(), so the breaker cannot auto-close.
  async function reset() {
    const t = now()
    const from = state
    if (state === 'closed') return {ok: true, changed: false, state: snapshot()}
    if (state === 'open') {
      if (tripped_at != null && t < tripped_at + P.cooldown_s) throw E('E_COOLDOWN', `cooldown not elapsed (${Math.ceil(tripped_at + P.cooldown_s - t)}s left)`)
      state = 'half_open'; halfAt = t; resetAt = t; cleanPollsSinceHalf = 0
    } else {
      if (cleanPollsSinceHalf < 1) throw E('E_NOT_CLEAN', 'half_open needs at least one clean poll before closing')
      state = 'closed'; reason = null; tripped_at = null; halfAt = null; resetAt = t; evidence = emptyEvidence()
    }
    if (onReset) { try { await onReset({state, from}); hookErr = null } catch (e) { hookErr = 'onReset failed: ' + String(e?.code ?? e?.name ?? 'error').slice(0, 40) } }
    return {ok: true, changed: true, state: snapshot()}
  }

  // Direct, validated restore of persisted breaker state (see serializeState). Fails SAFE: any malformed, unknown-version or
  // inconsistent input opens the breaker with reason 'restore_invalid' (cooldown starts now); it never yields closed. Restore never
  // weakens: if this breaker is already stricter than `saved` (open > half_open > closed) the current state is kept. Runs no hooks;
  // the caller re-asserts the browser hold from the returned state. Evidence is not restored; it is re-derived by the next poll.
  function restore(saved) {
    const bad = validateSaved(saved)
    const t = now()
    let target
    if (bad) target = {state: 'open', reason: 'restore_invalid', tripped_at: t, half_open_at: null}
    else target = {state: saved.state, reason: saved.reason ?? null, tripped_at: saved.tripped_at ?? null, half_open_at: saved.half_open_at ?? null}
    if (SEVERITY[target.state] < SEVERITY[state]) return {ok: true, applied: false, valid: !bad, state: snapshot()}
    if (target.state === state && state === 'open' && tripped_at != null && target.tripped_at != null) target.tripped_at = Math.min(tripped_at, target.tripped_at)
    state = target.state; reason = target.reason; tripped_at = target.tripped_at; halfAt = target.half_open_at
    resetAt = state === 'half_open' ? halfAt : -Infinity
    cleanPollsSinceHalf = 0
    if (state !== 'closed') evidence = emptyEvidence()
    return {ok: true, applied: true, valid: !bad, error: bad, state: snapshot()}
  }

  // Versioned persistable form of the breaker core; the daemon adds its own bookkeeping fields next to it.
  function serializeState() { return {version: STATE_VERSION, state, reason, tripped_at, half_open_at: halfAt} }

  return {poll, reset, restore, serializeState, state: snapshot}
}

export const STATE_VERSION = 1
const SEVERITY = {closed: 0, half_open: 1, open: 2}
const SAVED_KEYS = new Set(['version', 'state', 'reason', 'tripped_at', 'half_open_at', 'saved_at', 'last_reset', 'restored_from'])
const nonNegNum = v => typeof v === 'number' && Number.isFinite(v) && v >= 0

// Returns null when `saved` is a valid persisted state, else a short error code. Files written before versioning (no `version` key) are
// accepted as legacy only if they pass the same checks; any other version is rejected.
export function validateSaved(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return 'not_an_object'
  if (Object.keys(saved).some(k => !SAVED_KEYS.has(k))) return 'unknown_field'
  if (saved.version !== undefined && saved.version !== STATE_VERSION) return 'unknown_version'
  if (!(saved.state in SEVERITY) || !Object.hasOwn(SEVERITY, saved.state)) return 'bad_state'
  if (saved.reason != null && (typeof saved.reason !== 'string' || saved.reason.length > 500)) return 'bad_reason'
  if (saved.state === 'closed') return saved.tripped_at == null && saved.half_open_at == null && saved.reason == null ? null : 'closed_with_trip_data'
  if (!nonNegNum(saved.tripped_at)) return 'bad_tripped_at'
  if (saved.state === 'open') return saved.half_open_at == null ? null : 'open_with_half_open_at'
  return nonNegNum(saved.half_open_at) && saved.half_open_at >= saved.tripped_at ? null : 'bad_half_open_at'
}

// ---- default probe (Windows, read-only, non-elevated) ----
// Get-WinEvent with a FilterHashtable reports "No events were found" even when the log is not readable, so readability is checked with
// an unfiltered -MaxEvents 1 read first. Only the fields we keep are emitted; the current account is compared inside PowerShell and
// emitted as a boolean. No shell is used; the script is a fixed constant (no interpolation of caller input except an integer lookback).
const PS = lookbackS => `
$ErrorActionPreference='Stop'
$out=@{security=@{readable=$false;events=@()};processes=@()}
try { $null=Get-WinEvent -LogName Security -MaxEvents 1; $out.security.readable=$true } catch {}
if($out.security.readable){
 try{
  $me=$env:USERNAME
  $ev=@(Get-WinEvent -FilterHashtable @{LogName='Security';Id=4625,4740;StartTime=(Get-Date).AddSeconds(-${Math.floor(lookbackS)})} -MaxEvents 500 -ErrorAction Stop)
  $out.security.events=@($ev|ForEach-Object{
   $x=[xml]$_.ToXml(); $d=@{}; foreach($n in $x.Event.EventData.Data){$d[$n.Name]=$n.'#text'}
   $r=@{t=[DateTimeOffset]::new($_.TimeCreated).ToUnixTimeSeconds();id=[int]$_.Id}
   if($_.Id -eq 4625){$r.status=$d['Status'];$r.substatus=$d['SubStatus'];$r.logon_type=[int]$d['LogonType'];$r.path=$d['ProcessName'];$r.current=($d['TargetUserName'] -eq $me)}
   else{$r.current=($d['TargetUserName'] -eq $me)}
   $r})
 }catch{ if($_.Exception.Message -notlike 'No events were found*'){throw} }
}
$out.processes=@(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'"|Where-Object{$_.ExecutablePath -like '*ms-playwright*'}|ForEach-Object{
 $c=[string]$_.CommandLine; $p=$null; if($c -match '--user-data-dir=("([^"]+)"|(\\S+))'){$p=if($Matches[2]){$Matches[2]}else{$Matches[3]}}
 @{pid=[int]$_.ProcessId;path=$_.ExecutablePath;top_level=($c -notmatch '--type=');profile=$p}})
$out|ConvertTo-Json -Compress -Depth 6`

export function defaultProbe({since} = {}, {platform = process.platform, run = runPs} = {}) {
  if (platform !== 'win32') return Promise.resolve({security: {readable: false, events: []}, processes: []})
  const lookback = Math.min(KEEP_S, Math.max(60, Math.floor(Date.now() / 1000 - (Number.isFinite(since) ? since : Date.now() / 1000 - 3600))))
  return run(PS(lookback)).then(parseProbe)
}

export function parseProbe(text) {
  const o = JSON.parse(String(text ?? '').trim() || '{}')
  const arr = v => v == null ? [] : Array.isArray(v) ? v : [v]
  return {security: {readable: o.security?.readable === true, events: arr(o.security?.events)}, processes: arr(o.processes)}
}

function runPs(script) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {timeout: PROBE_TIMEOUT, windowsHide: true, maxBuffer: 4 * 1024 * 1024},
      (err, out) => err ? reject(err) : resolve(out))
  })
}

// ---- ops ----
export const OPS_FRAGMENT = {
  auth_watch: {auth: 'any', desc: 'Read-only: authentication-failure circuit breaker state for ms-playwright browsers (state, reason, evidence counts, tripped_at). Pass poll=true to probe now.',
    input: {type: 'object', properties: {poll: {type: 'boolean'}}, required: [], additionalProperties: false}},
  auth_watch_reset: {auth: 'owner', mutation: true, desc: 'Owner only: open -> half_open after the cooldown; half_open -> closed after a clean poll. Never automatic.',
    input: {type: 'object', properties: {}, required: [], additionalProperties: false}},
}

// db is accepted for symmetry with the other handler factories; breaker state is in memory and re-derived from the log/process probe.
export function createHandlers({db, now, watch} = {}) {
  void db; void now
  return {
    auth_watch: (ctx, a = {}) => a.poll === true ? watch.poll().then(r => r.state) : watch.state(),
    auth_watch_reset: () => watch.reset(),
  }
}
