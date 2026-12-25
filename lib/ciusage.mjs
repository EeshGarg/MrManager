// GitHub Actions consumption monitor (owner only, never MCP). Read-only: uses the `gh` CLI only if it is installed and already
// authenticated (never logs in, never retries an auth failure) and `git diff --name-only` locally. Minutes are ESTIMATES from run
// timestamps (wall time of completed runs), not billed minutes. Classified projects are never touched.
import {execFileSync} from 'node:child_process'

const RUN_FIELDS = 'databaseId,workflowName,status,conclusion,createdAt,updatedAt,event,headSha'
const FAILED = new Set(['failure', 'timed_out', 'startup_failure'])
const AUTH_HINT = /auth|login|401|403|credential|token/i

// Default runner: no shell, bounded, never prompts. Returns {code, stdout, stderr}; ENOENT is code 'ENOENT'.
export function defaultRun(cmd, args, {timeout = 30000} = {}) {
  try {
    const stdout = execFileSync(cmd, args, {encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 8 * 1048576, stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0'}})
    return {code: 0, stdout, stderr: ''}
  } catch (e) { return {code: e.code === 'ENOENT' ? 'ENOENT' : (e.status ?? 1), stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '')} }
}

export function parseGithubRemote(url) {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim())
  return m ? `${m[1]}/${m[2]}` : null
}

// A change is "report-only" when every touched file is markdown or under the report/competitor/doc folders (the linux.yml filter).
export const isReportOnlyPath = f => /\.md$/i.test(f) || /^(reports|competitors|docs)\//.test(f)
export const isReportOnlyFiles = files => Array.isArray(files) && files.length > 0 && files.every(isReportOnlyPath)

const wallMin = r => {
  const a = Date.parse(r.createdAt), b = Date.parse(r.updatedAt)
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? (b - a) / 60000 : 0
}
const r1 = n => Math.round(n * 10) / 10

// Pure: runs from `gh run list`, within the window, plus a sha -> report-only? lookup (true/false/null for unknown).
export function summarizeRuns(runs, {sinceMs, reportOnly = () => null} = {}) {
  const by = {}, out = {runs: 0, completed: 0, failures: 0, est_wall_minutes: 0, report_only_runs: 0, report_only_est_minutes: 0, unknown_commit_runs: 0}
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r || (sinceMs && Date.parse(r.createdAt) < sinceMs)) continue
    const done = r.status === 'completed', mins = done ? wallMin(r) : 0, w = String(r.workflowName ?? 'unknown').slice(0, 80)
    const b = by[w] ??= {runs: 0, failures: 0, est_wall_minutes: 0}
    out.runs++; b.runs++
    if (done) { out.completed++; out.est_wall_minutes += mins; b.est_wall_minutes += mins }
    if (FAILED.has(r.conclusion)) { out.failures++; b.failures++ }
    const ro = r.headSha ? reportOnly(r.headSha) : null
    if (ro === true) { out.report_only_runs++; out.report_only_est_minutes += mins } else if (ro === null) out.unknown_commit_runs++
  }
  for (const b of Object.values(by)) b.est_wall_minutes = r1(b.est_wall_minutes)
  out.est_wall_minutes = r1(out.est_wall_minutes); out.report_only_est_minutes = r1(out.report_only_est_minutes)
  return {...out, per_workflow: by}
}

// projects: [{name, root}] already filtered to eligible, non-classified. run(cmd,args,opts) is injectable.
export function ciUsage({projects, days = 7, now = () => Math.floor(Date.now() / 1000), run = defaultRun, perRepoLimit = 100} = {}) {
  const d = Math.min(30, Math.max(1, Math.floor(Number(days)) || 7)), sinceMs = now() * 1000 - d * 86400000
  const res = {days: d, estimate: true, note: 'Minutes are wall-clock estimates from run timestamps, not billed minutes (billing differs by runner type and rounding).',
    status: 'ok', projects: [], skipped: {no_github_remote: 0, error: 0}, totals: {}}
  const v = run('gh', ['--version'], {timeout: 10000})
  if (v.code !== 0) return {...res, status: 'gh_unavailable', note: res.note + ' The gh CLI is not installed.'}
  const a = run('gh', ['auth', 'status'], {timeout: 15000})
  if (a.code !== 0) return {...res, status: 'gh_unauthenticated', note: res.note + ' gh is not authenticated; nothing was attempted (no login is ever triggered).'}
  for (const p of projects ?? []) {
    const rem = run('git', ['-C', p.root, 'remote', 'get-url', 'origin'], {timeout: 10000})
    const slug = rem.code === 0 ? parseGithubRemote(rem.stdout) : null
    if (!slug) { res.skipped.no_github_remote++; continue }
    const l = run('gh', ['run', 'list', '-R', slug, '--json', RUN_FIELDS, '--limit', String(perRepoLimit)], {timeout: 30000})
    if (l.code !== 0) {
      if (AUTH_HINT.test(l.stderr)) { res.status = 'gh_unauthenticated'; break }   // no retry on auth failure
      res.skipped.error++; res.projects.push({project: p.name, error: 'gh_run_list_failed'}); continue
    }
    let runs
    try { runs = JSON.parse(l.stdout) } catch { res.skipped.error++; res.projects.push({project: p.name, error: 'gh_output_unparseable'}); continue }
    const cache = new Map()
    const reportOnly = sha => {
      if (!/^[0-9a-f]{40,64}$/i.test(sha)) return null
      if (!cache.has(sha)) {
        const g = run('git', ['-C', p.root, 'diff', '--name-only', `${sha}^`, sha], {timeout: 15000})
        cache.set(sha, g.code === 0 ? isReportOnlyFiles(g.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) : null)
      }
      return cache.get(sha)
    }
    res.projects.push({project: p.name, ...summarizeRuns(runs, {sinceMs, reportOnly})})
  }
  const ok = res.projects.filter(p => !p.error), sum = k => r1(ok.reduce((n, p) => n + p[k], 0))
  res.totals = {repos: ok.length, runs: sum('runs'), completed: sum('completed'), failures: sum('failures'), est_wall_minutes: sum('est_wall_minutes'),
    report_only_runs: sum('report_only_runs'), report_only_est_minutes: sum('report_only_est_minutes'), unknown_commit_runs: sum('unknown_commit_runs')}
  res.report_only_note = 'report_only_runs: runs whose commit touched only *.md, reports/, competitors/ or docs/ (what a paths-ignore filter would skip).'
  return res
}

// ---------- ops ----------
export const OPS_FRAGMENT = {
  ci_usage: {auth: 'owner', desc: 'Owner only, never on MCP. Read-only GitHub Actions consumption estimate per eligible non-classified project with a GitHub remote, via the already-authenticated gh CLI (reports gh_unavailable / gh_unauthenticated otherwise; never logs in). Run counts, estimated wall minutes (not billed minutes), failures, and runs a report-only paths filter would have skipped.',
    input: {type: 'object', properties: {days: {type: 'integer', minimum: 1, maximum: 30}}, required: [], additionalProperties: false}},
}

// eligible(): [{name, root}] non-classified projects.
export function createHandlers({now, eligible, run = defaultRun} = {}) {
  return {ci_usage: (ctx, a) => ciUsage({projects: eligible(), days: a.days ?? 7, now, run})}
}
