// Logical project identity: one id per repository, shared across Git worktrees.
import {execFileSync} from 'node:child_process'
import {realpathSync} from 'node:fs'
import {basename, dirname, resolve, sep} from 'node:path'
import {createHash} from 'node:crypto'
import {coded} from './schema.mjs'

// Long, case-correct path (expands 8.3 short names such as USERNA~1) when the path exists.
const real = p => { try { return realpathSync.native(p) } catch { return resolve(p) } }
const norm = p => {
  const r = real(p).replace(/[\\/]+/g, sep)
  return r.length > 3 && r.endsWith(sep) ? r.slice(0, -1) : r
}
export const pathKey = p => process.platform === 'win32' ? norm(p).toLowerCase() : norm(p)

export function within(child, parent) {
  const c = pathKey(child), p = pathKey(parent)
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep)
}

// Strip any credentials embedded in a remote URL before it is stored anywhere.
export function redactRemote(url) {
  if (!url) return null
  try {
    const u = new URL(url)
    u.username = ''; u.password = ''
    return u.toString()
  } catch { return url.replace(/^[^@/]+@/, m => m.includes(':') && !m.includes('//') ? m : '') }
}

export function projectId(canonicalRoot) {
  const slug = basename(canonicalRoot).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'project'
  return (/^[a-z]/.test(slug) ? slug : 'p-' + slug).slice(0, 33) + '-' + createHash('sha256').update(pathKey(canonicalRoot)).digest('hex').slice(0, 6)
}

export function discoverProject(root = '.') {
  // A slow or overloaded host can make git take longer than a short deadline; that must never be reported as "not a Git repository".
  const timeout = Number(process.env.MR_GIT_TIMEOUT_MS) || 30000
  const git = (...a) => execFileSync('git', ['-C', root, ...a], {encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout}).trim()
  let top, common
  try {
    top = norm(git('rev-parse', '--show-toplevel'))
    common = norm(git('rev-parse', '--path-format=absolute', '--git-common-dir'))
  } catch (e) {
    if (e?.code === 'ETIMEDOUT') throw coded('E_UNAVAILABLE', `git did not answer within ${timeout} ms for ${resolve(root)}; retry (host may be overloaded)`)
    throw coded('E_NOT_GIT', 'not inside a Git repository: ' + resolve(root))
  }
  let remote = null
  try { remote = redactRemote(git('config', '--get', 'remote.origin.url')) } catch {}
  // Linked worktrees share the main repository's common .git directory.
  const canonical = basename(common).toLowerCase() === '.git' ? dirname(common) : top
  return {id: projectId(canonical), root: canonical, worktree: top, remote}
}
