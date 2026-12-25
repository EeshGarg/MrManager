// Centralized owner decision queue. A project with a live AI session asks the owner a bounded question (title, detail, options,
// urgency, what it blocks); the owner resolves it once; the requester reads the outcome with decision_list (own rows only).
// Rows are bookkeeping, not authority: nothing here runs, spends or unblocks anything by itself. Every state change is also written
// to the daemon's append-only audit table (ids and urgency only, never free text). No model calls, no network.
export const URGENCIES = ['low', 'normal', 'high', 'blocking']
export const URGENCY_RANK = {blocking: 0, high: 1, normal: 2, low: 3}
export const MAX_OPEN_PER_PROJECT = 25
export const STATES = ['open', 'resolved', 'withdrawn', 'expired']

const S = (extra = {}) => ({type: 'string', maxLength: 256, ...extra})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const fail = (code, msg) => Object.assign(new Error(msg), {code})

export const OPS_FRAGMENT = {
  decision_request: {auth: 'project', mutation: true, desc: 'Ask the owner for a decision (needs a live AI session). title<=120, detail<=2000, options<=6, urgency low|normal|high|blocking, blocks = free-text work items waiting on it. An identical open title from the same project returns the existing id. Poll decision_list for the outcome.',
    input: obj({title: S({maxLength: 120}), detail: S({maxLength: 2000}), options: {type: 'array', maxItems: 6, items: S({maxLength: 200})}, urgency: S({enum: URGENCIES}),
      blocks: {type: 'array', maxItems: 10, items: S({maxLength: 200})}, expires_at: I(0, 1e10)}, ['title'])},
  decision_list: {auth: 'any', desc: 'List decisions. Owner: every project, filterable. Project: only its own, including resolved outcomes (the requester\'s inbox). Past-expiry open rows show state expired.',
    input: obj({state: S({enum: [...STATES, 'all']}), urgency: S({enum: URGENCIES}), project: S({maxLength: 40}), limit: I(1, 200)})},
  decision_resolve: {auth: 'owner', mutation: true, desc: 'Owner only. Resolve an open decision: option is the 1-based index of the chosen option (required when the request listed options); note is optional.',
    input: obj({id: I(1, 1e9), option: I(1, 6), note: S({maxLength: 1000})}, ['id'])},
  decision_withdraw: {auth: 'project', mutation: true, desc: 'Withdraw an own open decision.', input: obj({id: I(1, 1e9)}, ['id'])},
}

export function ensureTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS decisions(id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, session TEXT, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
    options TEXT NOT NULL DEFAULT '[]', urgency TEXT NOT NULL, blocks TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL, expires INTEGER, state TEXT NOT NULL,
    chosen INTEGER, note TEXT, resolved INTEGER);
    CREATE INDEX IF NOT EXISTS decisions_state ON decisions(state, project)`)
}

const json = (s, d) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : d } catch { return d } }
// Stored state plus lazy expiry: an open row past its deadline reads as expired (the row itself is never rewritten by reads).
export const shape = (r, t) => ({
  id: r.id, project: r.project, title: r.title, detail: r.detail, options: json(r.options, []), urgency: r.urgency, blocks: json(r.blocks, []),
  created: r.created, expires_at: r.expires ?? null, state: r.state === 'open' && r.expires != null && r.expires <= t ? 'expired' : r.state,
  chosen: r.chosen ?? null, chosen_option: r.chosen != null ? (json(r.options, [])[r.chosen - 1] ?? null) : null, note: r.note ?? null, resolved_at: r.resolved ?? null,
})
const oneLine = s => String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()

// Open (not expired) decisions across projects, most urgent first then oldest. Used by the owner briefing.
export function openDecisions(db, now) {
  ensureTable(db)
  return db.prepare("SELECT * FROM decisions WHERE state='open' AND (expires IS NULL OR expires>?)").all(now).map(r => shape(r, now))
    .sort((a, b) => URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] || a.created - b.created || a.id - b.id)
}

// liveSession(project): a fresh non-keeper AI session exists. audit: the daemon audit writer.
export function createHandlers({db, now, liveSession, audit = () => {}} = {}) {
  ensureTable(db)
  const get = id => db.prepare('SELECT * FROM decisions WHERE id=?').get(id)
  return {
    decision_request: (ctx, a, rid) => {
      const title = oneLine(a.title)
      if (!title) throw fail('E_INVALID', 'title must not be empty')
      if (!liveSession(ctx.project)) throw fail('E_FORBIDDEN', 'a decision request needs a live AI session of this project (a keeper does not count)')
      const options = (a.options ?? []).map(oneLine)
      if (options.some(o => !o)) throw fail('E_INVALID', 'options must not be empty strings')
      const t = now()
      if (a.expires_at !== undefined && a.expires_at <= t) throw fail('E_INVALID', 'expires_at is already past')
      const dup = db.prepare("SELECT id FROM decisions WHERE project=? AND state='open' AND lower(title)=lower(?) AND (expires IS NULL OR expires>?)").get(ctx.project, title, t)
      if (dup) return {id: dup.id, deduped: true, state: 'open'}
      const n = db.prepare("SELECT count(*) n FROM decisions WHERE project=? AND state='open'").get(ctx.project).n
      if (n >= MAX_OPEN_PER_PROJECT) throw fail('E_CONFLICT', `at most ${MAX_OPEN_PER_PROJECT} open decisions per project; withdraw or wait for the owner`)
      const urgency = a.urgency ?? 'normal'
      const id = Number(db.prepare('INSERT INTO decisions(project,title,detail,options,urgency,blocks,created,expires,state) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(ctx.project, title, oneLine(a.detail ?? ''), JSON.stringify(options), urgency, JSON.stringify((a.blocks ?? []).map(oneLine).filter(Boolean)), t, a.expires_at ?? null, 'open').lastInsertRowid)
      audit(ctx.project, 'decision.request', rid, {id, urgency})
      return {id, deduped: false, state: 'open'}
    },
    decision_list: (ctx, a) => {
      if (ctx.kind !== 'owner' && ctx.kind !== 'project') throw fail('E_FORBIDDEN', 'owner or project token required')
      const t = now(), where = [], args = []
      if (ctx.kind === 'project') { where.push('project=?'); args.push(ctx.project) } else if (a.project) { where.push('project=?'); args.push(a.project) }
      if (a.urgency) { where.push('urgency=?'); args.push(a.urgency) }
      const st = a.state ?? 'all'
      if (st === 'open') { where.push("state='open' AND (expires IS NULL OR expires>?)"); args.push(t) }
      else if (st === 'expired') { where.push("state='open' AND expires IS NOT NULL AND expires<=?"); args.push(t) }
      else if (st !== 'all') { where.push('state=?'); args.push(st) }
      const rows = db.prepare(`SELECT * FROM decisions${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...args, a.limit ?? 100).map(r => shape(r, t))
      rows.sort((x, y) => (x.state === 'open' ? 0 : 1) - (y.state === 'open' ? 0 : 1) || URGENCY_RANK[x.urgency] - URGENCY_RANK[y.urgency] || x.created - y.created || x.id - y.id)
      return {decisions: rows, count: rows.length}
    },
    decision_resolve: (ctx, a, rid) => {
      const r = get(a.id), t = now()
      if (!r) throw fail('E_NOT_FOUND', 'no such decision')
      if (shape(r, t).state !== 'open') throw fail('E_CONFLICT', 'decision is ' + shape(r, t).state)
      const opts = json(r.options, [])
      if (opts.length && a.option === undefined) throw fail('E_INVALID', 'this decision has options; pass option (1-' + opts.length + ')')
      if (a.option !== undefined && a.option > opts.length) throw fail('E_INVALID', opts.length ? `option must be 1-${opts.length}` : 'this decision has no options')
      db.prepare("UPDATE decisions SET state='resolved', chosen=?, note=?, resolved=? WHERE id=? AND state='open'").run(a.option ?? null, a.note ? oneLine(a.note) : null, t, r.id)
      audit('owner', 'decision.resolve', rid, {id: r.id, project: r.project, option: a.option ?? null})
      return {id: r.id, state: 'resolved', chosen: a.option ?? null, chosen_option: a.option ? opts[a.option - 1] : null}
    },
    decision_withdraw: (ctx, a, rid) => {
      const r = get(a.id)
      if (!r || r.project !== ctx.project) throw fail('E_NOT_FOUND', 'no such decision')
      if (r.state !== 'open') throw fail('E_CONFLICT', 'decision is ' + r.state)
      db.prepare("UPDATE decisions SET state='withdrawn', resolved=? WHERE id=? AND state='open'").run(now(), r.id)
      audit(ctx.project, 'decision.withdraw', rid, {id: r.id})
      return {id: r.id, state: 'withdrawn'}
    },
  }
}
