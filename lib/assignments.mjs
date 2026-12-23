// Remote-engineering providers (e.g. "duet") and the durable assignment registry. Advisory bookkeeping only: nothing here dispatches over a
// network, spends anything or moves work between providers. Time is in seconds. Mirrors lib/workqueue.mjs (MIGRATION_SQL / OPS_FRAGMENT / createHandlers).
// Providers are separate from the claude/codex usage pools: no shared auth, environment, rate limit or allowance is ever assumed.
import {createHash} from 'node:crypto'
import {coded} from './schema.mjs'
import {canonical, buildManifest, renderBody, parseStatusReport, STATUS_SCHEMA} from './assignment-manifest.mjs'

export const MODE = 'advisory'
export const KINDS = ['remote_engineering']
export const SOURCES = ['provider_reported', 'owner_entered', 'unknown']
export const REPO_LEVELS = ['unknown', 'read', 'write', 'pr']
export const AUTH_STATUS = ['unknown', 'ok', 'expired', 'failed']
export const PAID_USAGE = ['none', 'suspected', 'detected', 'unknown']
export const STATUSES = ['queued', 'dispatched', 'acknowledged', 'in_progress', 'pr_open', 'verifying', 'accepted', 'rejected', 'expired', 'cancelled']
export const TERMINAL = ['accepted', 'rejected', 'expired', 'cancelled']
export const TRANSITIONS = {
  queued: ['dispatched', 'cancelled', 'expired'],
  dispatched: ['acknowledged', 'in_progress', 'cancelled', 'expired'],
  acknowledged: ['in_progress', 'pr_open', 'cancelled', 'expired'],
  in_progress: ['pr_open', 'cancelled', 'expired'],
  pr_open: ['verifying', 'in_progress', 'rejected', 'cancelled', 'expired'],
  verifying: ['accepted', 'rejected', 'in_progress', 'cancelled', 'expired'],
  accepted: [], rejected: [], expired: [], cancelled: [],
}
export const RESERVED_PROVIDERS = ['claude', 'codex']       // existing usage pools; never remote-engineering providers
export const DEFAULT_TTL_S = 7 * 86400
export const MAX_TTL_S = 30 * 86400
export const COORDINATOR_TTL_S = 300
export const PROJECT_STATUSES = ['dispatched', 'acknowledged', 'in_progress', 'pr_open', 'cancelled']   // verifying/accepted/rejected/expired are owner or daemon decisions
export const MAX_GENERATIONS = 50
export const LIMITS = {listMax: 200, scope: 20, criteria: 20, tests: 20, restrictions: 10, commits: 50, prs: 20, repos: 100}
const UNAVAILABLE = 'assignment unavailable'   // one answer for every foreign conflict (id, branch, scope): no existence oracle
const NONTERMINAL = "('queued','dispatched','acknowledged','in_progress','pr_open','verifying')"
const PROTECTED_BRANCH = /^(main|master|trunk|develop|head|release\/.*)$/i

export const MIGRATION_SQL_ASSIGNMENTS = `CREATE TABLE providers(id TEXT PRIMARY KEY, kind TEXT NOT NULL, environment TEXT NOT NULL, capabilities TEXT NOT NULL DEFAULT '[]',
     allowance TEXT NOT NULL DEFAULT '{}', repo_auth TEXT NOT NULL DEFAULT '{}', concurrency_limit INTEGER, auth_status TEXT NOT NULL DEFAULT 'unknown',
     last_communication INTEGER, last_activity INTEGER, paid_usage TEXT NOT NULL DEFAULT 'unknown', paid_usage_evidence TEXT, trusted_for_elevated INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
   CREATE TABLE assignments(id TEXT PRIMARY KEY, project TEXT NOT NULL, repo TEXT NOT NULL, base_commit TEXT NOT NULL, provider TEXT NOT NULL, scope TEXT NOT NULL, branch TEXT NOT NULL,
     acceptance_criteria TEXT NOT NULL DEFAULT '[]', required_tests TEXT NOT NULL DEFAULT '[]', resource_restrictions TEXT NOT NULL DEFAULT '[]', release_restrictions TEXT NOT NULL DEFAULT 'draft_pr_only',
     status TEXT NOT NULL DEFAULT 'queued', expires INTEGER NOT NULL, result_commits TEXT NOT NULL DEFAULT '[]', pr_refs TEXT NOT NULL DEFAULT '[]',
     last_report_seq INTEGER NOT NULL DEFAULT 0, last_message TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL);
   CREATE UNIQUE INDEX assignments_branch_owner ON assignments(repo, branch) WHERE status IN ('queued','dispatched','acknowledged','in_progress','pr_open','verifying');
   CREATE INDEX assignments_project ON assignments(project, status, created);
   CREATE INDEX assignments_provider ON assignments(provider, status);
   CREATE TABLE assignment_coordinator(name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires INTEGER NOT NULL);`

// Schema 12: per-assignment paid-usage evidence. A project-reported signal is recorded here (never as a global provider flip) and blocks new dispatch for the reporter until the owner reviews it.
export const MIGRATION_SQL_PAID_FLAGS = `CREATE TABLE paid_usage_flags(id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, project TEXT NOT NULL, assignment TEXT NOT NULL, level TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'open', created INTEGER NOT NULL, updated INTEGER NOT NULL, outcome TEXT, evidence TEXT);
   CREATE UNIQUE INDEX paid_usage_flags_open ON paid_usage_flags(assignment) WHERE state='open';
   CREATE INDEX paid_usage_flags_scope ON paid_usage_flags(provider, project, state);`

// ---- ops ----
const S = (extra = {}) => ({type: 'string', maxLength: 256, ...extra})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const arr = (items, maxItems) => ({type: 'array', items, maxItems})
const label = S({maxLength: 64, pattern: '^[a-zA-Z0-9_-]{1,64}$'})
const providerId = S({maxLength: 40, pattern: '^[a-z][a-z0-9-]{0,39}$'})
// Structured formats (repo, sha, id, pr ref) are enforced in code by strict(): the schema stays generator-friendly for the property suite.
const repoS = S({maxLength: 201})
const shaS = S({maxLength: 40})
const branchS = S({maxLength: 100, pattern: '^[A-Za-z0-9_.-][A-Za-z0-9_./-]{0,99}$'})
const aid = S({maxLength: 20})
const src = S({enum: SOURCES})
const allowField = (value) => obj({value, source: src}, ['source'])
export const OPS_FRAGMENT = {
  provider_register: {auth: 'owner', mutation: true, desc: 'Owner only (never on MCP): register a remote-engineering provider. Separate from the claude/codex pools; allowance, repo authorization, auth and paid-usage all start unknown.',
    input: obj({id: providerId, kind: S({enum: KINDS}), environment: S({maxLength: 200}), capabilities: arr(label, 20), concurrency_limit: I(1, 50)}, ['id', 'environment'])},
  provider_update: {auth: 'owner', mutation: true, desc: 'Owner only (never on MCP): update provider facts. Allowance values carry a source (provider_reported|owner_entered|unknown). Repo authorization needs evidence text. paid_usage suspected/detected suspends the provider; only the owner clears it, with evidence.',
    input: obj({id: providerId, environment: S({maxLength: 200}), capabilities: arr(label, 20), concurrency_limit: I(1, 50), auth_status: S({enum: AUTH_STATUS}), paid_usage: S({enum: PAID_USAGE}), paid_usage_evidence: S({maxLength: 300}), trusted_for_elevated: {type: 'boolean'},
      allowance: obj({amount: allowField({type: 'number', minimum: 0, maximum: 1e12}), unit: allowField(S({maxLength: 32, pattern: '^[A-Za-z0-9 $/_.%-]{1,32}$'})),
        reset_schedule: allowField(S({maxLength: 100})), remaining: allowField({type: 'number', minimum: 0, maximum: 1e12})}),
      repo_authorization: obj({repo: repoS, level: S({enum: REPO_LEVELS}), evidence: S({maxLength: 300})}, ['repo', 'level', 'evidence'])}, ['id'])},
  provider_status: {auth: 'any', desc: 'Remote-engineering provider state: suspension, allowance (with sources), auth, concurrency, last communication and verified activity. Non-owners see repo authorization only for repositories of their own assignments.',
    input: obj({id: providerId})},
  assignment_create: {auth: 'project', mutation: true, desc: 'Create (idempotent, deterministic id) a remote-engineering assignment for this project. Refused for a suspended provider, a branch or scope overlap, or a stale base (pass current_head).',
    input: obj({repo: repoS, base_commit: shaS, provider: providerId, scope: arr(S({maxLength: 200}), LIMITS.scope), branch: branchS, current_head: shaS, acceptance_criteria: arr(S({maxLength: 300}), LIMITS.criteria),
      required_tests: arr(S({maxLength: 200}), LIMITS.tests), resource_restrictions: arr(S({maxLength: 200}), LIMITS.restrictions), expires_in_s: I(60, MAX_TTL_S), release_restrictions: S({enum: ['draft_pr_only']})}, ['repo', 'base_commit', 'provider', 'scope'])},
  assignment_review: {auth: 'owner', mutation: true, desc: 'Owner only (never on MCP): move an assignment to verifying, accepted or rejected. Accepting records verified provider activity; projects can never self-accept.',
    input: obj({id: aid, status: S({enum: ['verifying', 'accepted', 'rejected']})}, ['id', 'status'])},
  paid_usage_review: {auth: 'owner', mutation: true, desc: 'Owner only (never on MCP): review a project-reported paid-usage flag. dismiss clears it (evidence required); confirm records provider-wide paid usage at the reported level and suspends the provider for everyone until the owner clears it.',
    input: obj({id: I(1, 1e9), outcome: S({enum: ['dismiss', 'confirm']}), evidence: S({maxLength: 300})}, ['id', 'outcome', 'evidence'])},
  assignment_get: {auth: 'any', desc: 'One assignment (own project; the owner sees all)', input: obj({id: aid}, ['id'])},
  assignment_list: {auth: 'any', desc: 'Assignments (own project; the owner sees all), optionally filtered', input: obj({status: S({enum: STATUSES}), provider: providerId, repo: repoS, limit: I(1, LIMITS.listMax)})},
  assignment_update: {auth: 'project', mutation: true, desc: 'Move an own assignment through the state machine and/or record result commits and PR refs. Projects may set dispatched, acknowledged, in_progress, pr_open or cancelled; verifying, accepted and rejected are owner-only (assignment_review). Dispatch needs coordinator, current_head, an authorized repo and a live provider.',
    input: obj({id: aid, status: S({enum: STATUSES}), coordinator: label, current_head: shaS, result_commits: arr(S({maxLength: 40}), LIMITS.commits),
      pr_refs: arr(S({maxLength: 220, pattern: '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}#[0-9]{1,9}$'}), LIMITS.prs)}, ['id'])},
  assignment_cancel: {auth: 'project', mutation: true, desc: 'Cancel an own, non-terminal assignment (idempotent)', input: obj({id: aid}, ['id'])},
  assignment_manifest: {auth: 'project', desc: 'Machine-readable mrm-assignment/1 manifest plus a rendered GitHub issue body or comment for an own assignment. Network-free.', input: obj({id: aid}, ['id'])},
  assignment_ingest_status: {auth: 'project', mutation: true, desc: 'Ingest an mrm-assignment-status/1 report posted by a remote worker. Strictly parsed; replays are ignored; workers can only report acknowledged, in_progress or pr_open.',
    input: obj({text: S({maxLength: 20000})}, ['text'])},
}

// ---- helpers ----
const err = coded
const row = (db, sql, ...a) => db.prepare(sql).get(...a)
const rows = (db, sql, ...a) => db.prepare(sql).all(...a)
function tx(db, fn) {
  if (db.isTransaction) {
    db.exec('SAVEPOINT mrasg')
    try { const r = fn(); db.exec('RELEASE mrasg'); return r } catch (e) { db.exec('ROLLBACK TO mrasg'); db.exec('RELEASE mrasg'); throw e }
  }
  db.exec('BEGIN IMMEDIATE')
  try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
}
const J = v => JSON.stringify(v)
const providerOut = p => p && ({...p, capabilities: JSON.parse(p.capabilities), allowance: JSON.parse(p.allowance), repo_auth: JSON.parse(p.repo_auth)})
const asgOut = r => r && ({...r, scope: JSON.parse(r.scope), acceptance_criteria: JSON.parse(r.acceptance_criteria), required_tests: JSON.parse(r.required_tests),
  resource_restrictions: JSON.parse(r.resource_restrictions), result_commits: JSON.parse(r.result_commits), pr_refs: JSON.parse(r.pr_refs)})
const getProvider = (db, id) => providerOut(row(db, 'SELECT * FROM providers WHERE id=?', id))
export const suspended = p => p.paid_usage === 'suspected' || p.paid_usage === 'detected'
const audit = (db, now, actor, op, rid, detail) => { try { db.prepare('INSERT INTO audit(t,actor,op,request_id,detail) VALUES(?,?,?,?,?)').run(now, actor, op, rid ?? null, J(detail).slice(0, 2000)) } catch {} }

// ---- providers ----
export const emptyAllowance = () => Object.fromEntries(['amount', 'unit', 'reset_schedule', 'remaining'].map(k => [k, {value: null, source: 'unknown'}]))
function cleanAllowance(cur, a) {
  const out = {...emptyAllowance(), ...cur}
  for (const [k, f] of Object.entries(a)) {
    if (f.source === 'unknown') { if (f.value !== undefined) throw err('E_INVALID', k + ': an unknown source cannot carry a value'); out[k] = {value: null, source: 'unknown'} }
    else { if (f.value === undefined) throw err('E_INVALID', k + ': a value is required for source ' + f.source); out[k] = {value: f.value, source: f.source} }
  }
  return out
}
export function registerProvider(db, o) {
  if (RESERVED_PROVIDERS.includes(o.id)) throw err('E_CONFLICT', 'provider id is reserved for an existing usage pool')
  if (getProvider(db, o.id)) throw err('E_CONFLICT', 'provider already registered')
  db.prepare('INSERT INTO providers(id,kind,environment,capabilities,allowance,repo_auth,concurrency_limit,created,updated) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(o.id, o.kind ?? 'remote_engineering', o.environment, J(o.capabilities ?? []), J(emptyAllowance()), '{}', o.concurrency_limit ?? null, o.now, o.now)
  return {ok: true, provider: getProvider(db, o.id), mode: MODE}
}
export function updateProvider(db, o) {
  const p = getProvider(db, o.id)
  if (!p) throw err('E_NOT_FOUND', 'provider not found')
  const sets = [], vals = [], put = (c, v) => { sets.push(c + '=?'); vals.push(v) }
  if (o.environment !== undefined) put('environment', o.environment)
  if (o.capabilities !== undefined) put('capabilities', J(o.capabilities))
  if (o.concurrency_limit !== undefined) put('concurrency_limit', o.concurrency_limit)
  if (o.auth_status !== undefined) put('auth_status', o.auth_status)
  if (o.allowance !== undefined) put('allowance', J(cleanAllowance(p.allowance, o.allowance)))
  if (o.repo_authorization !== undefined) {
    const r = o.repo_authorization
    if (r.level !== 'unknown' && !r.evidence.trim()) throw err('E_INVALID', 'repo authorization above unknown needs evidence text')
    const map = {...p.repo_auth}
    if (!map[r.repo] && Object.keys(map).length >= LIMITS.repos) throw err('E_RATE_LIMIT', 'too many repositories on provider')
    map[r.repo] = {level: r.level, evidence: r.evidence, updated: o.now}
    put('repo_auth', J(map))
  }
  if (o.trusted_for_elevated !== undefined) put('trusted_for_elevated', o.trusted_for_elevated ? 1 : 0)
  if (o.paid_usage !== undefined) {
    if (o.paid_usage === 'none' && suspended(p) && !o.paid_usage_evidence?.trim()) throw err('E_INVALID', 'clearing a paid-usage suspension needs evidence text')
    put('paid_usage', o.paid_usage); put('paid_usage_evidence', o.paid_usage_evidence ?? null)
  }
  put('updated', o.now)
  db.prepare(`UPDATE providers SET ${sets.join(', ')} WHERE id=?`).run(...vals, p.id)
  return {ok: true, provider: getProvider(db, p.id), mode: MODE}
}
function activeCount(db, provider) { return row(db, "SELECT COUNT(*) n FROM assignments WHERE provider=? AND status IN ('dispatched','acknowledged','in_progress','pr_open','verifying')", provider).n }
// owner: full view. Anyone else: repo authorization only for repositories of the caller's own assignments (no cross-compartment repo leak).
// Owner mandate: if paid usage is detected or reasonably suspected, new assignments for that provider are suspended. A provider's
// allowance is one account, so an open flag from ANY project blocks new assignments and dispatch for every project until the owner
// reviews it (paid_usage_review). The flag never sets the provider's paid_usage level itself; only an owner confirmation does.
// Refusals never say which project reported it.
const openFlag = (db, provider) => row(db, "SELECT id FROM paid_usage_flags WHERE provider=? AND state='open' LIMIT 1", provider)
export function providerView(db, p, {owner, project}) {
  const own = owner ? null : new Set(rows(db, 'SELECT DISTINCT repo FROM assignments WHERE project=? AND provider=?', project ?? '', p.id).map(r => r.repo))
  const repo_authorization = Object.fromEntries(Object.entries(p.repo_auth).filter(([r]) => owner || own.has(r)))
  const {repo_auth, paid_usage_evidence, last_communication, last_activity, ...rest} = p
  // Non-owners see only their own footprint: provider-wide counts and timestamps would reveal other projects' activity.
  const mine = owner ? null : row(db, "SELECT COUNT(*) n FROM assignments WHERE project=? AND provider=? AND status IN ('dispatched','acknowledged','in_progress','pr_open','verifying')", project ?? '', p.id).n
  const flags = owner ? rows(db, "SELECT id, project, assignment, level, created FROM paid_usage_flags WHERE provider=? AND state='open' ORDER BY id", p.id) : null
  return {...rest, trusted_for_elevated: !!p.trusted_for_elevated, ...(owner ? {paid_usage_evidence, last_communication, last_activity, paid_usage_flags_open: flags, owner_review_needed: flags.length > 0} : {}),
    repo_authorization, suspended: suspended(p),
    suspended_reason: suspended(p) ? 'paid usage ' + p.paid_usage + '; new assignments refused until the owner clears it' : null,
    ...(owner ? {} : {paid_usage_review_pending: !!openFlag(db, p.id)}),
    active_assignments: owner ? activeCount(db, p.id) : mine, fallback: 'none', note: 'Allowance figures are only as good as their source; unknown is not zero and nothing is guaranteed.'}
}

// ---- assignments ----
const scopeNorm = scope => {
  const out = new Set()
  for (const raw of scope) {
    const s = raw.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^\.\//, '')
    if (s === '' || s === '.') { out.add('.'); continue }
    if (s.startsWith('/') || /^[a-zA-Z]:/.test(s) || s.split('/').some(x => x === '..' || x === '') || !/^[A-Za-z0-9_.@/-]{1,200}$/.test(s)) throw err('E_INVALID', 'scope entries must be repo-relative path prefixes')
    out.add(s)
  }
  if (!out.size) throw err('E_INVALID', 'scope must not be empty')
  return [...out].sort()
}
const pathOverlap = (a, b) => a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
export const scopesOverlap = (A, B) => A.some(a => B.some(b => pathOverlap(a, b)))
// gen 0 keeps the original id; a re-create after a terminal row salts the id with a generation counter (deterministic, so replays still dedupe).
export function assignmentId({repo, base_commit, provider, scope, branch, gen = 0}) {
  return 'asg-' + createHash('sha256').update(canonical({repo, base_commit, provider, scope: scopeNorm(scope), branch: branch ?? null, ...(gen ? {gen} : {})})).digest('hex').slice(0, 16)
}
export function expireDue(db, now) { db.prepare(`UPDATE assignments SET status='expired', updated=? WHERE status IN ${NONTERMINAL} AND expires<=?`).run(now, now) }
function visible(db, ctx, id) {
  const r = asgOut(row(db, 'SELECT * FROM assignments WHERE id=?', id))
  if (!r || (ctx.kind !== 'owner' && r.project !== ctx.project)) throw err('E_NOT_FOUND', 'assignment not found')
  return r
}

// Classification tiers (lib/tiers.mjs): a strict project is never assigned to a remote provider; an elevated one only to a provider the owner marked trusted_for_elevated.
function tierGate(o, p) {
  const tier = o.tier ?? 'standard'
  if (tier === 'strict') throw err('E_FORBIDDEN', 'tier_strict: remote providers are refused for this project')
  if (tier === 'elevated' && !(p && p.trusted_for_elevated)) throw err('E_FORBIDDEN', 'tier_elevated_untrusted: provider is not marked trusted for elevated projects')
}
export function createAssignment(db, o) {
  if ((o.tier ?? 'standard') === 'strict') tierGate(o, null)
  expireDue(db, o.now)
  const scope = scopeNorm(o.scope)
  // A terminal row (accepted/rejected/expired/cancelled) is history, never a live assignment: skip past it to the next generation.
  let id
  for (let gen = 0; ; gen++) {
    if (gen > MAX_GENERATIONS) throw err('E_RATE_LIMIT', 'too many past assignments with identical parameters; change base_commit, scope or branch')
    id = assignmentId({repo: o.repo, base_commit: o.base_commit, provider: o.provider, scope, branch: o.branch, gen})
    const existing = asgOut(row(db, 'SELECT * FROM assignments WHERE id=?', id))
    if (!existing) break
    if (TERMINAL.includes(existing.status)) continue
    if (existing.project !== o.project) throw err('E_CONFLICT', UNAVAILABLE)
    return {ok: true, assignment: existing, existing: true, mode: MODE}
  }
  const p = getProvider(db, o.provider)
  if (!p) throw err('E_NOT_FOUND', 'provider not found')
  tierGate(o, p)
  if (suspended(p)) throw err('E_FORBIDDEN', 'provider is suspended (paid usage ' + p.paid_usage + '); new assignments are refused until the owner clears it')
  if (openFlag(db, p.id)) throw err('E_FORBIDDEN', 'paid usage was reported for this provider; new assignments are suspended until the owner reviews it')
  if (o.current_head !== undefined && o.current_head !== o.base_commit) throw err('E_CONFLICT', 'stale base: base_commit differs from the current head')
  const branch = o.branch ?? o.provider + '/' + id
  if (PROTECTED_BRANCH.test(branch) || branch.includes('..') || branch.endsWith('/') || branch.endsWith('.lock')) throw err('E_INVALID', 'branch is protected or malformed')
  const ttl = o.expires_in_s ?? DEFAULT_TTL_S
  for (const a of rows(db, `SELECT id, project, branch, scope FROM assignments WHERE repo=? AND status IN ${NONTERMINAL}`, o.repo)) {
    const clash = a.branch === branch ? 'branch' : scopesOverlap(scope, JSON.parse(a.scope)) ? 'scope' : null
    if (clash) throw err('E_CONFLICT', a.project === o.project ? `${clash} overlaps active assignment ${a.id}` : UNAVAILABLE)
  }
  db.prepare('INSERT INTO assignments(id,project,repo,base_commit,provider,scope,branch,acceptance_criteria,required_tests,resource_restrictions,release_restrictions,status,expires,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, o.project, o.repo, o.base_commit, o.provider, J(scope), branch, J(o.acceptance_criteria ?? []), J(o.required_tests ?? []), J(o.resource_restrictions ?? []),
      o.release_restrictions ?? 'draft_pr_only', 'queued', o.now + ttl, o.now, o.now)
  return {ok: true, assignment: asgOut(row(db, 'SELECT * FROM assignments WHERE id=?', id)), existing: false, mode: MODE}
}

// One coordinator holds dispatch at a time PER AUTHENTICATED PROJECT: the lease is keyed to the caller's project (never a caller-chosen name), so one
// project can neither hold nor starve another's dispatch. Renewing is allowed for the holder label; other labels of the same project wait for the lapse.
function takeCoordinator(db, project, holder, now) {
  const name = 'dispatch:' + project
  const c = row(db, 'SELECT * FROM assignment_coordinator WHERE name=?', name)
  if (c && c.holder !== holder && c.expires > now) throw err('E_CONFLICT', 'another coordinator holds dispatch')
  db.prepare('INSERT INTO assignment_coordinator(name,holder,expires) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET holder=excluded.holder, expires=excluded.expires').run(name, holder, now + COORDINATOR_TTL_S)
  db.prepare("DELETE FROM assignment_coordinator WHERE name='dispatch' OR expires<=?").run(now - 86400)   // legacy global lease and long-lapsed rows
}
function checkDispatch(db, a, o) {
  const p = getProvider(db, a.provider)
  if (!p) throw err('E_NOT_FOUND', 'provider not found')
  tierGate(o, p)
  if (suspended(p)) throw err('E_FORBIDDEN', 'provider is suspended (paid usage ' + p.paid_usage + ')')
  if (openFlag(db, p.id)) throw err('E_FORBIDDEN', 'paid usage was reported for this provider; dispatch is suspended until the owner reviews it')
  if (p.auth_status !== 'ok') throw err('E_CONFLICT', 'provider authentication is ' + p.auth_status + ', not ok')
  const level = p.repo_auth[a.repo]?.level ?? 'unknown'
  if (level !== 'write' && level !== 'pr') throw err('E_FORBIDDEN', 'provider is not authorized to write to this repository (' + level + ')')
  if (p.concurrency_limit == null) throw err('E_CONFLICT', 'provider concurrency limit is unknown')
  if (activeCount(db, p.id) >= p.concurrency_limit) throw err('E_RATE_LIMIT', 'provider concurrency limit reached')
  if (o.current_head === undefined) throw err('E_INVALID', 'current_head is required to dispatch')
  if (o.current_head !== a.base_commit) throw err('E_CONFLICT', 'stale base: base_commit differs from the current head')
  if (!o.coordinator) throw err('E_INVALID', 'coordinator is required to dispatch')
  takeCoordinator(db, a.project, o.coordinator, o.now)
}
const mergeUnique = (cur, add, max, what) => { const m = [...new Set([...cur, ...add])]; if (m.length > max) throw err('E_INVALID', what + ' has too many entries'); return m }
function move(a, to) {
  if (a.status === to || !TRANSITIONS[a.status].includes(to)) throw err('E_CONFLICT', `invalid transition ${a.status} -> ${to}`)
}
function checkPrs(a, prs) { for (const r of prs) if (!r.startsWith(a.repo + '#')) throw err('E_INVALID', 'pr_refs must belong to the assignment repository') }

export function updateAssignment(db, ctx, o) {
  expireDue(db, o.now)
  const a = visible(db, {kind: 'project', project: ctx.project}, o.id)
  const sets = [], vals = [], put = (c, v) => { sets.push(c + '=?'); vals.push(v) }
  if (TERMINAL.includes(a.status)) throw err('E_CONFLICT', 'assignment is ' + a.status)
  // Classification may have been raised since creation: a strict project makes no non-cancel moves (or recordings) at all.
  if (!(o.status === 'cancelled' && o.result_commits === undefined && o.pr_refs === undefined)) tierGate(o, getProvider(db, a.provider))
  if (o.status !== undefined) {
    move(a, o.status)   // an impossible transition is a conflict whoever asks
    if (!PROJECT_STATUSES.includes(o.status)) throw err('E_FORBIDDEN', o.status + ' is decided by the owner (assignment_review) or the daemon, not by the project')
    if (o.status === 'dispatched') checkDispatch(db, a, o)
    put('status', o.status)
  }
  if (o.result_commits !== undefined) put('result_commits', J(mergeUnique(a.result_commits, o.result_commits, LIMITS.commits, 'result_commits')))
  if (o.pr_refs !== undefined) { checkPrs(a, o.pr_refs); put('pr_refs', J(mergeUnique(a.pr_refs, o.pr_refs, LIMITS.prs, 'pr_refs'))) }
  if (!sets.length) throw err('E_INVALID', 'nothing to update')
  put('updated', o.now)
  db.prepare(`UPDATE assignments SET ${sets.join(', ')} WHERE id=?`).run(...vals, a.id)
  return {ok: true, assignment: asgOut(row(db, 'SELECT * FROM assignments WHERE id=?', a.id)), mode: MODE}
}

// Owner-only review: verifying/accepted/rejected. Accepting is the only path that records verified provider activity.
export function reviewAssignment(db, o) {
  expireDue(db, o.now)
  const a = visible(db, {kind: 'owner'}, o.id)
  if (TERMINAL.includes(a.status)) throw err('E_CONFLICT', 'assignment is ' + a.status)
  move(a, o.status)
  db.prepare('UPDATE assignments SET status=?, updated=? WHERE id=?').run(o.status, o.now, a.id)
  if (o.status === 'accepted') db.prepare('UPDATE providers SET last_activity=?, updated=? WHERE id=?').run(o.now, o.now, a.provider)   // MrManager verified the result
  return {ok: true, assignment: asgOut(row(db, 'SELECT * FROM assignments WHERE id=?', a.id)), mode: MODE}
}

export function reviewPaidUsage(db, o) {
  const f = row(db, 'SELECT * FROM paid_usage_flags WHERE id=?', o.id)
  if (!f) throw err('E_NOT_FOUND', 'flag not found')
  if (f.state !== 'open') throw err('E_CONFLICT', 'flag already reviewed (' + f.outcome + ')')
  if (!o.evidence.trim()) throw err('E_INVALID', 'a review needs evidence text')
  db.prepare("UPDATE paid_usage_flags SET state='closed', outcome=?, evidence=?, updated=? WHERE id=?").run(o.outcome === 'confirm' ? 'confirmed' : 'dismissed', o.evidence, o.now, f.id)
  if (o.outcome === 'confirm') {
    const p = getProvider(db, f.provider)
    if (p && (p.paid_usage === 'none' || p.paid_usage === 'unknown' || (p.paid_usage === 'suspected' && f.level === 'detected')))
      db.prepare('UPDATE providers SET paid_usage=?, paid_usage_evidence=?, updated=? WHERE id=?').run(f.level, 'owner confirmed report for ' + f.assignment + ': ' + o.evidence, o.now, f.provider)
  }
  return {ok: true, flag: row(db, 'SELECT * FROM paid_usage_flags WHERE id=?', f.id), provider_paid_usage: getProvider(db, f.provider).paid_usage, mode: MODE}
}

export function cancelAssignment(db, ctx, o) {
  expireDue(db, o.now)
  const a = visible(db, {kind: 'project', project: ctx.project}, o.id)
  if (a.status === 'cancelled') return {ok: true, assignment: a, mode: MODE}
  move(a, 'cancelled')
  db.prepare("UPDATE assignments SET status='cancelled', updated=? WHERE id=?").run(o.now, a.id)
  return {ok: true, assignment: asgOut(row(db, 'SELECT * FROM assignments WHERE id=?', a.id)), mode: MODE}
}

export function manifestFor(db, ctx, o) {
  expireDue(db, o.now)
  const a = visible(db, {kind: 'project', project: ctx.project}, o.id)
  const manifest = buildManifest(a)
  return {ok: true, manifest, body: renderBody(manifest), mode: MODE}
}

export function ingestStatus(db, ctx, o) {
  const r = parseStatusReport(o.text)
  expireDue(db, o.now)
  const a = visible(db, {kind: 'project', project: ctx.project}, r.assignment)
  if (r.branch !== a.branch) throw err('E_FORBIDDEN', 'report names a branch this assignment does not own')
  if (TERMINAL.includes(a.status)) throw err('E_CONFLICT', 'assignment is ' + a.status)
  if (a.status === 'queued') throw err('E_CONFLICT', 'assignment has not been dispatched')
  if (r.seq <= a.last_report_seq) return {ok: true, duplicate: true, assignment: a, mode: MODE}
  tierGate(o, getProvider(db, a.provider))   // tier re-check: a project made strict after dispatch accepts no further progress
  if (r.pr !== undefined) checkPrs(a, [r.pr])
  const sets = ['last_report_seq=?', 'last_message=?', 'updated=?'], vals = [r.seq, r.message ?? null, o.now]
  if (r.status !== a.status) { move(a, r.status); sets.push('status=?'); vals.push(r.status) }
  if (r.commits) { sets.push('result_commits=?'); vals.push(J(mergeUnique(a.result_commits, r.commits, LIMITS.commits, 'commits'))) }
  if (r.pr) { sets.push('pr_refs=?'); vals.push(J(mergeUnique(a.pr_refs, [r.pr], LIMITS.prs, 'pr_refs'))) }
  db.prepare(`UPDATE assignments SET ${sets.join(', ')} WHERE id=?`).run(...vals, a.id)
  // A report is communication, never verified engineering activity. A paid-usage signal is an unauthenticated claim about a provider-wide fact, so it is
  // recorded as per-assignment evidence with an owner-review flag: it blocks new assignments and dispatch for the REPORTING project only, can only escalate,
  // and is cleared only by the owner (paid_usage_review). It never flips the provider-wide state or suspends other projects.
  db.prepare('UPDATE providers SET last_communication=?, updated=? WHERE id=?').run(o.now, o.now, a.provider)
  let flagged = false
  if (r.paid_usage) {
    const f = row(db, "SELECT * FROM paid_usage_flags WHERE assignment=? AND state='open'", a.id)
    if (!f) { db.prepare('INSERT INTO paid_usage_flags(provider,project,assignment,level,created,updated) VALUES(?,?,?,?,?,?)').run(a.provider, a.project, a.id, r.paid_usage, o.now, o.now); flagged = true }
    else if (f.level === 'suspected' && r.paid_usage === 'detected') { db.prepare("UPDATE paid_usage_flags SET level='detected', updated=? WHERE id=?").run(o.now, f.id); flagged = true }
    if (flagged) audit(db, o.now, a.project, 'paid_usage_flag', null, {provider: a.provider, assignment: a.id, level: r.paid_usage})
  }
  return {ok: true, duplicate: false, schema: STATUS_SCHEMA, paid_usage_flagged: flagged || undefined, dispatch_blocked_for_project: flagged || undefined, assignment: asgOut(row(db, 'SELECT * FROM assignments WHERE id=?', a.id)), mode: MODE}
}

export function listAssignments(db, ctx, o) {
  expireDue(db, o.now)
  const where = [], args = []
  if (ctx.kind !== 'owner') { where.push('project=?'); args.push(ctx.project) }
  for (const k of ['status', 'provider', 'repo']) if (o[k] !== undefined) { where.push(k + '=?'); args.push(o[k]) }
  const items = rows(db, `SELECT * FROM assignments ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created, id LIMIT ?`, ...args, o.limit ?? 100).map(asgOut)
  return {ok: true, items, mode: MODE}
}

const RE = {repo: /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, base_commit: /^[0-9a-f]{40}$/, current_head: /^[0-9a-f]{40}$/, id: /^asg-[0-9a-f]{16}$/}
const PRREF = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}#[0-9]{1,9}$/, SHORT = /^[0-9a-f]{7,40}$/
function strict(a) {
  for (const [k, re] of Object.entries(RE)) if (a[k] !== undefined && !re.test(a[k])) throw err('E_INVALID', 'invalid ' + k)
  for (const c of a.result_commits ?? []) if (!SHORT.test(c)) throw err('E_INVALID', 'invalid result_commits entry')
  for (const p of a.pr_refs ?? []) if (!PRREF.test(p)) throw err('E_INVALID', 'invalid pr_refs entry')
  if (a.repo_authorization && !RE.repo.test(a.repo_authorization.repo)) throw err('E_INVALID', 'invalid repo')
  return a
}
// ---- handlers ----
export function createHandlers({db, now, tierOf = () => 'standard'}) {
  const T = fn => tx(db, fn)
  const needScope = ctx => { if (ctx.kind !== 'owner' && !ctx.project) throw err('E_FORBIDDEN', 'project or owner token required') }
  return {
    provider_register: (ctx, a, rid) => T(() => { const r = registerProvider(db, {...a, now: now()}); audit(db, now(), 'owner', 'provider_register', rid, {id: a.id}); return r }),
    provider_update: (ctx, a, rid) => T(() => {
      const r = updateProvider(db, (strict({...a, id: undefined}), {...a, now: now()}))
      audit(db, now(), 'owner', 'provider_update', rid, {id: a.id, fields: Object.keys(a).filter(k => k !== 'id'), paid_usage: a.paid_usage, repo: a.repo_authorization?.repo, level: a.repo_authorization?.level})
      return r
    }),
    provider_status: (ctx, a) => T(() => {
      const owner = ctx.kind === 'owner', ps = (a.id ? [getProvider(db, a.id)] : rows(db, 'SELECT * FROM providers ORDER BY id').map(providerOut))
      if (a.id && !ps[0]) throw err('E_NOT_FOUND', 'provider not found')
      return {ok: true, providers: ps.map(p => providerView(db, p, {owner, project: ctx.project})), mode: MODE}
    }),
    assignment_create: (ctx, a) => T(() => createAssignment(db, {...strict(a), project: ctx.project, tier: tierOf(ctx.project), now: now()})),
    assignment_get: (ctx, a) => T(() => { needScope(ctx); strict(a); expireDue(db, now()); return {ok: true, assignment: visible(db, ctx, a.id), mode: MODE} }),
    assignment_list: (ctx, a) => T(() => { needScope(ctx); strict(a); return listAssignments(db, ctx, {...a, now: now()}) }),
    assignment_update: (ctx, a) => T(() => updateAssignment(db, ctx, {...strict(a), tier: tierOf(ctx.project), now: now()})),
    assignment_review: (ctx, a, rid) => T(() => { const r = reviewAssignment(db, {...strict(a), now: now()}); audit(db, now(), 'owner', 'assignment_review', rid, {id: a.id, status: a.status}); return r }),
    paid_usage_review: (ctx, a, rid) => T(() => { const r = reviewPaidUsage(db, {...a, now: now()}); audit(db, now(), 'owner', 'paid_usage_review', rid, {id: a.id, outcome: a.outcome}); return r }),
    assignment_cancel: (ctx, a) => T(() => cancelAssignment(db, ctx, {...strict(a), now: now()})),
    assignment_manifest: (ctx, a) => T(() => manifestFor(db, ctx, {...strict(a), now: now()})),
    assignment_ingest_status: (ctx, a) => T(() => ingestStatus(db, ctx, {...strict(a), tier: tierOf(ctx.project), now: now()})),
  }
}
