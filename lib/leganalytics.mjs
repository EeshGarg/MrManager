// Legislative analytics: attendance auditing, voting analytics, proposal lifecycle tracking and decision implementation
// verification. READ-ONLY over the hash-chained leg_records (nothing here appends, updates or deletes). The only write in this
// area is legislature_implemented, an append-only `implementation` record made by the legislature module itself.
export const DEFAULT_DAYS = 7, MAX_DAYS = 90
export const MAX_IMPLEMENTATIONS = 5, MAX_EVIDENCE = 1000

const rate = (n, d) => d ? Math.round(n / d * 10000) / 10000 : null   // no seats = unknown, never 0
const parse = r => r && {...r, body: JSON.parse(r.body)}

// viewer: null (owner: everything) or {project} (that project's own row, no other identities, no evidence text of others).
// q(sql, ...args) -> rows, one(...) -> row. Pure function of the stored records and `now`.
export function analyze({q, one, now, days = DEFAULT_DAYS, viewer = null, causes = []}) {
  const to = now, from = to - days * 86400
  const self = viewer?.project ?? null
  const closes = q("SELECT * FROM leg_records WHERE kind='session_close' AND t>=? AND t<=? ORDER BY seq", from, to).map(parse)
  const notHeld = one("SELECT count(*) n FROM leg_records WHERE kind='not_held' AND t>=? AND t<=?", from, to).n
  const missed = q("SELECT * FROM leg_records WHERE kind='missed' AND t>=? AND t<=? ORDER BY seq", from, to).map(parse)
  const stmts = new Map()   // latest documented cause per (session, actor)
  for (const s of q("SELECT * FROM leg_records WHERE kind='cause_statement' AND t>=? ORDER BY seq", from).map(parse)) stmts.set(s.session + '|' + s.actor, s)

  // ---- attendance per seat ----
  const seats = {}
  for (const c of closes) for (const x of c.body.attendance) {
    const p = seats[x.id] ??= {id: x.id, sessions_on_roster: 0, present: 0, missed: 0, missed_by_cause: {}, explained_by_cause: {}, unexplained: 0, last_present_at: null, last_present_session: null, _run: []}
    p.sessions_on_roster++
    p._run.push(!!x.present)
    if (x.present) { p.present++; p.last_present_at = c.t; p.last_present_session = c.session } else p.missed++
  }
  for (const m of missed) {
    const p = seats[m.actor]
    if (!p) continue
    p.missed_by_cause[m.body.cause] = (p.missed_by_cause[m.body.cause] ?? 0) + 1
    const s = stmts.get(m.session + '|' + m.actor)
    if (s) p.explained_by_cause[s.body.cause] = (p.explained_by_cause[s.body.cause] ?? 0) + 1
    else p.unexplained++
  }
  const rows = Object.values(seats).sort((a, b) => a.id < b.id ? -1 : 1).map(({_run, ...p}) => {
    const last = _run.at(-1)
    let n = 0
    for (let i = _run.length - 1; i >= 0 && _run[i] === last; i--) n++
    return {...p, attendance_pct: p.sessions_on_roster ? Math.round(p.present / p.sessions_on_roster * 10000) / 100 : null,
      current_streak: _run.length ? {kind: last ? 'present' : 'missed', sessions: n} : null}
  })
  const seatsTotal = closes.reduce((s, c) => s + c.body.roster_heads, 0), presentTotal = closes.reduce((s, c) => s + c.body.present, 0)

  // ---- proposals ----
  const items = q("SELECT * FROM leg_records WHERE kind IN ('proposal','motion') AND t>=? AND t<=? ORDER BY seq", from, to).map(parse)
  const proposals = items.map(it => {
    const o = parse(one("SELECT * FROM leg_records WHERE kind='session_open' AND session=?", it.session))
    const c = closes.find(x => x.session === it.session) ?? parse(one("SELECT * FROM leg_records WHERE kind='session_close' AND session=?", it.session))
    const r = parse(one("SELECT * FROM leg_records WHERE kind='result' AND item=?", it.item))
    const lifecycle = [{stage: 'proposed', at: it.t}]
    if (o) { lifecycle.push({stage: 'deliberation', at: o.t}); if (o.body.ballot_open_at) lifecycle.push({stage: 'ballot', at: Math.max(o.body.ballot_open_at, o.t), scheduled: o.body.ballot_open_at}) }
    if (r) lifecycle.push({stage: r.body.outcome, at: r.t})
    let status = r ? r.body.outcome : c ? 'closed_no_result' : o ? (now >= o.body.ballot_open_at ? 'ballot' : 'deliberation') : 'proposed'
    const tally = r?.body.tally ?? null
    const heads = c?.body.roster_heads ?? null
    const voted = tally ? tally.yes + tally.no + tally.abstain : null
    const out = {item: it.item, session: it.session, session_kind: it.session.split('/')[1].replace(/-\d+$/, ''), type: it.kind === 'motion' ? 'escalation' : it.body.type, status, lifecycle,
      author: !viewer || it.actor === self ? it.actor : null, votes: tally, roster_heads: heads, turnout: tally && heads ? rate(voted, heads) : null,
      threshold_met: r?.body.threshold ? {heads: r.body.threshold.heads_ok, weight: r.body.threshold.weight_ok} : null}
    if (r?.body.outcome === 'passed') {
      if (r.body.decision) {
        const recs = q("SELECT * FROM leg_records WHERE kind='implementation' AND item=? ORDER BY seq", it.item).map(parse)
        const mine = !viewer || it.actor === self
        out.implementation = recs.length
          ? {status: 'verified', records: recs.length, first_at: recs[0].t, last_at: recs.at(-1).t, ...(mine ? {evidence: recs.map(x => ({at: x.t, by: x.actor, evidence: x.body.evidence}))} : {})}
          : {status: 'unverified', mechanism: r.body.decision.implementation?.mechanism ?? null, effective_at: r.body.decision.effective_at, expires_at: r.body.decision.expires_at}
        if (recs.length) lifecycle.push({stage: 'implemented', at: recs[0].t})
      } else out.implementation = {status: 'not_applicable', reason: r.body.escalated_to ? 'escalation_opened_session' : r.body.ratification_item ? 'ratification_filed' : 'no_decision'}
    }
    return out
  })
  const by = f => proposals.reduce((a, p) => { const k = f(p); if (k != null) a[k] = (a[k] ?? 0) + 1; return a }, {})
  const votes = proposals.reduce((a, p) => { if (p.votes) for (const k of ['yes', 'no', 'abstain', 'missing']) a[k] += p.votes[k]; return a }, {yes: 0, no: 0, abstain: 0, missing: 0})
  const turnouts = proposals.map(p => p.turnout).filter(x => x != null)

  return {from, to, days, scope: viewer ? 'own_row_and_aggregate' : 'full',
    aggregate: {sessions_held: closes.length, sessions_not_held: notHeld, roster_seats: seatsTotal, present: presentTotal, participation_rate: rate(presentTotal, seatsTotal),
      missed: missed.length, missed_by_cause: Object.fromEntries(causes.map(c => [c, missed.filter(m => m.body.cause === c).length])),
      proposals: proposals.length, proposals_by_status: by(p => p.status), votes, mean_turnout: turnouts.length ? Math.round(turnouts.reduce((a, b) => a + b, 0) / turnouts.length * 10000) / 10000 : null,
      passed_decisions: proposals.filter(p => p.implementation && p.implementation.status !== 'not_applicable').length,
      implementation: by(p => p.implementation?.status)},
    seats: viewer ? rows.filter(r => r.id === self) : rows,
    proposals,
    note: 'Read-only over the hash chain. Attendance counts only held and closed sessions; streaks are within the window; missed causes are inferred unless documented via legislature_explain. Decisions are advisory: "unverified" means no implementation record exists (legislature_implemented), not that nothing happened. There is no withdrawn state in the record.'}
}
