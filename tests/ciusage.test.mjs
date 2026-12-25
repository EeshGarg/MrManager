import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync, rmSync} from 'node:fs'
import {ciUsage, summarizeRuns, parseGithubRemote, isReportOnlyFiles, createHandlers} from '../lib/ciusage.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'

const SHA = c => c.repeat(40)
const NOW = Date.parse('2026-12-25T12:00:00Z') / 1000
const run = (id, wf, status, conclusion, start, mins, sha, event = 'push') => ({databaseId: id, workflowName: wf, status, conclusion, event, headSha: sha,
  createdAt: new Date(Date.parse(start)).toISOString(), updatedAt: new Date(Date.parse(start) + mins * 60000).toISOString()})
const RUNS = [
  run(1, 'linux', 'completed', 'success', '2026-12-24T10:00:00Z', 10, SHA('a')),
  run(2, 'linux', 'completed', 'failure', '2026-12-24T11:00:00Z', 4, SHA('b')),     // report-only commit
  run(3, 'linux', 'completed', 'success', '2026-12-24T12:00:00Z', 6, SHA('c')),     // report-only commit
  run(4, 'other', 'in_progress', null, '2026-12-25T11:00:00Z', 0, SHA('d')),         // not counted for minutes
  run(5, 'linux', 'completed', 'success', '2026-11-01T10:00:00Z', 50, SHA('a')),    // outside the window
  run(6, 'linux', 'completed', 'success', '2026-12-24T13:00:00Z', 2, SHA('e')),     // unknown commit
]
const FILES = {[SHA('a')]: 'lib/x.mjs\nREADME.md', [SHA('b')]: 'reports/r.md\nCHANGELOG.md', [SHA('c')]: 'docs/a.md', [SHA('d')]: 'lib/y.mjs'}
function fake({gh = 0, auth = 0, remote = 'https://github.com/o/r.git', runs = RUNS, listCode = 0, listErr = ''} = {}) {
  const calls = []
  const f = (cmd, args) => {
    calls.push([cmd, ...args])
    if (cmd === 'gh' && args[0] === '--version') return {code: gh === 'ENOENT' ? 'ENOENT' : 0, stdout: 'gh 2', stderr: ''}
    if (cmd === 'gh' && args[0] === 'auth') return {code: auth, stdout: '', stderr: ''}
    if (cmd === 'gh' && args[0] === 'run') return {code: listCode, stdout: JSON.stringify(runs), stderr: listErr}
    if (cmd === 'git' && args.includes('remote')) return {code: remote ? 0 : 1, stdout: remote + '\n', stderr: ''}
    if (cmd === 'git' && args.includes('diff')) { const sha = args[args.length - 1]; return sha in FILES ? {code: 0, stdout: FILES[sha], stderr: ''} : {code: 128, stdout: '', stderr: 'bad'} }
    throw new Error('unexpected ' + cmd)
  }
  f.calls = calls
  return f
}
const P = [{name: 'alpha', root: '/x/alpha'}]

test('remote parsing and report-only classification', () => {
  assert.equal(parseGithubRemote('https://github.com/o/r.git'), 'o/r')
  assert.equal(parseGithubRemote('git@github.com:o/r.git'), 'o/r')
  assert.equal(parseGithubRemote('https://gitlab.com/o/r.git'), null)
  assert.equal(parseGithubRemote('https://github.com/o/r; rm'), null)
  assert.equal(isReportOnlyFiles(['a.md', 'reports/x.json', 'docs/y.png', 'competitors/z']), true)
  assert.equal(isReportOnlyFiles(['a.md', 'lib/x.mjs']), false)
  assert.equal(isReportOnlyFiles([]), false)
})

test('counts, per-workflow minutes, failures and report-only runs', () => {
  const f = fake()
  const r = ciUsage({projects: P, days: 7, now: () => NOW, run: f})
  assert.equal(r.status, 'ok'); assert.equal(r.estimate, true)
  const p = r.projects[0]
  assert.equal(p.runs, 5); assert.equal(p.completed, 4); assert.equal(p.failures, 1)
  assert.equal(p.est_wall_minutes, 22)
  assert.deepEqual(p.per_workflow.linux, {runs: 4, failures: 1, est_wall_minutes: 22})
  assert.equal(p.per_workflow.other.est_wall_minutes, 0)
  assert.equal(p.report_only_runs, 2); assert.equal(p.report_only_est_minutes, 10); assert.equal(p.unknown_commit_runs, 1)
  assert.equal(r.totals.runs, 5); assert.equal(r.totals.report_only_runs, 2)
  const list = f.calls.find(c => c[0] === 'gh' && c[1] === 'run')
  assert.deepEqual(list.slice(0, 4), ['gh', 'run', 'list', '-R']); assert.ok(list.includes('--limit') && list.includes('100'))
  assert.ok(list[list.indexOf('--json') + 1].includes('workflowName'))
})

test('gh missing or unauthenticated: reported, nothing else attempted, no login or retry', () => {
  for (const [opt, want] of [[{gh: 'ENOENT'}, 'gh_unavailable'], [{auth: 1}, 'gh_unauthenticated']]) {
    const f = fake(opt), r = ciUsage({projects: P, now: () => NOW, run: f})
    assert.equal(r.status, want); assert.deepEqual(r.projects, [])
    assert.ok(!f.calls.some(c => c.includes('login')))
    assert.ok(!f.calls.some(c => c[0] === 'gh' && c[1] === 'run'))
    assert.equal(f.calls.filter(c => c[1] === 'auth').length, want === 'gh_unauthenticated' ? 1 : 0)
  }
  const f = fake({listCode: 1, listErr: 'HTTP 401: bad credentials'}), r = ciUsage({projects: [...P, {name: 'beta', root: '/x/b'}], now: () => NOW, run: f})
  assert.equal(r.status, 'gh_unauthenticated')
  assert.equal(f.calls.filter(c => c[0] === 'gh' && c[1] === 'run').length, 1, 'no retry after an auth failure')
})

test('non-GitHub remotes are skipped; other list errors are per-repo', () => {
  assert.equal(ciUsage({projects: P, now: () => NOW, run: fake({remote: 'https://example.org/a/b'})}).skipped.no_github_remote, 1)
  const r = ciUsage({projects: P, now: () => NOW, run: fake({listCode: 1, listErr: 'rate limited'})})
  assert.equal(r.status, 'ok'); assert.equal(r.projects[0].error, 'gh_run_list_failed'); assert.equal(r.totals.repos, 0)
})

test('summarizeRuns is pure and tolerates junk', () => {
  assert.equal(summarizeRuns(null).runs, 0)
  assert.equal(summarizeRuns([null, {}], {}).runs, 1)
})

test('ci_usage is owner-only, never on MCP, and the handler passes eligible projects through', () => {
  assert.equal(OPS.ci_usage.auth, 'owner')
  assert.equal(mcpTools().some(t => t.name === 'ci_usage'), false)
  const h = createHandlers({now: () => NOW, eligible: () => P, run: fake()})
  assert.equal(h.ci_usage({}, {days: 7}).projects[0].project, 'alpha')
})
