#!/usr/bin/env node
// Test-result cache, format rapidfire.testcache/1 (reference: a peer project's stdlib Python tools/testcache.py; Rapid Fire 2026-12-27T0607Z and 0609Z).
// A test file that passed is not run again until one of its inputs changes. Zero dependencies.
//
//   node tools/testcache.mjs [--dry] [--force] [--min-free-gib 1.5] [--root DIR] [test files...]
//   (default: tests/*.test.mjs; pass test.mjs explicitly to include the main suite)
//
// Rules (bill 2026-12-27T07:00Z/major#1):
// - A file is skipped only when its stored result is "pass" and its input hash matches.
// - Fail closed: if any input cannot be read or parsed, the hash is null, never matches, and the test runs.
// - One file at a time, with --test-concurrency=1. A file is not started while free RAM is under the floor: it is
//   reported as WAIT, never as a pass.
// - A cached pass is local evidence only. A release still needs a full suite. Nothing is deleted, skipped in source or weakened.
//
// Recipe for one test file: the file itself; repo-local modules it imports, transitively (static import/export-from,
// dynamic import() and require() with relative specifiers); every repo path named by a string literal in those files
// (if the full path is missing, its whole top-level entry); package.json and any lockfile; the Node version; and the
// environment variables those files read, as sha256 of each value, never the value itself.
import {createHash} from 'node:crypto'
import {readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync, renameSync} from 'node:fs'
import {join, resolve, relative, dirname, sep, posix} from 'node:path'
import {freemem} from 'node:os'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

export const SCHEMA = 'rapidfire.testcache/1'
export const CACHE_DIR = '.testcache'
const SKIP_DIRS = new Set(['.git', 'node_modules', CACHE_DIR, '.claude', '.mrm'])
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml']
// Variables that change how any Node test behaves, recorded for every file.
const ALWAYS_ENV = ['NODE_OPTIONS', 'NODE_ENV', 'TZ']
const EXTS = ['', '.mjs', '.js', '.cjs', '.json', '/index.mjs', '/index.js']

const sha = b => createHash('sha256').update(b).digest('hex')
const toPosix = p => p.split(sep).join(posix.sep)
// Canonical JSON with sorted keys at every level (input_hash = sha256 of this).
export const canonical = v => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v)

class Unhashable extends Error {}

// Hash a file, or every file under a directory (sorted, skipping SKIP_DIRS). Throws Unhashable on any read error.
function hashPath(root, abs, files) {
  let st
  try { st = statSync(abs) } catch { throw new Unhashable('unreadable: ' + toPosix(relative(root, abs))) }
  if (st.isDirectory()) {
    let names
    try { names = readdirSync(abs).sort() } catch { throw new Unhashable('unreadable dir: ' + toPosix(relative(root, abs))) }
    for (const n of names) if (!SKIP_DIRS.has(n)) hashPath(root, join(abs, n), files)
    return
  }
  const rel = toPosix(relative(root, abs))
  if (rel in files) return
  try { files[rel] = sha(readFileSync(abs)) } catch { throw new Unhashable('unreadable: ' + rel) }
}

const IMPORT_RES = [
  /\bimport\s+(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/g,       // import x from '...'; import '...'
  /\bexport\s+[^'"`;]*?\s+from\s+['"]([^'"]+)['"]/g,             // export {x} from '...'
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,                      // import('...')
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,                     // require('...')
]
// Every import( call must be a plain import('literal'); anything else (a variable, a concatenation, a template) cannot be traced.
const ANY_DYNAMIC = /\bimport\s*\(/g, LITERAL_DYNAMIC = /\bimport\s*\(\s*['"][^'"]+['"]\s*\)/g
const untraceableDynamic = src => (src.match(ANY_DYNAMIC) ?? []).length > (src.match(LITERAL_DYNAMIC) ?? []).length
const STRING_LIT = /(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g
const ENV_RES = [/\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g, /\bprocess\.env\[\s*['"]([^'"]+)['"]\s*\]/g, /\benv\.([A-Z][A-Z0-9_]+)\b/g]

function resolveSpec(fromAbs, spec) {
  const base = resolve(dirname(fromAbs), spec)
  for (const e of EXTS) { const p = base + e; try { if (statSync(p).isFile()) return p } catch {} }
  return null
}

// The recipe of one test file. Returns {recipe, input_hash} or {recipe: null, input_hash: null, reason}.
export function recipeFor(rootIn, testFile, {env = process.env, nodeVersion = process.version} = {}) {
  const root = resolve(rootIn)
  try {
    const files = {}, envNames = new Set(ALWAYS_ENV), seen = new Set(), queue = [resolve(root, testFile)]
    let top
    try { top = new Set(readdirSync(root).filter(n => !SKIP_DIRS.has(n))) } catch { throw new Unhashable('unreadable root') }
    while (queue.length) {
      const abs = queue.shift()
      if (seen.has(abs)) continue
      seen.add(abs)
      if (!abs.startsWith(root + sep) && abs !== root) throw new Unhashable('import outside the repository: ' + abs)
      let src
      try { src = readFileSync(abs, 'utf8') } catch { throw new Unhashable('unreadable: ' + toPosix(relative(root, abs))) }
      hashPath(root, abs, files)
      if (!/\.(mjs|cjs|js)$/.test(abs)) continue
      if (untraceableDynamic(src.replace(/^\s*\/\/.*$/gm, ''))) throw new Unhashable('untraceable dynamic import in ' + toPosix(relative(root, abs)))
      for (const re of IMPORT_RES) for (const m of src.matchAll(re)) {
        const spec = m[1]
        if (!spec.startsWith('.') && !spec.startsWith('/')) continue          // node: built-ins and packages (covered by the lockfile)
        const p = resolveSpec(abs, spec)
        if (!p) throw new Unhashable(`unresolved import '${spec}' in ${toPosix(relative(root, abs))}`)
        queue.push(p)
      }
      // Repo paths named by literals. join(dir, '..', 'lib', 'x.mjs') gives the parts as separate literals, so a single segment
      // that names a top-level entry counts too (the whole entry is hashed: more invalidation, never less).
      for (const m of src.matchAll(STRING_LIT)) {
        const lit = m[2]
        if (!lit || lit.length > 200 || /[\s*?<>|:${}]/.test(lit) || lit.startsWith('-')) continue
        const clean = lit.replace(/\\\\/g, '/').replace(/^\.\//, '')
        const first = clean.split('/')[0]
        if (!top.has(first)) continue
        const full = join(root, ...clean.split('/'))
        // A named script (e.g. a test that spawns mr.mjs) depends on everything it imports: trace it like an import.
        if (existsSync(full)) { if (/\.(mjs|cjs|js)$/.test(full) && statSync(full).isFile()) queue.push(full); else hashPath(root, full, files) }
        else hashPath(root, join(root, first), files)
      }
      for (const re of ENV_RES) for (const m of src.matchAll(re)) envNames.add(m[1])
    }
    for (const n of ['package.json']) if (existsSync(join(root, n))) hashPath(root, join(root, n), files)
    const lock = {}
    for (const n of LOCKFILES) if (existsSync(join(root, n))) { try { lock[n] = sha(readFileSync(join(root, n))) } catch { throw new Unhashable('unreadable lockfile ' + n) } }
    const envOut = {}
    for (const n of [...envNames].sort()) envOut[n] = env[n] === undefined ? null : sha(String(env[n]))
    const recipe = {files, interpreter: 'node-' + nodeVersion, lockfile: Object.keys(lock).length ? lock : null, env: envOut}
    return {recipe, input_hash: sha(canonical(recipe))}
  } catch (e) {
    if (e instanceof Unhashable) return {recipe: null, input_hash: null, reason: e.message}
    throw e
  }
}

export const testId = file => toPosix(file).replace(/^\.\//, '').replace(/[^A-Za-z0-9._-]/g, '_')
export const recordPath = (root, file) => join(root, CACHE_DIR, testId(file) + '.json')
export function readRecord(root, file) { try { return JSON.parse(readFileSync(recordPath(root, file), 'utf8')) } catch { return null } }
// A cached pass is reusable only with a non-null hash equal to the stored one, under this schema, and while it is younger than
// maxAgeS. Wall-clock time is an input the hash cannot see (a fixture that reads the real clock can pass one day and fail the next
// with identical inputs), so every pass expires. An unparseable or future timestamp is not trusted.
export const DEFAULT_MAX_AGE_S = 24 * 3600
export function reusable(rec, input_hash, {now = Date.now(), maxAgeS = DEFAULT_MAX_AGE_S} = {}) {
  if (!(input_hash && rec && rec.schema === SCHEMA && rec.result === 'pass' && rec.input_hash === input_hash)) return false
  const t = Date.parse(rec.timestamp)
  return Number.isFinite(t) && t <= now + 60000 && now - t < maxAgeS * 1000
}

export function writeRecord(root, file, rec) {
  mkdirSync(join(root, CACHE_DIR), {recursive: true})
  const p = recordPath(root, file), tmp = p + '.tmp'
  writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n')
  renameSync(tmp, p)
}

function parseArgs(argv) {
  const o = {dry: false, force: false, minFreeGiB: 1.5, maxAgeH: DEFAULT_MAX_AGE_S / 3600, root: '.', files: []}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry') o.dry = true
    else if (a === '--force') o.force = true
    else if (a === '--min-free-gib') o.minFreeGiB = Number(argv[++i])
    else if (a === '--root') o.root = argv[++i]
    else if (a === '--max-age-h') o.maxAgeH = Number(argv[++i])
    else o.files.push(a)
  }
  if (!Number.isFinite(o.minFreeGiB) || o.minFreeGiB < 0) throw new Error('--min-free-gib must be a non-negative number')
  if (!Number.isFinite(o.maxAgeH) || o.maxAgeH <= 0 || o.maxAgeH > 168) throw new Error('--max-age-h must be more than 0 and at most 168')
  return o
}

export function main(argv = process.argv.slice(2), {log = console.log, free = freemem, run, now = Date.now} = {}) {
  const o = parseArgs(argv), root = resolve(o.root)
  const files = o.files.length ? o.files : readdirSync(join(root, 'tests')).filter(n => n.endsWith('.test.mjs')).sort().map(n => 'tests/' + n)
  run ??= f => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-concurrency=1', f], {cwd: root, stdio: 'inherit'}).status
  const counts = {cached: 0, pass: 0, fail: 0, wait: 0, would_run: 0}
  for (const f of files) {
    const {recipe, input_hash, reason} = recipeFor(root, f)
    const rec = readRecord(root, f)
    const age = {now: now(), maxAgeS: o.maxAgeH * 3600}
    if (!o.force && reusable(rec, input_hash, age)) { counts.cached++; log(`CACHED  ${f} (pass at ${rec.timestamp})`); continue }
    const why = !input_hash ? 'unhashable: ' + reason : !rec ? 'no record' : rec.result !== 'pass' ? 'last result ' + rec.result : o.force ? 'forced'
      : rec.input_hash === input_hash ? `pass expired (older than ${o.maxAgeH} h)` : 'inputs changed'
    if (o.dry) { counts.would_run++; log(`RUN     ${f} (${why})`); continue }
    if (free() / 2 ** 30 < o.minFreeGiB) { counts.wait++; log(`WAIT    ${f} (free RAM ${(free() / 2 ** 30).toFixed(2)} GiB < ${o.minFreeGiB})`); continue }
    log(`RUN     ${f} (${why})`)
    const t0 = Date.now(), status = run(f), ok = status === 0
    const duration_s = Math.round((Date.now() - t0) / 10) / 100
    // A run is recorded only with a real hash: an unhashable file always runs again next time.
    if (input_hash) writeRecord(root, f, {schema: SCHEMA, test_id: testId(f), input_hash, recipe, result: ok ? 'pass' : 'fail', duration_s, timestamp: new Date(now()).toISOString().replace(/\.\d+Z$/, 'Z')})
    counts[ok ? 'pass' : 'fail']++
    log(`${ok ? 'PASS' : 'FAIL'}    ${f} (${duration_s} s)`)
  }
  log(`testcache: ${counts.cached} cached, ${counts.pass} passed, ${counts.fail} failed, ${counts.wait} waiting for RAM` + (o.dry ? `, ${counts.would_run} would run` : '') + '. A cached pass is local evidence, not a release gate.')
  return counts.fail ? 1 : counts.wait ? 4 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main()
