// Persistent work queue so AI work survives provider exhaustion. Items carry enough state (objective, completed/remaining
// steps, evidence) for any later session of the SAME project to resume. Advisory bookkeeping only: nothing here runs,
// dispatches or kills anything. Time is in seconds. Mirrors lib/leases.mjs (MIGRATION_SQL / OPS_FRAGMENT / createHandlers).
import {coded} from './schema.mjs'

export const MODE = 'advisory'
export const CLASSES = ['L0', 'L1', 'L2', 'L3', 'L4']          // higher number = more sensitive; caller must DECLARE clearance
export const STATES = ['queued', 'claimed', 'blocked', 'done', 'abandoned']
export const CAPABILITIES = ['model:any', 'model:strong', 'deterministic']
export const DEFAULT_TTL_S = 900
export const MAX_ACTIVE_PER_PROJECT = 500
export const LIMITS = {objective: 1000, step: 300, steps: 50, evidence: 20, evidenceLen: 200, deps: 20, question: 500, repo_ref: 64, branch: 100, listMax: 200}
const NONTERMINAL = "('queued','claimed','blocked')"

export const MIGRATION_SQL = `CREATE TABLE work_items(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, repo_ref TEXT NOT NULL, branch TEXT, objective TEXT NOT NULL,
     completed_steps TEXT NOT NULL DEFAULT '[]', remaining_steps TEXT NOT NULL DEFAULT '[]', evidence TEXT NOT NULL DEFAULT '[]',
     required_capability TEXT NOT NULL, priority INTEGER NOT NULL, depends_on TEXT NOT NULL DEFAULT '[]', classification TEXT NOT NULL DEFAULT 'L0',
     state TEXT NOT NULL DEFAULT 'queued', claimed_by TEXT, claim_expires INTEGER, question TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX work_items_ready ON work_items(project, state, priority, id);`

// ---- ops (same format as lib/ops.mjs; auth agent = project key, not owner) ----
// NOTE: lib/schema.mjs validate() has no 'array' branch yet, so array schemas below are documentation until one is added.
// Every function in this module re-validates its own input, so it is safe regardless.
const S = (extra = {}) => ({type: 'string', maxLength: 256, ...extra})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const arr = (items, maxItems) => ({type: 'array', items, maxItems})
const label = S({maxLength: 64, pattern: '^[a-zA-Z0-9_-]{1,64}$'})
const repoRef = S({maxLength: 64, pattern: '^[a-zA-Z0-9_.@-]{1,64}$'})
const branch = S({maxLength: 100, pattern: '^[a-zA-Z0-9_.-][a-zA-Z0-9_./-]{0,99}$'})
const cap = S({enum: CAPABILITIES})
const klass = S({enum: CLASSES})
const steps = arr(S({maxLength: LIMITS.step}), LIMITS.steps)
const evidence = arr(S({maxLength: LIMITS.evidenceLen}), LIMITS.evidence)
const deps = arr(I(1, 1e12), LIMITS.deps)
const prio = I(0, 5)
const wid = I(1, 1e12)
export const OPS_FRAGMENT = {
  work_enqueue: {auth: 'project', mutation: true, desc: 'Queue a resumable work item for this project (repo_ref is an opaque label, never a path). Priority 0 is highest.',
    input: obj({repo_ref: repoRef, branch, objective: S({maxLength: LIMITS.objective}), completed_steps: steps, remaining_steps: steps, evidence, required_capability: cap, priority: prio,
      depends_on: deps, classification: klass}, ['repo_ref', 'objective', 'required_capability', 'priority', 'classification'])},
  work_update: {auth: 'project', mutation: true, desc: 'Update progress on an own-project item (steps, evidence, priority, deps, objective); unblock:true returns a blocked item to the queue',
    input: obj({id: wid, session: label, branch, objective: S({maxLength: LIMITS.objective}), completed_steps: steps, remaining_steps: steps, evidence, priority: prio, depends_on: deps, unblock: {type: 'boolean'}}, ['id'])},
  work_claim: {auth: 'project', mutation: true, desc: 'Atomically claim the highest-priority ready own-project item that matches the DECLARED capabilities and clearance. Clearance is never inferred.',
    input: obj({session: label, capabilities: arr(cap, 3), max_classification: klass, ttl_s: I(30, 86400), pool_available: {type: 'boolean'}}, ['session', 'capabilities', 'max_classification'])},
  work_release: {auth: 'project', mutation: true, desc: 'Return a claimed item to the queue (optionally recording progress); claimant session only', input: obj({id: wid, session: label, completed_steps: steps, remaining_steps: steps, evidence}, ['id', 'session'])},
  work_complete: {auth: 'project', mutation: true, desc: 'Mark a claimed item done; claimant session only', input: obj({id: wid, session: label, evidence}, ['id', 'session'])},
  work_block: {auth: 'project', mutation: true, desc: 'Block an item with a question for morning review; claimant session if claimed', input: obj({id: wid, session: label, question: S({maxLength: LIMITS.question})}, ['id', 'question'])},
  work_list: {auth: 'project', desc: 'Own-project items, optionally filtered by state', input: obj({state: S({enum: STATES}), limit: I(1, LIMITS.listMax)})},
  work_blockers: {auth: 'project', desc: 'Own-project blocked items with their questions for morning review', input: obj()},
}

// ---- helpers ----
const err = (code, msg) => coded(code, msg)
const row = (db, sql, ...a) => db.prepare(sql).get(...a)
const rows = (db, sql, ...a) => db.prepare(sql).all(...a)
function savepointTx(db, fn) {
  if (db.isTransaction) {
    db.exec('SAVEPOINT mrwork')
    try { const r = fn(); db.exec('RELEASE mrwork'); return r } catch (e) { db.exec('ROLLBACK TO mrwork'); db.exec('RELEASE mrwork'); throw e }
  }
  db.exec('BEGIN IMMEDIATE')
  try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
}
const projRe = /^[a-z][a-z0-9-]{0,39}$/, labelRe = /^[a-zA-Z0-9_-]{1,64}$/, refRe = /^[a-zA-Z0-9_.@-]{1,64}$/, branchRe = /^[a-zA-Z0-9_.-][a-zA-Z0-9_./-]{0,99}$/
const int = (v, lo, hi, what) => { if (!Number.isSafeInteger(v) || v < lo || v > hi) throw err('E_INVALID', what + ' out of range'); return v }
const str = (v, max, what, {min = 1} = {}) => { if (typeof v !== 'string' || v.length < min || v.length > max) throw err('E_INVALID', 'invalid ' + what); return v }
const list = (v, maxN, maxLen, what) => {
  if (!Array.isArray(v) || v.length > maxN) throw err('E_INVALID', what + ' must be an array of at most ' + maxN)
  for (const s of v) if (typeof s !== 'string' || s.length > maxLen) throw err('E_INVALID', what + ' entries must be strings of at most ' + maxLen + ' chars')
  return v
}
const ids = (v, what) => {
  if (!Array.isArray(v) || v.length > LIMITS.deps) throw err('E_INVALID', what + ' must be an array of at most ' + LIMITS.deps)
  for (const n of v) int(n, 1, 1e12, what)
  return [...new Set(v)]
}
const lvl = c => { const i = CLASSES.indexOf(c); if (i < 0) throw err('E_INVALID', 'invalid classification'); return i }
const cleanRef = ref => { if (typeof ref !== 'string' || !refRe.test(ref) || /^[a-zA-Z]:/.test(ref)) throw err('E_INVALID', 'repo_ref must be an opaque label, not a path'); return ref }
const cleanBranch = b => { if (typeof b !== 'string' || !branchRe.test(b) || b.includes('..')) throw err('E_INVALID', 'invalid branch'); return b }
const proj = p => { if (!projRe.test(p || '')) throw err('E_INVALID', 'invalid project'); return p }
const sess = s => { if (typeof s !== 'string' || !labelRe.test(s)) throw err('E_INVALID', 'invalid session'); return s }
const J = (v, ...lim) => JSON.stringify(v)
export const out = r => r && ({...r, completed_steps: JSON.parse(r.completed_steps), remaining_steps: JSON.parse(r.remaining_steps), evidence: JSON.parse(r.evidence), depends_on: JSON.parse(r.depends_on)})
const get = (db, id) => out(row(db, 'SELECT * FROM work_items WHERE id=?', id))
// Cross-project access is reported as not-found so ids of other projects cannot be probed.
function owned(db, project, id) {
  const r = get(db, int(id, 1, 1e12, 'id'))
  if (!r || r.project !== project) throw err('E_NOT_FOUND', 'work item not found')
  return r
}
const claimant = (r, session) => { if (r.state === 'claimed' && r.claimed_by !== sess(session)) throw err('E_FORBIDDEN', 'item is claimed by another session') }
const live = (r, what) => { if (r.state === 'done' || r.state === 'abandoned') throw err('E_CONFLICT', 'item is ' + r.state + '; cannot ' + what) }

// Expired claims return to the queue (attempts is already counted at claim time).
export function expire(db, now, project) {
  const sql = "SELECT id FROM work_items WHERE state='claimed' AND claim_expires<=?" + (project ? ' AND project=?' : '')
  const ex = project ? rows(db, sql, now, project) : rows(db, sql, now)
  for (const {id} of ex) db.prepare("UPDATE work_items SET state='queued', claimed_by=NULL, claim_expires=NULL, updated=? WHERE id=? AND state='claimed'").run(now, id)
  return ex.map(r => r.id)
}

// A capability is satisfied by an equal declaration; model:strong also covers model:any. 'deterministic' is never implied by model caps.
export function satisfies(declared, required) {
  if (declared.includes(required)) return true
  return required === 'model:any' && declared.includes('model:strong')
}
const needsModel = c => c.startsWith('model:')
const depsDone = (db, project, depends) => depends.every(d => row(db, "SELECT 1 x FROM work_items WHERE id=? AND project=? AND state='done'", d, project))

// ---- operations ----
export function enqueue(db, o) {
  const project = proj(o.project), now = int(o.now, 0, 1e12, 'now')
  if (!CAPABILITIES.includes(o.required_capability)) throw err('E_INVALID', 'invalid required_capability')
  // The tier floor (o.floor: 'L3'/'L4'/null) is applied here, in the one function that writes a classification, so no caller
  // (handler or internal enqueue such as the scheduler's diagnosis item) can store a level below it. Raised, never lowered.
  if (o.floor != null && lvl(o.floor) > lvl(o.classification)) o = {...o, classification: o.floor}
  lvl(o.classification)
  const depends = ids(o.depends_on ?? [], 'depends_on')
  const rec = {
    repo_ref: cleanRef(o.repo_ref), branch: o.branch == null ? null : cleanBranch(o.branch), objective: str(o.objective, LIMITS.objective, 'objective'),
    completed: list(o.completed_steps ?? [], LIMITS.steps, LIMITS.step, 'completed_steps'), remaining: list(o.remaining_steps ?? [], LIMITS.steps, LIMITS.step, 'remaining_steps'),
    evidence: list(o.evidence ?? [], LIMITS.evidence, LIMITS.evidenceLen, 'evidence'), priority: int(o.priority, 0, 5, 'priority'),
  }
  return savepointTx(db, () => {
    if (row(db, `SELECT COUNT(*) n FROM work_items WHERE project=? AND state IN ${NONTERMINAL}`, project).n >= MAX_ACTIVE_PER_PROJECT) throw err('E_RATE_LIMIT', 'work queue full for project')
    for (const d of depends) if (!row(db, 'SELECT 1 x FROM work_items WHERE id=? AND project=?', d, project)) throw err('E_INVALID', 'depends_on references an unknown item')
    const r = db.prepare('INSERT INTO work_items(project,repo_ref,branch,objective,completed_steps,remaining_steps,evidence,required_capability,priority,depends_on,classification,state,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(project, rec.repo_ref, rec.branch, rec.objective, J(rec.completed), J(rec.remaining), J(rec.evidence), o.required_capability, rec.priority, J(depends), o.classification, 'queued', now, now)
    return {ok: true, item: get(db, Number(r.lastInsertRowid)), mode: MODE}
  })
}

export function update(db, o) {
  const project = proj(o.project), now = int(o.now, 0, 1e12, 'now')
  return savepointTx(db, () => {
    expire(db, now, project)
    const r = owned(db, project, o.id)
    live(r, 'update')
    if (r.state === 'claimed') claimant(r, o.session) // a claimed item may only be changed by its claimant
    const sets = [], vals = []
    const put = (col, v) => { sets.push(col + '=?'); vals.push(v) }
    if (o.objective !== undefined) put('objective', str(o.objective, LIMITS.objective, 'objective'))
    if (o.branch !== undefined) put('branch', cleanBranch(o.branch))
    if (o.completed_steps !== undefined) put('completed_steps', J(list(o.completed_steps, LIMITS.steps, LIMITS.step, 'completed_steps')))
    if (o.remaining_steps !== undefined) put('remaining_steps', J(list(o.remaining_steps, LIMITS.steps, LIMITS.step, 'remaining_steps')))
    if (o.evidence !== undefined) put('evidence', J(list(o.evidence, LIMITS.evidence, LIMITS.evidenceLen, 'evidence')))
    if (o.priority !== undefined) put('priority', int(o.priority, 0, 5, 'priority'))
    if (o.depends_on !== undefined) {
      const d = ids(o.depends_on, 'depends_on')
      for (const x of d) { if (x === r.id) throw err('E_INVALID', 'item cannot depend on itself'); if (!row(db, 'SELECT 1 x FROM work_items WHERE id=? AND project=?', x, project)) throw err('E_INVALID', 'depends_on references an unknown item') }
      put('depends_on', J(d))
    }
    if (o.unblock === true) {
      if (r.state !== 'blocked') throw err('E_CONFLICT', 'item is not blocked')
      put('state', 'queued'); put('question', null)
    }
    put('updated', now)
    db.prepare(`UPDATE work_items SET ${sets.join(', ')} WHERE id=?`).run(...vals, r.id)
    return {ok: true, item: get(db, r.id), mode: MODE}
  })
}

// Atomic claim. Candidates are scanned in priority order (0 first), then FIFO; each is taken with UPDATE ... WHERE state='queued'
// and only counts if exactly one row changed, so two claimers can never both own an item. A caller only ever sees its own project.
export function claim(db, o) {
  const project = proj(o.project), now = int(o.now, 0, 1e12, 'now'), session = sess(o.session)
  const caps = list(o.capabilities, 3, 32, 'capabilities')
  for (const c of caps) if (!CAPABILITIES.includes(c)) throw err('E_INVALID', 'unknown capability ' + c)
  const maxLevel = lvl(o.max_classification)                    // declared, never inferred; required
  const ttl = int(o.ttl_s ?? DEFAULT_TTL_S, 30, 86400, 'ttl_s')
  const pool = o.pool_available !== false
  return savepointTx(db, () => {
    const expired = expire(db, now, project)
    for (const c of rows(db, "SELECT * FROM work_items WHERE project=? AND state='queued' ORDER BY priority, id", project)) {
      if (!satisfies(caps, c.required_capability)) continue
      if (lvl(c.classification) > maxLevel) continue
      if (!pool && needsModel(c.required_capability)) continue   // models exhausted: only deterministic work stays claimable
      if (!depsDone(db, project, JSON.parse(c.depends_on))) continue
      const r = db.prepare("UPDATE work_items SET state='claimed', claimed_by=?, claim_expires=?, attempts=attempts+1, updated=? WHERE id=? AND state='queued'").run(session, now + ttl, now, c.id)
      if (Number(r.changes) !== 1) continue                       // lost the race
      return {ok: true, item: get(db, c.id), expired, mode: MODE}
    }
    return {ok: true, item: null, expired, mode: MODE}
  })
}

export function release(db, o) {
  const project = proj(o.project), now = int(o.now, 0, 1e12, 'now')
  return savepointTx(db, () => {
    expire(db, now, project)
    const r = owned(db, project, o.id)
    if (r.state !== 'claimed') return {ok: true, state: r.state, item: r, mode: MODE}   // idempotent (also covers an expired claim)
    claimant(r, o.session)
    const sets = ["state='queued'", 'claimed_by=NULL', 'claim_expires=NULL', 'updated=?'], vals = [now]
    if (o.completed_steps !== undefined) { sets.push('completed_steps=?'); vals.push(J(list(o.completed_steps, LIMITS.steps, LIMITS.step, 'completed_steps'))) }
    if (o.remaining_steps !== undefined) { sets.push('remaining_steps=?'); vals.push(J(list(o.remaining_steps, LIMITS.steps, LIMITS.step, 'remaining_steps'))) }
    if (o.evidence !== undefined) { sets.push('evidence=?'); vals.push(J(list(o.evidence, LIMITS.evidence, LIMITS.evidenceLen, 'evidence'))) }
    db.prepare(`UPDATE work_items SET ${sets.join(', ')} WHERE id=?`).run(...vals, r.id)
    return {ok: true, state: 'queued', item: get(db, r.id), mode: MODE}
  })
}

export function complete(db, o) {
  const project = proj(o.project), now = int(o.now, 0, 1e12, 'now')
  return savepointTx(db, () => {
    expire(db, now, project)
    const r = owned(db, project, o.id)
    if (r.state === 'done') return {ok: true, state: 'done', item: r, mode: MODE}
    if (r.state !== 'claimed') throw err('E_CONFLICT', 'item must be claimed to complete (state ' + r.state + ')')
    claimant(r, o.session)
    const ev = o.evidence === undefined ? r.evidence : [...r.evidence, ...list(o.evidence, LIMITS.evidence, LIMITS.evidenceLen, 'evidence')].slice(-LIMITS.evidence)
    db.prepare("UPDATE work_items SET state='done', claimed_by=NULL, claim_expires=NULL, evidence=?, remaining_steps='[]', question=NULL, updated=? WHERE id=?").run(J(ev), now, r.id)
    return {ok: true, state: 'done', item: get(db, r.id), mode: MODE}
  })
}

export function block(db, o) {
  const project = proj(o.project), now = int(o.now, 0, 1e12, 'now')
  const q = str(o.question, LIMITS.question, 'question')
  return savepointTx(db, () => {
    expire(db, now, project)
    const r = owned(db, project, o.id)
    live(r, 'block')
    claimant(r, o.session)
    db.prepare("UPDATE work_items SET state='blocked', claimed_by=NULL, claim_expires=NULL, question=?, updated=? WHERE id=?").run(q, now, r.id)
    return {ok: true, state: 'blocked', item: get(db, r.id), mode: MODE}
  })
}

export function listItems(db, o) {
  const project = proj(o.project), now = int(o.now, 0, 1e12, 'now'), limit = int(o.limit ?? 100, 1, LIMITS.listMax, 'limit')
  if (o.state !== undefined && !STATES.includes(o.state)) throw err('E_INVALID', 'invalid state')
  return savepointTx(db, () => {
    expire(db, now, project)
    const items = (o.state ? rows(db, 'SELECT * FROM work_items WHERE project=? AND state=? ORDER BY priority, id LIMIT ?', project, o.state, limit)
      : rows(db, 'SELECT * FROM work_items WHERE project=? ORDER BY priority, id LIMIT ?', project, limit)).map(out)
    return {ok: true, items, mode: MODE}
  })
}

export function blockers(db, o) {
  const project = proj(o.project)
  const items = rows(db, "SELECT id, project, repo_ref, branch, objective, priority, classification, question, updated FROM work_items WHERE project=? AND state='blocked' ORDER BY priority, id", project)
  return {ok: true, blockers: items, mode: MODE}
}

// Items ready to resume once provider recovery is CONFIRMED by the caller (pass pool_available from a measured source; never guessed).
// Ready = queued, dependencies done (same project), expired claims already returned to the queue. With the pool unavailable only deterministic
// items are listed. Optional project filter; otherwise all projects (daemon/morning view). Ordering: priority then id.
export function resumable(db, {pool_available, project, now} = {}) {
  if (typeof pool_available !== 'boolean') throw err('E_INVALID', 'pool_available must be a boolean')
  if (project != null) proj(project)
  if (now != null) { int(now, 0, 1e12, 'now'); expire(db, now, project) }
  const all = project ? rows(db, "SELECT * FROM work_items WHERE project=? AND state='queued' ORDER BY priority, id", project) : rows(db, "SELECT * FROM work_items WHERE state='queued' ORDER BY priority, id")
  return all.filter(r => (pool_available || !needsModel(r.required_capability)) && depsDone(db, r.project, JSON.parse(r.depends_on))).map(out)
}

// ---- handlers ----
// now: () => seconds. tx optional (same contract as leases.createHandlers). ctx.project is the authenticated project; never taken from args.
// floorOf(project) -> minimum classification ('L3'/'L4'/null) from the owner's classification tier; a declared level below it is raised, never lowered.
export function createHandlers({db, now, tx, floorOf = () => null}) {
  const T = tx || (fn => savepointTx(db, fn))
  const base = ctx => ({now: now(), project: ctx.project})
  return {
    work_enqueue: (ctx, a) => T(() => enqueue(db, {...a, ...base(ctx), floor: floorOf(ctx.project)})),
    work_update: (ctx, a) => T(() => update(db, {...a, ...base(ctx)})),
    work_claim: (ctx, a) => T(() => claim(db, {...a, ...base(ctx)})),
    work_release: (ctx, a) => T(() => release(db, {...a, ...base(ctx)})),
    work_complete: (ctx, a) => T(() => complete(db, {...a, ...base(ctx)})),
    work_block: (ctx, a) => T(() => block(db, {...a, ...base(ctx)})),
    work_list: (ctx, a) => T(() => listItems(db, {...a, ...base(ctx)})),
    work_blockers: ctx => T(() => blockers(db, base(ctx))),
  }
}
