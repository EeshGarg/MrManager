// Child-process driver for the concurrency suites (forked by tests/helpers/conc.mjs). Protocol over IPC:
//   parent -> {mode, args}   child prepares (opens DB, loads modules) and replies {ready:true}
//   parent -> {go:true}      child runs the scenario and replies {result} (or {error})
// Each mode returns an async function that is executed only after the barrier, so all children start together.
// Never run by npm test directly (not a *.test.mjs file). Sandbox only: MR_ROOT is always supplied by the parent.
import {resolvePaths} from '../../lib/paths.mjs'
import {open} from '../../lib/store.mjs'
import * as wq from '../../lib/workqueue.mjs'
import * as leases from '../../lib/leases.mjs'
import {acquireLock} from '../../lib/keeper.mjs'
import {createCore} from '../../lib/daemon.mjs'

const MiB = 1048576
const trap = async fn => { try { return {ok: true, v: await fn()} } catch (e) { return {ok: false, code: e.code ?? 'THROWN', message: String(e.message).slice(0, 200)} } }
const dbOf = () => open(resolvePaths(process.env), {migrate: false})
export const SAMPLE = {mem_total_bytes: 10240 * MiB, mem_free_bytes: 10240 * MiB, cpu_load: 0, disk_free_mib: 1000000}

const MODES = {
  // work queue: drain the queue, optionally completing each claimed item. Returns the ids this process claimed (in order).
  'wq-drain': a => { const db = dbOf(); return async () => {
    const got = []
    for (let i = 0; i < 1000; i++) {
      const r = wq.claim(db, {project: a.project, now: a.now, session: a.session, capabilities: ['deterministic'], max_classification: 'L0', ttl_s: 3600})
      if (!r.item) break
      got.push(r.item.id)
      if (a.pace) await new Promise(r => setTimeout(r, a.pace))
      if (a.complete) wq.complete(db, {project: a.project, now: a.now, id: r.item.id, session: a.session, evidence: ['by ' + a.session]})
    }
    return got
  } },
  'wq-enqueue': a => { const db = dbOf(); return async () => {
    const ids = []
    for (let i = 0; i < a.count; i++) ids.push(wq.enqueue(db, {project: a.project, now: a.now, repo_ref: 'r', objective: `${a.tag}-${i}`, required_capability: 'deterministic', priority: i % 6, classification: 'L0'}).item.id)
    return ids
  } },
  // One call against one item; `repeat` retries until it succeeds (used for unblock). Returns the trapped outcome.
  'wq-act': a => { const db = dbOf(); return async () => {
    const call = () => ({
      complete: () => wq.complete(db, {project: a.project, now: a.now, id: a.id, session: a.session, evidence: [a.tag ?? 'e']}),
      update: () => wq.update(db, {project: a.project, now: a.now, id: a.id, session: a.session, ...a.fields}),
      release: () => wq.release(db, {project: a.project, now: a.now, id: a.id, session: a.session}),
      block: () => wq.block(db, {project: a.project, now: a.now, id: a.id, session: a.session, question: a.tag ?? 'q?'}),
      unblock: () => wq.update(db, {project: a.project, now: a.now, id: a.id, unblock: true}),
    })[a.action]()
    const out = []
    for (let i = 0; i < (a.repeat ?? 1); i++) { out.push(await trap(call)); if (out.at(-1).ok && a.repeat) break }
    return out
  } },
  // leases: an ordered list of ops, each {op:'request'|'renew'|'release', ...}. Reports every result and the live-resource invariant after each op.
  'lease-ops': a => { const db = dbOf(); return async () => {
    const res = []
    let lastId = null
    const snap = () => ({mem: db.prepare("SELECT COALESCE(SUM(mem_mib),0) n FROM leases WHERE state IN ('active','yield_requested')").get().n,
      browser: db.prepare("SELECT COUNT(*) n FROM leases WHERE class='browser' AND state IN ('active','yield_requested')").get().n})
    for (const o of a.ops) {
      const now = o.now ?? a.now
      const id = o.id === 'last' ? lastId : o.id
      if (o.op !== 'request' && id == null) continue
      const base = {project: a.project, now, sample: SAMPLE, session: a.session}
      const r = await trap(() => o.op === 'request' ? leases.request(db, {...base, priority: o.priority ?? 3, purpose: 'conc', mem_mib: o.mem_mib ?? 2048, ttl_s: o.ttl_s ?? 600,
          ...(o.class === 'browser' ? {class: 'browser', browser_reuse: true, max_browsers: 1} : {})})
        : o.op === 'renew' ? leases.renew(db, {project: a.project, now, sample: SAMPLE, id, ttl_s: o.ttl_s})
        : leases.release(db, {project: a.project, now, sample: SAMPLE, id}))
      if (o.op === 'request' && r.ok && r.v.lease) lastId = r.v.lease.id
      res.push({o, r, inv: snap()})
    }
    return res
  } },
  // keeper lock: try to acquire once. hold:true keeps the process (and so the lock owner pid) alive after reporting.
  'keeper-lock': a => async () => {
    const r = await trap(() => acquireLock({lockDir: a.lockDir, projectId: a.projectId, root: a.root, staleMs: a.staleMs}))
    if (!r.ok) return {error: r.code + ' ' + r.message, pid: process.pid}
    const v = r.v
    return {acquired: v.acquired, reason: v.reason, takeover: v.takeover ?? null, nonce: v.lock?.nonce ?? null, holderPid: v.holder?.pid ?? null, pid: process.pid}
  },
  // plain HTTP client against the sandbox daemon.
  http: a => async () => {
    const headers = {'Content-Type': 'application/json', Authorization: 'Bearer ' + a.token}
    if (a.key) headers['Idempotency-Key'] = a.key
    const res = await fetch(`http://127.0.0.1:${a.port}/v1/${a.op}`, {method: 'POST', headers, body: JSON.stringify(a.body ?? {}), signal: AbortSignal.timeout(120000)})
    return {status: res.status, json: await res.json()}
  },
  // in-process daemon core on the shared DB (a second "daemon-like" process): handle() calls and tick() loops.
  'core-calls': a => { const core = createCore(resolvePaths(process.env), process.env); return async () => {
    const out = []
    for (const c of a.calls) out.push(await trap(() => c.tick ? core.tick() : core.handle(c.token, c.op, c.body ?? {}, {idempotencyKey: c.key})))
    core.close()
    return out
  } },
}

process.once('message', async m => {
  try {
    const run = await MODES[m.mode](m.args)
    process.send({ready: true})
    process.once('message', async g => {
      if (!g.go) return
      try { const result = await run(); process.send({result}, () => { if (!m.args.hold) process.exit(0) })
        // a holder must outlive its report (the IPC channel is unref'd once no listener remains)
        if (m.args.hold) setInterval(() => {}, 1 << 30)
      } catch (e) { process.send({error: String(e.stack ?? e)}, () => process.exit(1)) }
    })
  } catch (e) { process.send({error: 'prepare: ' + String(e.stack ?? e)}, () => process.exit(1)) }
})
