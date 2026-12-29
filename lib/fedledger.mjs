// Federation ledger: the deterministic state machine replicated by lib/fedraft.mjs. Pure: no I/O, no clock, no randomness.
// Every node applies the same committed commands in the same order, so an atomic claim is simply "the first claim in the log wins".
// Time is the leader's logical clock carried in the command (cmd.t, ms). Nodes never compare wall clocks with each other.
export const CLASSES = ['L0', 'L1', 'L2']          // L3 and L4 never enter the shared ledger
export const LIVE = ['queued', 'claimed']
export const TTL_MIN_MS = 1000, TTL_MAX_MS = 3600000
const KEEP_APPLIED = 5000, KEEP_FINISHED = 1000, KEEP_REPORTS = 240, KEEP_RECORDS = 2000
const idRe = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/
const RECORD_TYPES = ['directive', 'repo', 'knowledge_ref', 'local_run']
const isObj = o => !!o && typeof o === 'object' && !Array.isArray(o)
const size = o => JSON.stringify(o ?? null).length
const no = (code, detail) => ({ok: false, code, ...(detail ? {detail} : {})})
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi

export const newState = voters => ({v: 1, t: 0, members: {voters: [...voters].sort(), learners: []}, leader: null, nodes: {}, tasks: {}, records: {}, reports: {}, applied: []})

export function validMembers(m) {
  if (!isObj(m) || !Array.isArray(m.voters) || !Array.isArray(m.learners) || !m.voters.length) return false
  const all = [...m.voters, ...m.learners]
  return all.every(x => typeof x === 'string' && idRe.test(x)) && new Set(all).size === all.length
}

// What a node offers: {kinds[], max_class, mem_mib, cpus}. Unknown capacity is not capacity.
export function fits(task, node, offer) {
  return task.state === 'queued' && (!task.target || task.target === node) && offer.kinds.includes(task.kind) &&
    CLASSES.indexOf(task.cls) <= CLASSES.indexOf(offer.max_class) && task.need.mem_mib <= offer.mem_mib && task.need.cpus <= offer.cpus
}
export const pick = (st, node, offer) => Object.values(st.tasks).filter(x => fits(x, node, offer))
  .sort((a, b) => a.priority - b.priority || a.seq - b.seq)[0] ?? null
const validOffer = o => isObj(o) && Array.isArray(o.kinds) && o.kinds.length <= 32 && CLASSES.includes(o.max_class) && int(o.mem_mib, 0, 1e9) && int(o.cpus, 0, 1e5)

function requeue(x, why) {
  x.node = null; x.expires = null; x.last_loss = why
  x.state = x.attempts >= x.max_attempts ? 'failed' : 'queued'
}
// Only the holder of the current fence may act. A result that arrives late is still accepted while nobody else was given the task.
const holds = (x, c) => !!x && x.fence === c.fence && ((x.state === 'claimed' && x.node === c.node) || (x.state === 'queued' && x.last_node === c.node))

const OPS = {
  lead(st, c) {   // new leader: every live lease gets a full term again, so a change of clock can never expire a running task early
    st.leader = c.node
    for (const x of Object.values(st.tasks)) if (x.state === 'claimed') x.expires = Math.max(x.expires, st.t + x.ttl)
    return {ok: true}
  },
  members(st, c) { if (!validMembers(c.members)) return no('E_INVALID'); st.members = structuredClone(c.members); return {ok: true} },
  expire(st) {
    let n = 0
    for (const x of Object.values(st.tasks)) if (x.state === 'claimed' && x.expires <= st.t) { requeue(x, 'lease_expired'); n++ }
    return {ok: true, expired: n}
  },
  node(st, c) {
    if (!isObj(c.info) || size(c.info) > 8192) return no('E_INVALID')
    st.nodes[c.node] = {...c.info, seen: st.t}
    return {ok: true}
  },
  submit(st, c, idx) {
    const x = c.task
    if (!isObj(x) || !idRe.test(x.id ?? '') || !idRe.test(x.kind ?? '')) return no('E_INVALID', 'id and kind are required')
    if (!CLASSES.includes(x.cls)) return no('E_CLASSIFIED', 'only L0-L2 work may enter the shared ledger')
    if (!isObj(x.params ?? {}) || size(x.params) > 2048) return no('E_INVALID', 'params')
    if (!int(x.priority ?? 3, 0, 5) || !int(x.need?.mem_mib ?? 512, 0, 1e9) || !int(x.need?.cpus ?? 1, 0, 1e5) || !int(x.max_attempts ?? 3, 1, 20)) return no('E_INVALID', 'priority, need or max_attempts')
    for (const f of ['target', 'operation', 'key']) if (x[f] != null && !idRe.test(x[f])) return no('E_INVALID', f)
    if (st.tasks[x.id]) return {ok: true, id: x.id, duplicate: true}
    // key: at most one live task for the same piece of work, whoever submits it
    if (x.key) { const d = Object.values(st.tasks).find(y => y.key === x.key && LIVE.includes(y.state)); if (d) return {ok: true, id: d.id, duplicate: true} }
    st.tasks[x.id] = {id: x.id, kind: x.kind, params: x.params ?? {}, priority: x.priority ?? 3, cls: x.cls, need: {mem_mib: x.need?.mem_mib ?? 512, cpus: x.need?.cpus ?? 1},
      target: x.target ?? null, operation: x.operation ?? null, key: x.key ?? null, max_attempts: x.max_attempts ?? 3, state: 'queued', node: null, last_node: null, fence: 0, ttl: null, expires: null,
      attempts: 0, progress: null, result: null, seq: idx, submitted_by: c.node, created: st.t, ended: null}
    return {ok: true, id: x.id}
  },
  claim(st, c, idx) {
    if (!validOffer(c.offer) || !int(c.ttl, TTL_MIN_MS, TTL_MAX_MS)) return no('E_INVALID')
    const x = pick(st, c.node, c.offer)
    if (!x) return {ok: true, task: null}
    Object.assign(x, {state: 'claimed', node: c.node, last_node: c.node, fence: idx, ttl: c.ttl, expires: st.t + c.ttl, attempts: x.attempts + 1, progress: null})
    return {ok: true, task: {id: x.id, kind: x.kind, params: x.params, cls: x.cls, need: x.need, operation: x.operation, fence: x.fence, attempts: x.attempts}}
  },
  renew(st, c) {
    const x = st.tasks[c.task]
    if (!x || x.state !== 'claimed' || x.node !== c.node || x.fence !== c.fence) return no('E_FENCED')
    x.expires = st.t + x.ttl
    if (isObj(c.progress) && size(c.progress) <= 1024) x.progress = c.progress
    return {ok: true}
  },
  release(st, c) {   // voluntary return (window closing, restart): does not consume an attempt
    const x = st.tasks[c.task]
    if (!holds(x, c) || x.state !== 'claimed') return no('E_FENCED')
    x.attempts = Math.max(0, x.attempts - 1); requeue(x, 'released')
    return {ok: true}
  },
  finish(st, c) {
    const x = st.tasks[c.task]
    if (x && x.fence === c.fence && x.last_node === c.node && x.state === 'done') return {ok: true, duplicate: true}
    if (!holds(x, c)) return no('E_FENCED')
    if (!isObj(c.result ?? {}) || size(c.result) > 4096) return no('E_INVALID', 'result')
    if (c.success === true) Object.assign(x, {state: 'done', node: c.node, expires: null, result: c.result ?? {}, ended: st.t})
    else { requeue(x, 'failed'); x.result = c.result ?? {}; if (x.state === 'failed') x.ended = st.t }
    return {ok: true, state: x.state}
  },
  cancel(st, c) {
    const x = st.tasks[c.task]
    if (!x || !LIVE.includes(x.state)) return no('E_NOT_FOUND')
    Object.assign(x, {state: 'cancelled', node: null, expires: null, ended: st.t})
    return {ok: true}
  },
  record(st, c) {
    const r = c.record
    if (!isObj(r) || !RECORD_TYPES.includes(r.type) || !idRe.test(r.key ?? '') || size(r.body) > 8192) return no('E_INVALID')
    if (!CLASSES.includes(r.cls)) return no('E_CLASSIFIED', 'only L0-L2 records are replicated')
    const k = r.type + '/' + r.key, cur = st.records[k]
    // optional optimistic concurrency: rev must be the revision the writer read (0 = must not exist)
    if (r.rev !== undefined && r.rev !== (cur?.rev ?? 0)) return no('E_CONFLICT', 'current revision ' + (cur?.rev ?? 0))
    st.records[k] = {type: r.type, key: r.key, cls: r.cls, body: r.body ?? null, rev: (cur?.rev ?? 0) + 1, node: c.node, t: st.t}
    return {ok: true, rev: st.records[k].rev}
  },
  report(st, c) {
    const r = c.report
    if (!isObj(r) || !['operation', 'portfolio'].includes(r.scope) || !idRe.test(r.name ?? '') || !int(r.slot, 0, 1e15) || size(r.body) > 4096) return no('E_INVALID')
    const list = st.reports[r.scope + '/' + r.name] ??= []
    const at = list.findIndex(x => x.node === c.node && x.slot === r.slot), row = {node: c.node, slot: r.slot, body: r.body ?? null}
    if (at >= 0) list[at] = row; else list.push(row)
    if (list.length > KEEP_REPORTS) list.splice(0, list.length - KEEP_REPORTS)
    return {ok: true}
  },
}
export const COMMANDS = Object.keys(OPS)
// Commands a peer may send to the leader. The rest are created by the leader itself or by the machine owner's local CLI.
export const PEER_COMMANDS = ['node', 'submit', 'claim', 'renew', 'release', 'finish', 'record', 'report']

function trim(st) {
  const done = Object.values(st.tasks).filter(x => !LIVE.includes(x.state))
  if (done.length > KEEP_FINISHED) for (const x of done.sort((a, b) => (a.ended ?? 0) - (b.ended ?? 0) || a.seq - b.seq).slice(0, done.length - KEEP_FINISHED)) delete st.tasks[x.id]
  const recs = Object.entries(st.records).filter(([, r]) => r.type === 'local_run')
  if (recs.length > KEEP_RECORDS) for (const [k] of recs.sort((a, b) => a[1].t - b[1].t).slice(0, recs.length - KEEP_RECORDS)) delete st.records[k]
}

// Never throws. The same command id is applied once: a retry after a lost reply returns the first result.
export function apply(st, c, idx) {
  if (!isObj(c) || !Object.hasOwn(OPS, c.op)) return no('E_UNSUPPORTED')
  if (c.id) { const d = st.applied.find(a => a[0] === c.id); if (d) return d[1] }
  if (Number.isFinite(c.t)) st.t = Math.max(st.t, c.t)
  let r
  try { r = OPS[c.op](st, c, idx) } catch (e) { r = no('E_INTERNAL', String(e?.message).slice(0, 200)) }
  if (c.id) { st.applied.push([c.id, r]); if (st.applied.length > KEEP_APPLIED) st.applied.splice(0, st.applied.length - KEEP_APPLIED) }
  if (c.op === 'finish' || c.op === 'record' || c.op === 'cancel') trim(st)
  return r
}
