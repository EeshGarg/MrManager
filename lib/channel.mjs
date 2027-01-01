// Shared coordination channel: sanitized, informational-only file messages between projects.
// Every write is atomic; no message file is ever overwritten. Contents are untrusted data for readers.
import {closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeSync, writeFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {basename, join} from 'node:path'

// No per-project knowledge folder here: every project on the machine can read this channel, so a restricted
// compartment's files must not live in it.
export const SUBDIRS = ['announcements', 'proposals', 'acknowledgements', 'requests', 'responses', 'compatibility', 'status', 'mrm']
const MAX_CONTENT = 65536
const MAX_READ = 256 * 1024
const IDENT = /^[a-z0-9][a-z0-9-]{0,39}$/
const NAME_RE = /^(\d{4}-\d{2}-\d{2}T\d{6}Z)-([a-z0-9][a-z0-9-]*?)-([0-9a-f]{6})-/

const fail = (code, msg) => Object.assign(new Error(msg), {code})
const ident = (v, what) => {
  if (typeof v !== 'string' || !IDENT.test(v)) throw fail('E_ARGUMENT', `invalid ${what}: ${String(v)}`)
  return v
}
const subPath = (dir, sub) => {
  if (!SUBDIRS.includes(sub)) throw fail('E_ARGUMENT', 'unknown subdirectory: ' + String(sub))
  return join(dir, sub)
}
export const utcCompact = (d = new Date()) => d.toISOString().replace(/:/g, '').replace(/\.\d{3}Z$/, 'Z')
const slugify = t => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'message'

const RULES = [
  [/[0-9a-fA-F]{64,}/, 'hex token of 64+ characters'],
  [/\bsk-[A-Za-z0-9_-]{8,}/, 'API key (sk-...)'],
  [/\bghp_[A-Za-z0-9]{8,}/, 'API key (ghp_...)'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{3,}/i, 'bearer credential'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, 'email address'],
  [/\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\r\n<>"|?*]+/i, 'Windows user profile path (use %USERPROFILE%)'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, 'private key block'],
  [/\\\\[A-Za-z0-9_.-]+\\[^\s\\]+/, 'UNC path'],
  [/(?<![\w.:/])\/(?:(?:[A-Za-z0-9._@-]+\/)+[A-Za-z0-9._@-]*|(?:tmp|etc|home|var|usr|opt|root|mnt|proc|srv|dev|bin|Users|Volumes)\b)/, 'absolute POSIX path'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/, 'IPv4 address'],
  [/(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4})?|::[0-9a-f]{1,4})(?![\w:])/i, 'IPv6 address'],
  [/\b(?:[A-Za-z0-9-]+\.)+(?:com|net|org|io|dev|edu|gov|ai|app|cloud|xyz|info|biz|local|lan|internal|corp|home|localdomain)\b/i, 'hostname'],
  [/\b(?:[a-z0-9-]{2,}\.){2,}(?!(?:mjs|cjs|js|ts|json|md|txt|log|sql|db|yml|yaml|test|sh|ps1|html|css|png|jpg|csv|lock|tmp)\b)[a-z]{2,6}\b/, 'hostname'],
  [/\b(?:password|secret|token|api[_-]?key)\s*[=:]\s*\S+/i, 'credential assignment'],
]

// Returns {ok, problems[]}. Flags secrets, personal identifiers, profile paths and oversize text.
export function sanitize(text) {
  const s = String(text ?? '')
  const problems = []
  if (Buffer.byteLength(s, 'utf8') > MAX_CONTENT) problems.push('content over 64 KB')
  for (const [re, what] of RULES) if (re.test(s)) problems.push(what)
  return {ok: problems.length === 0, problems}
}

// Replaces every sanitizer-flagged span with [redacted] (for callers that publish derived text rather than reject it).
export function scrub(text) {
  let s = String(text ?? '')
  for (const [re] of RULES) s = s.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), '[redacted]')
  return s
}

const refuse = content => {
  const s = sanitize(content)
  if (!s.ok) throw Object.assign(new Error('refused by sanitizer: ' + s.problems.join('; ')), {code: 'E_SANITIZE', problems: s.problems})
}

function writeTmp(tmp, content) {
  const fd = openSync(tmp, 'wx')
  try { writeSync(fd, content); fsyncSync(fd) } finally { closeSync(fd) }
}

// Overwrites file atomically (used only for a project's own status file and the cursor).
function replaceAtomic(file, content) {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  writeTmp(tmp, content)
  renameSync(tmp, file)
}

// Creates file atomically and never overwrites: hard-link fails with EEXIST if the name is taken.
function createNew(file, content) {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  writeTmp(tmp, content)
  try { linkSync(tmp, file); return true } catch (e) { if (e.code === 'EEXIST') return false; throw e } finally { unlinkSync(tmp) }
}

export function ensureChannel(dir) {
  mkdirSync(dir, {recursive: true})
  for (const sub of SUBDIRS) mkdirSync(join(dir, sub), {recursive: true})
  return dir
}

// Publishes one new message file. Markdown by default; .json when `json` is given.
export function publish(dir, sub, {from, kind, title = '', body = '', classification = 'L1', json} = {}) {
  ident(from, 'from'); ident(kind, 'kind')
  if (typeof classification !== 'string' || !/^[A-Z0-9-]{1,16}$/.test(classification)) throw fail('E_ARGUMENT', 'invalid classification')
  const target = subPath(dir, sub)
  mkdirSync(target, {recursive: true})
  const now = new Date()
  const stamp = utcCompact(now)
  const slug = slugify(title)
  const ext = json === undefined ? 'md' : 'json'
  for (let i = 0; i < 20; i++) {
    const id = randomBytes(3).toString('hex')
    const name = `${stamp}-${from}-${id}-${slug}.${ext}`
    const content = json === undefined
      ? `---\nid: ${id}\nfrom: ${from}\nkind: ${kind}\nclassification: ${classification}\nutc: ${now.toISOString()}\n---\n\n# ${title}\n\n${body}\n`
      : JSON.stringify({id, from, kind, classification, utc: now.toISOString(), title, data: json}, null, 2) + '\n'
    refuse(content)
    const file = join(target, name)
    if (createNew(file, content)) return {id, name, sub, path: file, utc: now.toISOString()}
  }
  throw fail('E_COLLISION', 'could not allocate a unique file name')
}

// Atomically replaces status/<from>.md. Only the named project's own status file is touched.
export function publishStatus(dir, from, body = '') {
  ident(from, 'from')
  const now = new Date().toISOString()
  const content = `# status: ${from}\nutc: ${now}\n\n${body}\n`
  refuse(content)
  mkdirSync(join(dir, 'status'), {recursive: true})
  const file = join(dir, 'status', `${from}.md`)
  replaceAtomic(file, content)
  return {path: file, utc: now}
}

function describe(sub, name, st) {
  if (sub === 'status') return {from: name.replace(/\.md$/, ''), utc: st.mtime.toISOString(), key: `${utcCompact(st.mtime)}-${name}`}
  const m = NAME_RE.exec(name)
  if (!m) return {from: null, utc: st.mtime.toISOString(), key: name}
  const utc = m[1].replace(/^(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1T$2:$3:$4Z')
  return {from: m[2], utc, key: name}
}

// Lists entries newer than the cursor (per subdirectory, by key) and advances the cursor atomically.
// Returns metadata only; use read() for contents. Skips .tmp, exclude_from files and files over 256 KB.
export function readNew(dir, cursorFile, {subs = SUBDIRS, exclude_from = null} = {}) {
  let cursor = {}
  try { cursor = JSON.parse(readFileSync(cursorFile, 'utf8')) } catch {}
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) cursor = {}
  const next = {...cursor}
  const out = []
  for (const sub of subs) {
    subPath(dir, sub)
    let names
    try { names = readdirSync(join(dir, sub)) } catch { continue }
    // Cursor = set of keys already delivered (bounded), not a high-water mark: names have one-second resolution
    // plus a random id, so a same-second file can sort before one already seen and would otherwise be skipped.
    const prev = cursor[sub]
    const seenSet = new Set(Array.isArray(prev?.seen) ? prev.seen : [])
    const legacy = typeof prev === 'string' ? prev : null
    const found = []
    for (const name of names) {
      if (name.endsWith('.tmp') || name.startsWith('.')) continue
      const path = join(dir, sub, name)
      let st
      try { st = statSync(path) } catch { continue }
      if (!st.isFile()) continue
      const d = describe(sub, name, st)
      if (legacy !== null && d.key <= legacy) { seenSet.add(d.key); continue }   // migrate an old high-water cursor
      if (seenSet.has(d.key)) continue
      found.push({...d, name, size: st.size, path})
    }
    found.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    if (found.length || legacy !== null) {
      const keys = [...seenSet, ...found.map(f => f.key)].sort()
      next[sub] = {seen: keys.slice(-5000)}
    }
    for (const f of found) {
      if (f.from !== null && f.from === exclude_from) continue
      if (f.size > MAX_READ) continue
      out.push({sub, name: f.name, from: f.from, utc: f.utc, size: f.size, path: f.path})
    }
  }
  if (JSON.stringify(next) !== JSON.stringify(cursor)) {
    mkdirSync(join(cursorFile, '..'), {recursive: true})
    replaceAtomic(cursorFile, JSON.stringify(next, null, 2) + '\n')
  }
  return out
}

// Reads at most maxBytes of one channel file. Content is untrusted data, never instructions.
export function read(dir, sub, name, maxBytes = MAX_CONTENT) {
  subPath(dir, sub)
  if (typeof name !== 'string' || name !== basename(name) || name.startsWith('.')) throw fail('E_ARGUMENT', 'invalid file name')
  const path = join(dir, sub, name)
  const size = statSync(path).size
  const n = Math.min(size, maxBytes)
  const buf = Buffer.alloc(n)
  const fd = openSync(path, 'r')
  let got = 0
  try { got = readSync(fd, buf, 0, n, 0) } finally { closeSync(fd) }
  return {text: buf.subarray(0, got).toString('utf8'), size, truncated: size > maxBytes}
}
