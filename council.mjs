// Shimmy hourly council for one provider pool. Pure functions; the daemon persists state atomically.
// Shares are points of an internal authorization budget (100 per pool per hour), never provider credits.
// Lifecycle per UTC hour: debate (00-19), revision (20-39), vote (40-59).
// A plan that wins both chambers governs the NEXT full hour; without a winner the governing plan carries over.
import {check, words} from './lib/schema.mjs'
import {BASIS_FIELDS, pickBasis} from './lib/basis.mjs'
export {check}

const sum = list => list.reduce((a, b) => a + b, 0)
export const MAX_WORDS = 150
export const MAX_REQUESTS = 200
export const ID = /^[a-z][a-z0-9-]{0,39}$/

export function validate(roster) {
  const ids = Object.keys(roster)
  check(ids.length >= 1 && ids.length <= 100, 'invalid roster size')
  for (const id of ids) {
    const {weight, floor} = roster[id]
    check(ID.test(id) && id !== 'abstain' && !(id in Object.prototype), 'invalid id ' + id)
    check(Number.isInteger(weight) && weight > 0 && weight <= 1000 && Number.isInteger(floor) && floor >= 0 && floor <= 100,
      'invalid weight or floor for ' + id)
  }
}
// Weights normalised to 100 points (largest remainder, ties by id). Floors are capped at baseline.
export function baseline(roster) {
  const ids = Object.keys(roster).sort()
  const total = sum(ids.map(id => roster[id].weight))
  const raw = ids.map(id => roster[id].weight * 100 / total)
  const out = Object.fromEntries(ids.map((id, i) => [id, Math.floor(raw[i])]))
  const order = ids.map((id, i) => [id, raw[i] - Math.floor(raw[i])]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  for (let i = 0, left = 100 - sum(Object.values(out)); i < left; i++) out[order[i][0]]++
  return out
}
export function floors(roster) {
  const base = baseline(roster)
  return Object.fromEntries(Object.keys(roster).map(id => [id, Math.min(roster[id].floor, base[id])]))
}
function validShares(roster, shares) {
  const ids = Object.keys(roster), f = floors(roster)
  return !!shares && Object.keys(shares).length === ids.length &&
    ids.every(id => Number.isInteger(shares[id]) && shares[id] >= f[id]) && sum(Object.values(shares)) === 100
}
export const sameRoster = (a, b) => JSON.stringify(Object.keys(a).sort().map(k => [k, a[k]])) === JSON.stringify(Object.keys(b).sort().map(k => [k, b[k]]))

// Spread `points` over ids proportionally to w[id] (equal if all zero): largest remainder, ties by id, each id limited by cap[id].
function spread(ids, w, cap, points) {
  const out = Object.fromEntries(ids.map(id => [id, 0]))
  let left = points
  while (left > 0) {
    const act = ids.filter(id => cap[id] - out[id] > 0)
    if (!act.length) break
    const tot = sum(act.map(id => w[id])), wt = id => tot > 0 ? w[id] : 1, den = tot > 0 ? tot : act.length
    const raw = act.map(id => [id, left * wt(id) / den])
    const give = Object.fromEntries(raw.map(([id, r]) => [id, Math.floor(r)]))
    let extra = left - sum(Object.values(give))
    for (const [id] of [...raw].sort((a, b) => (b[1] - Math.floor(b[1])) - (a[1] - Math.floor(a[1])) || (a[0] < b[0] ? -1 : 1))) if (extra > 0) { give[id]++; extra-- }
    for (const id of act) { const g = Math.min(give[id], cap[id] - out[id]); out[id] += g; left -= g }
  }
  return left > 0 ? null : out
}
// Adapt a carried plan to a changed roster. Deterministic; result is always valid or a baseline fallback.
// Returns {shares, source, adaptation:{left, joined, moved}}; moved = points that changed hands relative to the carried plan.
export function adaptCarry(roster, carry) {
  const cs = carry?.shares, cr = carry?.roster
  if (!cs || !cr || typeof cs !== 'object') return null
  const cids = Object.keys(cs)
  if (cids.length !== Object.keys(cr).length || !cids.every(id => Object.hasOwn(cr, id) && Number.isInteger(cs[id]) && cs[id] >= 0) || sum(Object.values(cs)) !== 100) return null
  const ids = Object.keys(roster).sort(), f = floors(roster), base = baseline(roster)
  const left = cids.filter(id => !Object.hasOwn(roster, id)).sort(), joined = ids.filter(id => !Object.hasOwn(cs, id))
  const keep = ids.filter(id => Object.hasOwn(cs, id))
  const fallback = source => ({shares: base, source, adaptation: {left, joined, moved: 0}})
  if (!keep.length) return fallback('baseline')
  const inf = Object.fromEntries(keep.map(id => [id, Infinity]))
  const cur = Object.fromEntries(keep.map(id => [id, cs[id]]))
  const gain = spread(keep, cur, inf, sum(left.map(id => cs[id])))
  for (const id of keep) cur[id] += gain[id]
  let need = sum(joined.map(id => base[id]))
  const raised = new Set()
  for (const id of keep) if (cur[id] < f[id]) { need += f[id] - cur[id]; cur[id] = f[id]; raised.add(id) }
  if (need > 0) {
    const donors = keep.filter(id => !raised.has(id)), cap = Object.fromEntries(keep.map(id => [id, raised.has(id) ? 0 : cur[id] - f[id]]))
    const take = spread(donors, cur, cap, need)
    if (!take) return fallback('baseline:conflict')
    for (const id of donors) cur[id] -= take[id]
  }
  const shares = Object.fromEntries(ids.map(id => [id, joined.includes(id) ? base[id] : cur[id]]))
  if (!validShares(roster, shares)) return fallback('baseline:conflict')
  const moved = sum(ids.map(id => Math.max(0, shares[id] - (cs[id] ?? 0))))
  return {shares, source: left.length || joined.length || moved ? 'carried:adapted' : 'carried', adaptation: {left, joined, moved}}
}

// carry: {roster, shares} governing plan handed over from the previous epoch; adapted when the roster changed.
export function start(roster, epoch, carry = null) {
  validate(roster)
  let r = null
  if (carry && sameRoster(carry.roster, roster) && validShares(roster, carry.shares)) r = {shares: {...carry.shares}, source: 'carried', adaptation: {left: [], joined: [], moved: 0}}
  else if (carry) r = adaptCarry(roster, carry)
  const base = r ? r.shares : baseline(roster)
  const s = {epoch, roster, base, shares: {...base}, source: r ? r.source : 'baseline',
    statements: {}, proposals: {}, votes: {}, requests: {}, transfers: [], passed: null, next: null}
  if (r) s.adaptation = r.adaptation
  return s
}
// Roster stays open until the first roster-dependent action of the hour, then freezes.
export const frozen = s => Object.keys(s.proposals).length > 0 || Object.keys(s.votes).length > 0 || Object.keys(s.requests).length > 0
export function reroster(s, roster, carry) {
  if (frozen(s) || sameRoster(s.roster, roster)) return s
  return {...start(roster, s.epoch, carry), statements: Object.fromEntries(Object.entries(s.statements).filter(([id]) => roster[id]))}
}
export function phase(seconds) { return ['debate', 'revision', 'vote'][Math.floor(seconds % 3600 / 1200)] }

const STATEMENT_FIELDS = ['task', 'remaining', 'requested', 'minimum', 'deadline', 'utilization', 'dependencies', 'justification']
export function statementWords(st) { return sum(STATEMENT_FIELDS.map(k => words(st?.[k] ?? ''))) }

function transfer(s, from, to, points) {
  const f = floors(s.roster)
  check(s.shares[from] - points >= f[from], 'protected reserve: donor would fall below floor', 'E_CONFLICT')
  s.shares[from] -= points
  s.shares[to] += points
  s.transfers.push({from, to, points})
}

export function apply(s, actor, op, a, now) {
  const roster = s.roster, ids = Object.keys(roster)
  check(ids.includes(actor), 'project not in this council roster (joins next epoch)', 'E_FORBIDDEN')
  check(a.epoch === s.epoch && s.epoch === Math.floor(now / 3600), 'stale epoch', 'E_STALE_EPOCH')
  const stage = phase(now)
  if (op === 'statement') {
    check(stage !== 'vote' && !Object.keys(s.votes).length, 'statements close at minute 40', 'E_PHASE')
    const st = Object.fromEntries(STATEMENT_FIELDS.filter(k => a[k] !== undefined).map(k => [k, String(a[k])]))
    const basis = pickBasis(a.basis, BASIS_FIELDS)
    check((Object.keys(st).length || basis) && statementWords(st) <= MAX_WORDS, 'statement must be 1-150 words in total (or carry a basis)')
    s.statements[actor] = {...st, ...(basis ? {basis} : {}), stage, at: now}
  } else if (op === 'propose') {
    // Once any ballot exists the ballot stays frozen, even if the clock steps back inside the hour.
    check(stage !== 'vote' && !Object.keys(s.votes).length, 'ballot frozen', 'E_PHASE')
    check(validShares(roster, a.shares), 'invalid allocation: every roster project, integer >= floor, total 100')
    check(typeof a.reason === 'string' && words(a.reason) >= 1 && words(a.reason) <= MAX_WORDS && a.reason.length <= 1600, 'reason must be 1-150 words')
    const rows = s.proposals[actor] ??= []
    check(!rows.some(p => p.stage === stage), 'already submitted this round', 'E_CONFLICT')
    const basis = pickBasis(a.basis, BASIS_FIELDS)
    rows.push({stage, shares: {...a.shares}, reason: a.reason, ...(basis ? {basis} : {}), at: now})
  } else if (op === 'vote') {
    check(stage === 'vote', 'voting opens at minute 40', 'E_PHASE')
    check(!s.passed, 'a plan already passed this hour', 'E_CONFLICT')
    check(!s.votes[actor], 'one ballot per project', 'E_CONFLICT')
    check(a.choice === 'abstain' || (ids.includes(a.choice) && s.proposals[a.choice]), 'unknown proposal', 'E_NOT_FOUND')
    s.votes[actor] = a.choice
    if (a.choice !== 'abstain') {
      const yes = ids.filter(id => s.votes[id] === a.choice)
      const total = sum(ids.map(id => roster[id].weight))
      // Chamber A: one vote per project. Chamber B: owner weights. Strict majority of the full roster in both.
      if (yes.length * 2 > ids.length && sum(yes.map(id => roster[id].weight)) * 2 > total) {
        s.passed = a.choice
        s.next = {...s.proposals[a.choice].at(-1).shares}
        s.passedAt = now
      }
    }
  } else if (op === 'request') {
    check(ids.includes(a.from) && a.from !== actor, 'invalid donor')
    check(Number.isInteger(a.points) && a.points > 0 && a.points <= 100, 'points must be 1-100')
    check(a.note === undefined || words(a.note) <= MAX_WORDS, 'note must be at most 150 words')
    const id = String(Object.keys(s.requests).length + 1)
    check(Number(id) <= MAX_REQUESTS, 'request limit reached', 'E_RATE_LIMIT')
    check(Object.values(s.requests).filter(r => r.to === actor).length < 20, 'at most 20 requests per project per hour', 'E_RATE_LIMIT')
    s.requests[id] = {from: a.from, to: actor, points: a.points, note: a.note ?? null, status: 'REQUESTED', at: now}
    return {id}
  } else if (op === 'respond') {
    const r = Object.hasOwn(s.requests, a.id) ? s.requests[a.id] : undefined
    check(r, 'unknown request', 'E_NOT_FOUND')
    // v0.6 compatibility: {id, points} with 0 = reject.
    const action = a.action ?? (a.points ? 'ACCEPT' : 'REJECT')
    if (r.status === 'REQUESTED') {
      check(r.from === actor, 'only the donor can respond', 'E_FORBIDDEN')
      if (action === 'ACCEPT') {
        const pts = a.points ?? r.points
        check(Number.isInteger(pts) && pts > 0 && pts <= r.points, 'invalid amount')
        transfer(s, r.from, r.to, pts)
        Object.assign(r, {status: 'ACCEPTED', granted: pts})
      } else if (action === 'COUNTER') {
        check(Number.isInteger(a.points) && a.points > 0 && a.points < r.points, 'counteroffer must be below the requested points')
        Object.assign(r, {status: 'COUNTERED', counter: a.points})
      } else if (action === 'REJECT') r.status = 'REJECTED'
      else check(false, 'action must be ACCEPT, COUNTER or REJECT')
    } else if (r.status === 'COUNTERED') {
      check(r.to === actor, 'only the requester answers a counteroffer', 'E_FORBIDDEN')
      if (action === 'ACCEPT') { transfer(s, r.from, r.to, r.counter); Object.assign(r, {status: 'ACCEPTED', granted: r.counter}) }
      else if (action === 'REJECT') r.status = 'REJECTED'
      else check(false, 'answer a counteroffer with ACCEPT or REJECT')
    } else check(false, 'request is closed', 'E_CONFLICT')
    r.closedAt = now
  } else if (op === 'cancel') {
    const r = Object.hasOwn(s.requests, a.id) ? s.requests[a.id] : undefined
    check(r && r.to === actor && ['REQUESTED', 'COUNTERED'].includes(r.status), 'only the requester can cancel an open request', 'E_CONFLICT')
    Object.assign(r, {status: 'CANCELLED', closedAt: now})
  } else check(false, 'unknown operation', 'E_UNSUPPORTED')
  return {}
}

// Close an epoch: open requests expire (no debt carries over), governing plan is handed on.
export function close(s) {
  for (const r of Object.values(s.requests)) if (['REQUESTED', 'COUNTERED'].includes(r.status)) r.status = 'EXPIRED'
  s.closed = true
  return {roster: s.roster, shares: s.next ?? s.base}
}

export function transcript(s, pool) {
  const hh = new Date(s.epoch * 3600000).toISOString().slice(0, 13).replace('T', ' ') + ':00Z'
  const L = [`# Shimmy council ${pool} - ${hh} (epoch ${s.epoch})`, '',
    `Mode: advisory. Points are internal authorization budget, not provider credits. Opening shares (${s.source}): ` +
    Object.entries(s.base).map(([k, v]) => `${k}=${v}`).join(', '), '', '## Statements', '']
  for (const [id, st] of Object.entries(s.statements)) L.push(`- **${id}** (${st.stage}): ` + Object.entries(st).filter(([k]) => !['stage', 'at'].includes(k)).map(([k, v]) => `${k}: ${k === 'basis' ? JSON.stringify(v) : v}`).join('; '))
  L.push('', '## Proposals', '')
  for (const [id, rows] of Object.entries(s.proposals)) for (const p of rows) L.push(`- **${id}** (${p.stage}): ${Object.entries(p.shares).map(([k, v]) => `${k}=${v}`).join(', ')} - ${p.reason}${p.basis ? ' basis ' + JSON.stringify(p.basis) : ''}`)
  L.push('', '## Votes', '', ...Object.entries(s.votes).map(([id, c]) => `- ${id}: ${c}`))
  L.push('', `Result: ${s.passed ? `**${s.passed}** passed both chambers; governs the next hour` : 'no plan passed; governing plan carries over'}`)
  L.push('', '## Transfers', '', ...Object.entries(s.requests).map(([id, r]) => `- #${id} ${r.to} asks ${r.from} for ${r.points}: ${r.status}${r.granted ? ' (' + r.granted + ')' : ''}${r.counter ? ' counter ' + r.counter : ''}`))
  L.push('', `Current shares: ${Object.entries(s.shares).map(([k, v]) => `${k}=${v}`).join(', ')}`, '')
  return L.join('\n')
}
