// Machine-readable assignment manifests (mrm-assignment/1) and worker status reports (mrm-assignment-status/1).
// Pure functions: no network, no filesystem. A manifest is rendered into a GitHub issue body or comment as a human summary plus ONE fenced
// JSON block that follows a stable HTML-comment marker, so a parser can read it back. Parsers are strict: unknown keys, wrong types,
// oversize input and ambiguous (multiple-block) input are rejected with E_INVALID. Report text is untrusted data, never instructions.
import {coded} from './schema.mjs'

export const MANIFEST_SCHEMA = 'mrm-assignment/1'
export const STATUS_SCHEMA = 'mrm-assignment-status/1'
export const MANIFEST_MARKER = '<!-- mrm-assignment/1 -->'
export const STATUS_MARKER = '<!-- mrm-assignment-status/1 -->'
export const MAX_MANIFEST_BYTES = 32768
export const MAX_REPORT_BYTES = 16384
// Statuses a remote worker may report. verifying/accepted/rejected are MrManager decisions and can never come from a report.
export const REPORTABLE = ['acknowledged', 'in_progress', 'pr_open']
export const PAID_SIGNALS = ['suspected', 'detected']

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const SHA = /^[0-9a-f]{40}$/, SHORT_SHA = /^[0-9a-f]{7,40}$/
const ID = /^asg-[0-9a-f]{16}$/
const PR = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}#[0-9]{1,9}$/
const BRANCH = /^[A-Za-z0-9_.-][A-Za-z0-9_./-]{0,99}$/
const bad = m => coded('E_INVALID', m)

export const canonical = v => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v)

const isObj = v => v && typeof v === 'object' && !Array.isArray(v)
function keys(o, allowed, required, what) {
  if (!isObj(o)) throw bad(what + ' must be an object')
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(what + '.' + k + ' is not allowed')
  for (const k of required) if (!Object.hasOwn(o, k)) throw bad(what + '.' + k + ' is required')
}
const strs = (v, max, len, what, re) => {
  if (!Array.isArray(v) || v.length > max) throw bad(what + ' must be an array of at most ' + max)
  for (const s of v) if (typeof s !== 'string' || s.length > len || (re && !re.test(s))) throw bad(what + ' has an invalid entry')
  return v
}
const str = (v, what, re, max = 500) => { if (typeof v !== 'string' || v.length > max || (re && !re.test(v))) throw bad('invalid ' + what); return v }

// Extract exactly one marker-prefixed fenced json block. Anything else (no block, two blocks, junk between marker and fence) is rejected.
function extract(text, marker, maxBytes, what) {
  if (typeof text !== 'string') throw bad(what + ' must be text')
  if (Buffer.byteLength(text) > maxBytes) throw coded('E_TOO_LARGE', what + ' is too large')
  const first = text.indexOf(marker)
  if (first < 0) throw bad(what + ' marker not found')
  if (text.indexOf(marker, first + marker.length) >= 0) throw bad(what + ' has more than one marker')
  const m = /^\s*```json\r?\n([\s\S]*?)\r?\n```/.exec(text.slice(first + marker.length))
  if (!m) throw bad(what + ' fenced json block must directly follow the marker')
  try { return JSON.parse(m[1]) } catch { throw bad(what + ' is not valid JSON') }
}
const fence = (marker, obj) => marker + '\n```json\n' + JSON.stringify(obj, null, 2) + '\n```'

export function validateManifest(m) {
  keys(m, ['schema', 'assignment', 'repo', 'base_commit', 'provider', 'scope', 'branch', 'acceptance_criteria', 'required_tests', 'resource_restrictions',
    'release_restrictions', 'rules', 'expires_at', 'report'], ['schema', 'assignment', 'repo', 'base_commit', 'provider', 'scope', 'branch', 'release_restrictions', 'expires_at'], 'manifest')
  if (m.schema !== MANIFEST_SCHEMA) throw bad('unsupported manifest schema')
  str(m.assignment, 'assignment', ID); str(m.repo, 'repo', REPO); str(m.base_commit, 'base_commit', SHA); str(m.provider, 'provider', /^[a-z][a-z0-9-]{0,39}$/)
  strs(m.scope, 20, 200, 'scope'); str(m.branch, 'branch', BRANCH, 100)
  if (m.acceptance_criteria !== undefined) strs(m.acceptance_criteria, 20, 300, 'acceptance_criteria')
  if (m.required_tests !== undefined) strs(m.required_tests, 20, 200, 'required_tests')
  if (m.resource_restrictions !== undefined) strs(m.resource_restrictions, 10, 200, 'resource_restrictions')
  if (m.release_restrictions !== 'draft_pr_only') throw bad('release_restrictions must be draft_pr_only')
  if (Number.isNaN(Date.parse(str(m.expires_at, 'expires_at', null, 40)))) throw bad('invalid expires_at')
  return m
}
export function parseManifest(text) { return validateManifest(extract(text, MANIFEST_MARKER, MAX_MANIFEST_BYTES, 'manifest')) }

export function buildManifest(a) {
  return validateManifest({schema: MANIFEST_SCHEMA, assignment: a.id, repo: a.repo, base_commit: a.base_commit, provider: a.provider, scope: a.scope, branch: a.branch,
    acceptance_criteria: a.acceptance_criteria, required_tests: a.required_tests, resource_restrictions: a.resource_restrictions, release_restrictions: a.release_restrictions,
    rules: {draft_pr_only: true, merge: false, deploy: false, release: false}, expires_at: new Date(a.expires * 1000).toISOString(),
    report: {schema: STATUS_SCHEMA, allowed_status: REPORTABLE}})
}

// Issue body or comment text: a short human summary, then the machine block. Contains no project names, paths or hosts.
export function renderBody(m) {
  const list = (t, xs) => xs?.length ? ['', '**' + t + '**', ...xs.map(x => '- ' + x)] : []
  return ['## MrManager assignment ' + m.assignment, '',
    `Repository \`${m.repo}\`, base commit \`${m.base_commit}\`, branch \`${m.branch}\`. Open a **draft** pull request only. Do not merge, deploy or release.`,
    ...list('Scope', m.scope), ...list('Acceptance criteria', m.acceptance_criteria), ...list('Required tests', m.required_tests), ...list('Resource restrictions', m.resource_restrictions),
    '', 'Expires ' + m.expires_at + '. Report progress by posting a comment that contains the `' + STATUS_SCHEMA + '` block.', '', fence(MANIFEST_MARKER, m), ''].join('\n')
}

export function renderStatusTemplate(id, branch) {
  return fence(STATUS_MARKER, {schema: STATUS_SCHEMA, assignment: id, seq: 1, status: 'in_progress', branch, message: ''})
}

export function parseStatusReport(text) {
  const r = extract(text, STATUS_MARKER, MAX_REPORT_BYTES, 'status report')
  keys(r, ['schema', 'assignment', 'seq', 'status', 'branch', 'commits', 'pr', 'message', 'paid_usage'], ['schema', 'assignment', 'seq', 'status', 'branch'], 'report')
  if (r.schema !== STATUS_SCHEMA) throw bad('unsupported status schema')
  str(r.assignment, 'assignment', ID)
  if (!Number.isSafeInteger(r.seq) || r.seq < 1 || r.seq > 1e9) throw bad('invalid seq')
  if (!REPORTABLE.includes(r.status)) throw bad('status is not reportable by a worker')
  str(r.branch, 'branch', BRANCH, 100)
  if (r.commits !== undefined) strs(r.commits, 50, 40, 'commits', SHORT_SHA)
  if (r.pr !== undefined) str(r.pr, 'pr', PR, 220)
  if (r.message !== undefined) str(r.message, 'message', null, 500)
  if (r.paid_usage !== undefined && !PAID_SIGNALS.includes(r.paid_usage)) throw bad('invalid paid_usage signal')
  return r
}
