// `mr beat` and `mr lease-run`: the two cheap commands a project session uses during real work.
//  - beat: one local call that registers the session if needed and renews its liveness, optionally declaring a ttl (docs/LEGISLATURE.md 2a).
//  - lease-run: take an advisory execution lease, run one program, renew while it runs, always release, report the result.
// Neither calls a model, neither fabricates activity: a lease is requested only for a program that actually starts, and the daemon still
// applies every lease rule (live non-keeper AI session, measured free memory, reserve, priority, browser hold). The lease stays advisory.
import {spawn} from 'node:child_process'
import {resolve} from 'node:path'
import {spawnPlan} from './localrun.mjs'

export const BEAT_DEFAULT_TTL_S = 600
export const BEAT_MAX_TTL_S = 900        // declared-liveness ceiling; the heartbeat op schema enforces the same value
const SESSION_RE = /^[a-zA-Z0-9_-]{1,64}$/
export const TRANSIENT_DENIALS = new Set(['telemetry_unknown', 'memory_floor'])

// deps: {heartbeat(session, ttl_s) -> {expires}, register(session) -> registration}. A project key or session the daemon does not know
// triggers exactly one registration and one more heartbeat.
export async function beat({session, ttl_s = BEAT_DEFAULT_TTL_S, heartbeat, register}) {
  if (!SESSION_RE.test(String(session ?? ''))) return {ok: false, refused: 'invalid_session', detail: 'session must match [a-zA-Z0-9_-]{1,64}'}
  if (!Number.isInteger(ttl_s) || ttl_s < 30 || ttl_s > BEAT_MAX_TTL_S) return {ok: false, refused: 'invalid_ttl', detail: `ttl must be an integer from 30 to ${BEAT_MAX_TTL_S} seconds`}
  let registered = false
  const again = async () => {
    const reg = await register(session)
    registered = true
    if (reg?.status && !['REGISTERED', 'DEGRADED', 'QUEUED'].includes(reg.status)) return {ok: false, refused: 'not_registered', status: reg.status, detail: reg.next ?? 'the project is not approved to register sessions'}
    return null
  }
  try {
    let r
    try { r = await heartbeat(session, ttl_s) } catch (e) {
      if (!['E_NOT_REGISTERED', 'E_AUTH'].includes(e?.code)) throw e
      const bad = await again(); if (bad) return bad
      r = await heartbeat(session, ttl_s)
    }
    return {ok: true, session, registered, ttl_s, expires: r?.expires ?? null}
  } catch (e) { return {ok: false, refused: String(e?.code ?? 'daemon_unreachable'), detail: String(e?.message ?? '').slice(0, 200)} }
}

const errCode = e => String(e?.code ?? 'daemon_unreachable')

// deps: callOp(name,args) (project token), spawnFn, timers {every(ms, fn) -> cancel, sleep(ms)}, mono(): ms, log(msg).
export async function leaseRun({program, args = [], root = '.', session, priority = 3, purpose, cpu_pct = 0, mem_mib = 0, disk_mib = 0, io = 'low', ttl_s = 120, wait_s = 60, poll_s = 5,
  callOp, spawnFn = spawn, timers, mono = () => performance.now(), log = () => {}, platform = process.platform}) {
  if (!SESSION_RE.test(String(session ?? ''))) return {ok: false, refused: 'invalid_session', detail: 'pass --session ID (the id used with mr beat)', exit: 2}
  const plan = spawnPlan(program, args, {platform})
  if (!plan.ok) return {ok: false, refused: plan.reason, ...(plan.detail ? {detail: plan.detail} : {}), exit: 2}
  const purposeText = String(purpose ?? `run ${String(program).split(/[\\/]/).pop()}`).slice(0, 128)
  const req = {session, priority, purpose: purposeText, cpu_pct, mem_mib, disk_mib, io, ttl_s}
  // The lease ttl may be longer than the longest liveness a session can declare, so the declared value and the renew period are capped.
  const live_ttl = Math.min(BEAT_MAX_TTL_S, Math.max(30, ttl_s))
  let req_r
  const queued_from = mono()
  // A denial for a passing condition (no measurement yet, e.g. just after a daemon restart, or free memory below the
  // floor) is asked again within --wait. The daemon still decides every time; nothing is assumed free. Other denials end at once.
  const transient = r => r?.decision === 'denied' && r.reasons?.length > 0 && r.reasons.every(x => TRANSIENT_DENIALS.has(x))
  for (;;) {
    try {
      await callOp('heartbeat', {session, ttl_s: live_ttl})   // the lease guard needs a live session; this is real work starting
      req_r = await callOp('lease_request', req)
    } catch (e) { return {ok: false, refused: errCode(e), detail: String(e?.message ?? '').slice(0, 200), exit: 3} }
    if (!transient(req_r) || (mono() - queued_from) / 1000 + poll_s > wait_s) break
    log(`lease denied (${req_r.reasons.join(',')}); asking again in ${poll_s} s`)
    await timers.sleep(poll_s * 1000)
  }
  const id = req_r?.lease?.id
  const release = async () => { try { await callOp('lease_release', {id}); return true } catch { return false } }
  if (req_r?.decision === 'denied' || !id) return {ok: false, refused: 'lease_denied', reasons: req_r?.reasons ?? [], waited_s: Math.round(mono() - queued_from) / 1000, exit: 3}
  let state = req_r.decision === 'granted' ? 'active' : 'queued'
  while (state === 'queued') {
    if ((mono() - queued_from) / 1000 >= wait_s) { await release(); return {ok: false, refused: 'lease_queue_timeout', lease_id: id, reasons: req_r.reasons ?? [], waited_s: Math.round((mono() - queued_from)) / 1000, released: true, exit: 3} }
    await timers.sleep(poll_s * 1000)
    try {
      await callOp('lease_renew', {id}); await callOp('heartbeat', {session, ttl_s: live_ttl})
      const l = (await callOp('lease_list', {})).leases?.find(x => x.id === id)
      state = l ? l.state : 'gone'
    } catch (e) { await release(); return {ok: false, refused: errCode(e), lease_id: id, released: true, exit: 3} }
    if (state === 'gone') return {ok: false, refused: 'lease_lost', lease_id: id, exit: 3}
  }
  const notes = {renewals: 0, renew_failures: 0, yield_requested: false}
  const every = Math.max(10, Math.floor(Math.min(ttl_s, BEAT_MAX_TTL_S) / 3)) * 1000
  const cancel = timers.every(every, async () => {
    try {
      const r = await callOp('lease_renew', {id}); await callOp('heartbeat', {session, ttl_s: live_ttl})
      if (r?.ok) notes.renewals++; else { notes.renew_failures++; log(`lease ${id} could not be renewed (state ${r?.state ?? 'unknown'})`) }
      if (r?.state === 'yield_requested' && !notes.yield_requested) { notes.yield_requested = true; log(`lease ${id}: a higher-priority job asked this one to yield (advisory; the program keeps running)`) }
    } catch (e) { notes.renew_failures++; log(`lease ${id} renew failed: ${errCode(e)}`) }
  })
  const t0 = mono()
  const res = await new Promise(done => {
    let child
    try { child = spawnFn(plan.file, plan.args, {...plan.options, cwd: resolve(root), stdio: 'inherit', shell: false}) } catch (e) { return done({spawn_error: String(e?.code ?? 'spawn_failed')}) }
    child.once('error', e => done({spawn_error: String(e?.code ?? 'spawn_failed')}))
    child.once('close', (code, signal) => done({code, signal}))
  })
  cancel()
  const released = await release()
  const wall_s = Math.round(mono() - t0) / 1000
  if (res.spawn_error) return {ok: false, refused: 'spawn_failed', detail: res.spawn_error, lease_id: id, released, exit: 127}
  const exit_status = Number.isInteger(res.code) ? res.code : -1
  return {ok: exit_status === 0, lease_id: id, wall_s, exit_status, ...(res.signal ? {signal: res.signal} : {}), ...notes, released, purpose: purposeText,
    exit: exit_status === 0 ? 0 : (exit_status > 0 && exit_status < 256 ? exit_status : 1)}
}
