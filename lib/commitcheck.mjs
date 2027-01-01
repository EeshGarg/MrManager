// Commit check: refuses commit messages that carry AI co-author trailers, AI provider branding or AI session links.
// Human co-authors, [skip ci] and license or copyright notices are untouched. The same patterns drive the JS check
// (used for audits and tests) and the self-contained POSIX sh commit-msg hook, which needs no node and no MrManager path.
import {existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {execFileSync} from 'node:child_process'

const AI = 'claude|anthropic|openai|codex|copilot|chatgpt|gemini|cursor|devin|aider|gpt-[0-9]'
// POSIX ERE, matched case-insensitively, one line at a time.
export const RULES = [
  {id: 'ai-co-author', ere: `^[[:space:]]*co-authored-by:.*(${AI})`},
  {id: 'ai-co-author', ere: 'noreply@anthropic\\.com'},
  {id: 'ai-branding', ere: `generated (with|by|using) \\[?(${AI})`},
  {id: 'ai-session-link', ere: 'claude\\.ai/(code|chat|share)|chatgpt\\.com/(codex|share|c/)'},
  {id: 'ai-session-link', ere: '^[[:space:]]*(claude|codex)-session:'},
]
const toJs = ere => new RegExp(ere.replaceAll('[[:space:]]', '\\s'), 'i')
const JS = RULES.map(r => ({id: r.id, re: toJs(r.ere)}))

// Lines git strips (comment lines) are ignored, as is everything below git's scissors line in a verbose commit.
export function checkMessage(text) {
  const found = []
  for (const [i, line] of String(text).split(/\r?\n/).entries()) {
    if (/^# -+ >8 -+/.test(line)) break
    if (line.startsWith('#')) continue
    for (const r of JS) if (r.re.test(line)) { found.push({line: i + 1, rule: r.id, text: line.trim().slice(0, 200)}); break }
  }
  return found
}

export const HOOK_MARK = '# mrmanager-commit-check'
export function hookScript() {
  const ere = RULES.map(r => r.ere).join('|')
  return `#!/bin/sh
${HOOK_MARK} v1: refuse AI co-author trailers, AI branding and AI session links. Installed by mr commit-check --install.
msg="$1"
hits=$(sed -e '/^# -* >8 -*/,$d' -e '/^#/d' "$msg" | grep -n -i -E '${ere.replaceAll("'", "'\\''")}')
if [ -n "$hits" ]; then
  echo "commit refused: remove AI co-author trailers, AI branding and AI session links:" >&2
  echo "$hits" >&2
  exit 1
fi
exit 0
`
}

function hooksDir(repo) {
  const out = execFileSync('git', ['-C', repo, 'rev-parse', '--git-path', 'hooks'], {encoding: 'utf8'}).trim()
  return resolve(repo, out)
}

// Installs the hook in one repository. An existing hook that is not ours is left alone and reported.
export function install(repo) {
  const dir = hooksDir(repo), file = join(dir, 'commit-msg')
  if (existsSync(file) && !readFileSync(file, 'utf8').includes(HOOK_MARK)) return {repo, installed: false, reason: 'existing commit-msg hook is not ours; add the check to it by hand', file}
  mkdirSync(dir, {recursive: true})
  writeFileSync(file, hookScript().replace(/\r\n/g, '\n'))
  try { chmodSync(file, 0o755) } catch {}
  return {repo, installed: true, file}
}

// Read-only audit of a commit range.
export function auditRange(repo, range) {
  const raw = execFileSync('git', ['-C', repo, 'log', '--format=%H%x1f%B%x1e', range], {encoding: 'utf8', maxBuffer: 256 << 20})
  const commits = raw.split('\x1e').map(s => s.replace(/^\s+/, '')).filter(Boolean)
  const bad = []
  for (const c of commits) { const [id, body] = c.split('\x1f'); const f = checkMessage(body); if (f.length) bad.push({commit: id.slice(0, 12), rules: [...new Set(f.map(x => x.rule))]}) }
  return {repo, range, commits: commits.length, flagged: bad.length, sample: bad.slice(0, 20)}
}

export function commitCheckCommand(rest, flags, print) {
  const repo = flags.repo ? String(flags.repo) : '.'
  if (flags.install) return print(install(repo))
  if (flags.hook) return process.stdout.write(hookScript())
  if (flags.range) return print(auditRange(repo, String(flags.range)))
  const file = flags.file ?? rest[0]
  if (!file) throw Object.assign(Error('usage: mr commit-check --install [--repo DIR] | --file MSG | --range A..B [--repo DIR] | --hook'), {code: 'E_INVALID'})
  const found = checkMessage(readFileSync(String(file), 'utf8'))
  print({ok: !found.length, found})
  if (found.length) process.exitCode = 1
}
