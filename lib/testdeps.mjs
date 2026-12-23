// Testing/build dependency manifest (`mrm-testdeps/1`, `.mrm/testdeps.json`), worker capability inventory, workload eligibility and
// provisioning plans. Pure and deterministic: no network, no model calls, no process spawning. Nothing here installs or runs anything.
// Schema and semantics: docs/TESTDEPS.md. Zero dependencies.
import {readFileSync, lstatSync} from 'node:fs'
import {join, isAbsolute} from 'node:path'

export const SCHEMA = 'mrm-testdeps/1'
export const CAPS_SCHEMA = 'mrm-worker-caps/1'
export const INSTALLERS_SCHEMA = 'mrm-installers/1'
export const MANIFEST_PATH = '.mrm/testdeps.json'
export const MAX_BYTES = 65536
export const OSES = ['windows', 'linux', 'macos']
export const ARCHES = ['x64', 'arm64', 'x86']
export const KINDS = ['compiler', 'runtime', 'sdk', 'package_manager', 'system_package', 'browser', 'test_framework', 'build_tool', 'app', 'service']
export const CLASSES = ['portable', 'os_specific', 'arch_specific', 'gpu', 'hardware', 'interactive', 'production_sensitive', 'local_only']
export const COMMAND_GROUPS = ['build', 'test', 'lint', 'static_analysis', 'package']
export const NETWORKS = ['none', 'package_registry', 'internet']
// Classes that can never run on a remote worker, whatever it has installed.
export const NEVER_REMOTE = ['local_only', 'production_sensitive', 'interactive']

// ---------- minimal semver (versions x.y[.z]; prerelease/build tags are stripped and ignored) ----------
const NUM = /^(0|[1-9]\d*)$/
const partial = s => {
  const m = /^[vV]?([0-9xX*]+)(?:\.([0-9xX*]+))?(?:\.([0-9xX*]+))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(s)
  if (!m) throw new Error('bad version: ' + s)
  const parts = []
  for (const x of m.slice(1, 4)) {
    if (x === undefined || /^[xX*]$/.test(x)) break
    if (!NUM.test(x)) throw new Error('bad version: ' + s)
    parts.push(Number(x))
  }
  if (m[1] !== undefined && parts.length === 0 && !/^[xX*]$/.test(m[1])) throw new Error('bad version: ' + s)
  return parts           // 0..3 numbers; fewer than 3 means the rest are wildcards
}
const fill = p => [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0]
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
const bump = p => p.length === 0 ? null : p.length === 1 ? [p[0] + 1, 0, 0] : p.length === 2 ? [p[0], p[1] + 1, 0] : [p[0], p[1], p[2] + 1]

export function parseVersion(s) {
  if (typeof s !== 'string') return null
  try { const p = partial(s.trim()); return /[xX*]/.test(s) || p.length === 0 ? null : fill(p) } catch { return null }
}

// One whitespace-separated comparator -> list of [op, tuple] conditions that must all hold.
function comparator(tok) {
  const m = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(tok), op = m[1] ?? '', p = partial(m[2])
  if (p.length === 0) { if (['', '=', '>=', '<='].includes(op)) return []; throw new Error('bad range: ' + tok) }  // '*' matches everything
  const lo = fill(p), next = bump(p)
  if (op === '' || op === '=') return p.length === 3 ? [['=', lo]] : [['>=', lo], ['<', next]]
  if (op === '^') return [['>=', lo], ['<', p[0] > 0 || p.length === 1 ? [p[0] + 1, 0, 0] : p[1] > 0 || p.length === 2 ? [0, p[1] + 1, 0] : [0, 0, p[2] + 1]]]
  if (op === '~') return [['>=', lo], ['<', p.length === 1 ? [p[0] + 1, 0, 0] : [p[0], p[1] + 1, 0]]]
  if (op === '>=') return [['>=', lo]]
  if (op === '<') return [['<', lo]]
  if (op === '>') return p.length === 3 ? [['>', lo]] : [['>=', next]]
  return p.length === 3 ? [['<=', lo]] : [['<', next]]     // '<='
}
const OPFN = {'=': c => c === 0, '>=': c => c >= 0, '<=': c => c <= 0, '>': c => c > 0, '<': c => c < 0}

export function parseRange(range) {
  if (typeof range !== 'string' || range.length > 128) throw new Error('bad range')
  const sets = range.split('||').map(set => {
    const s = set.trim()
    const h = /^(\S+)\s+-\s+(\S+)$/.exec(s)          // hyphen range "A - B"
    if (h) return [...comparator('>=' + h[1]), ...comparator('<=' + h[2])]
    const t = s.replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1')
    return t === '' ? [] : t.split(/\s+/).flatMap(comparator)
  })
  return sets
}
export function validRange(range) { try { parseRange(range); return true } catch { return false } }
export function satisfies(version, range) {
  const v = parseVersion(version)
  if (!v) return false
  let sets
  try { sets = parseRange(range) } catch { return false }
  return sets.some(conds => conds.every(([op, t]) => OPFN[op](cmp(v, t))))
}

// ---------- strict manifest validation ----------
const isObj = v => v && typeof v === 'object' && !Array.isArray(v)
const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const ID = /^[a-z][a-z0-9_-]{0,39}$/
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,47}$/
const SHELL_BAD = /[;|&<>`\n\r\0]|\$\(|\$\{/
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'wscript', 'cscript'])
const SECRETISH = /^(?:[A-F0-9]{24,}|AKIA[A-Z0-9]{12,}|GH[PSOU]_[A-Z0-9]+|SK_[A-Z0-9]{16,}|EYJ[A-Z0-9_]{16,})$/
const SOURCE_FILE = /^[A-Za-z0-9_.@/-][A-Za-z0-9_./@-]{0,127}(#[A-Za-z0-9_.@-]{1,96})?$/

export function relPathOk(p) {
  return typeof p === 'string' && p.length > 0 && p.length <= 160 && !isAbsolute(p) && !/^[A-Za-z]:/.test(p) && !p.startsWith('/') && !p.startsWith('\\')
    && !p.split(/[\\/]/).includes('..') && !/[\0\n\r]/.test(p)
}

function strictKeys(o, allowed, path, errs) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errs.push(`${path}.${k} is not allowed`)
}
const str = (v, path, errs, {max = 256, re = null, min = 1} = {}) => {
  if (typeof v !== 'string' || v.length < min || v.length > max || (re && !re.test(v))) { errs.push(`${path} must be a string${re ? ' in the expected format' : ''} (max ${max} characters)`); return false }
  return true
}
const int = (v, path, errs, min, max) => {
  if (!Number.isSafeInteger(v) || v < min || v > max) { errs.push(`${path} must be an integer ${min}..${max}`); return false }
  return true
}
const enumList = (v, path, errs, allowed, {max = 16, min = 1} = {}) => {
  if (!Array.isArray(v) || v.length < min || v.length > max) { errs.push(`${path} must be a list of ${min}..${max} items`); return }
  for (const x of v) if (!allowed.includes(x)) errs.push(`${path} has an unsupported value ${JSON.stringify(String(x).slice(0, 40))}`)
}

function checkCommand(c, path, errs, ids) {
  if (!isObj(c)) { errs.push(path + ' must be an object'); return }
  strictKeys(c, ['id', 'argv', 'cwd', 'timeout_s', 'classes', 'os', 'arch', 'requires'], path, errs)
  if (str(c.id, path + '.id', errs, {max: 40, re: ID})) { if (ids.has(c.id)) errs.push(path + '.id is a duplicate: ' + c.id); ids.add(c.id) }
  if (!Array.isArray(c.argv) || c.argv.length < 1 || c.argv.length > 64) errs.push(path + '.argv must be a list of 1..64 strings (an argv array, never a shell string)')
  else {
    c.argv.forEach((a, i) => {
      if (typeof a !== 'string' || a.length === 0 || a.length > 256) errs.push(`${path}.argv[${i}] must be a non-empty string up to 256 characters`)
      else if (SHELL_BAD.test(a)) errs.push(`${path}.argv[${i}] contains a shell metacharacter`)
    })
    const exe = typeof c.argv[0] === 'string' ? c.argv[0].split(/[\\/]/).pop().toLowerCase() : ''
    if (SHELLS.has(exe)) errs.push(path + '.argv[0] must not be a shell interpreter')
  }
  if (!relPathOk(c.cwd)) errs.push(path + '.cwd must be a relative path inside the repository ("." for the root)')
  int(c.timeout_s, path + '.timeout_s', errs, 1, 86400)
  if (c.classes !== undefined) enumList(c.classes, path + '.classes', errs, CLASSES, {max: CLASSES.length})
  if (c.os !== undefined) enumList(c.os, path + '.os', errs, OSES, {max: OSES.length})
  if (c.arch !== undefined) enumList(c.arch, path + '.arch', errs, ARCHES, {max: ARCHES.length})
  if (c.requires !== undefined) {
    if (!Array.isArray(c.requires) || c.requires.length > 64 || c.requires.some(x => typeof x !== 'string' || !NAME.test(x))) errs.push(path + '.requires must be a list of toolchain names')
  }
}

// Returns {ok, errors, warnings, manifest}. `root` (optional) lets the validator read `source` pointers and cross-check declared versions.
export function validateManifest(m, {root = null, readText = null} = {}) {
  const errs = [], warns = []
  if (!isObj(m)) return {ok: false, errors: ['manifest must be a JSON object'], warnings: [], manifest: null}
  strictKeys(m, ['schema', 'platforms', 'toolchain', 'hardware', 'env', 'commands', 'resources', 'network', 'remote_execution', 'local_only_reason'], 'manifest', errs)
  if (m.schema !== SCHEMA) errs.push(`schema must be "${SCHEMA}"`)

  if (!isObj(m.platforms)) errs.push('platforms must be an object {os[], arch[]}')
  else { strictKeys(m.platforms, ['os', 'arch'], 'platforms', errs); enumList(m.platforms.os, 'platforms.os', errs, OSES); enumList(m.platforms.arch, 'platforms.arch', errs, ARCHES) }

  const names = new Set()
  if (!Array.isArray(m.toolchain) || m.toolchain.length > 64) errs.push('toolchain must be a list of up to 64 entries')
  else m.toolchain.forEach((t, i) => {
    const p = `toolchain[${i}]`
    if (!isObj(t)) { errs.push(p + ' must be an object'); return }
    strictKeys(t, ['name', 'kind', 'version', 'mandatory', 'source'], p, errs)
    if (str(t.name, p + '.name', errs, {max: 64, re: NAME})) { if (names.has(t.name.toLowerCase())) errs.push(p + '.name is a duplicate'); names.add(t.name.toLowerCase()) }
    if (!KINDS.includes(t.kind)) errs.push(`${p}.kind must be one of ${KINDS.join(', ')}`)
    if (typeof t.mandatory !== 'boolean') errs.push(p + '.mandatory must be a boolean')
    if (t.version !== undefined && !(typeof t.version === 'string' && validRange(t.version))) errs.push(p + '.version must be a semver range')
    if (t.source !== undefined && !(typeof t.source === 'string' && SOURCE_FILE.test(t.source) && relPathOk(t.source.split('#')[0]))) errs.push(p + '.source must be a relative file path, optionally with #pointer')
    if (t.version === undefined && t.source === undefined) errs.push(p + ' needs a version range or a source pointer (prefer source)')
    if (root && typeof t.source === 'string' && errs.length === 0) {
      const r = resolveSource(root, t.source, readText)
      if (r.range === null) warns.push(`${p}.source ${t.source} did not resolve: ${r.reason}`)
      else if (t.version !== undefined && !rangesOverlap(t.version, r.range)) warns.push(`${p}.version ${t.version} disagrees with source ${t.source} (${r.range}); the source is authoritative`)
    }
  })

  if (m.hardware !== undefined) {
    if (!isObj(m.hardware)) errs.push('hardware must be an object')
    else {
      strictKeys(m.hardware, ['gpu', 'gpu_vram_mb', 'min_ram_mb', 'devices'], 'hardware', errs)
      if (m.hardware.gpu !== undefined && typeof m.hardware.gpu !== 'boolean') errs.push('hardware.gpu must be a boolean')
      if (m.hardware.gpu_vram_mb !== undefined) int(m.hardware.gpu_vram_mb, 'hardware.gpu_vram_mb', errs, 0, 1048576)
      if (m.hardware.min_ram_mb !== undefined) int(m.hardware.min_ram_mb, 'hardware.min_ram_mb', errs, 0, 4194304)
      if (m.hardware.devices !== undefined && (!Array.isArray(m.hardware.devices) || m.hardware.devices.length > 16 || m.hardware.devices.some(d => typeof d !== 'string' || !NAME.test(d)))) errs.push('hardware.devices must be a list of up to 16 device labels')
    }
  }

  if (m.env !== undefined) {
    if (!Array.isArray(m.env) || m.env.length > 64) errs.push('env must be a list of up to 64 environment variable NAMES')
    else m.env.forEach((n, i) => {
      if (typeof n !== 'string' || !ENV_NAME.test(n)) errs.push(`env[${i}] must be an upper-case variable NAME only (no "=", no value)`)
      else if (SECRETISH.test(n)) errs.push(`env[${i}] looks like a secret or token, not a variable name`)
    })
  }

  if (!isObj(m.commands)) errs.push('commands must be an object keyed by ' + COMMAND_GROUPS.join('/'))
  else {
    strictKeys(m.commands, COMMAND_GROUPS, 'commands', errs)
    const ids = new Set()
    let total = 0
    for (const g of COMMAND_GROUPS) {
      const list = m.commands[g]
      if (list === undefined) continue
      if (!Array.isArray(list) || list.length > 16) { errs.push(`commands.${g} must be a list of up to 16 commands`); continue }
      total += list.length
      list.forEach((c, i) => checkCommand(c, `commands.${g}[${i}]`, errs, ids))
    }
    if (total === 0) errs.push('commands must declare at least one command')
  }

  if (!isObj(m.resources)) errs.push('resources must be an object {peak_memory_mb, cpus, disk_mb, duration_s}')
  else {
    strictKeys(m.resources, ['peak_memory_mb', 'cpus', 'disk_mb', 'duration_s'], 'resources', errs)
    int(m.resources.peak_memory_mb, 'resources.peak_memory_mb', errs, 1, 4194304); int(m.resources.cpus, 'resources.cpus', errs, 1, 1024)
    int(m.resources.disk_mb, 'resources.disk_mb', errs, 0, 16777216); int(m.resources.duration_s, 'resources.duration_s', errs, 1, 604800)
  }
  if (!NETWORKS.includes(m.network)) errs.push('network must be one of ' + NETWORKS.join(', '))

  if (!isObj(m.remote_execution)) errs.push('remote_execution must be an object {supported, classes}')
  else {
    strictKeys(m.remote_execution, ['supported', 'classes'], 'remote_execution', errs)
    if (typeof m.remote_execution.supported !== 'boolean') errs.push('remote_execution.supported must be a boolean')
    enumList(m.remote_execution.classes, 'remote_execution.classes', errs, CLASSES, {max: CLASSES.length})
    const cl = Array.isArray(m.remote_execution.classes) ? m.remote_execution.classes : []
    const never = cl.some(c => NEVER_REMOTE.includes(c))
    if ((m.remote_execution.supported === false || cl.includes('local_only')) && !(typeof m.local_only_reason === 'string' && m.local_only_reason.trim())) errs.push('local_only_reason is required when remote execution is unsupported or local_only')
    if (m.remote_execution.supported === true && cl.includes('portable') && never) errs.push('remote_execution.classes cannot mix portable with ' + NEVER_REMOTE.join('/'))
    if (cl.includes('os_specific') && !(Array.isArray(m.platforms?.os))) errs.push('os_specific needs platforms.os')
  }
  if (m.local_only_reason !== undefined) str(m.local_only_reason, 'local_only_reason', errs, {max: 400})
  // A command's own classes/os/arch must be coherent.
  if (isObj(m.commands)) for (const g of COMMAND_GROUPS) for (const [i, c] of (Array.isArray(m.commands[g]) ? m.commands[g] : []).entries()) {
    if (!isObj(c)) continue
    const cl = c.classes ?? (isObj(m.remote_execution) && Array.isArray(m.remote_execution.classes) ? m.remote_execution.classes : [])
    if (Array.isArray(cl) && cl.includes('os_specific') && !(Array.isArray(c.os) && c.os.length)) errs.push(`commands.${g}[${i}] is os_specific and must name its os list`)
    if (Array.isArray(cl) && cl.includes('arch_specific') && !(Array.isArray(c.arch) && c.arch.length)) errs.push(`commands.${g}[${i}] is arch_specific and must name its arch list`)
    if (Array.isArray(c.requires)) for (const n of c.requires) if (!names.has(String(n).toLowerCase())) errs.push(`commands.${g}[${i}].requires names unknown toolchain entry ${JSON.stringify(String(n).slice(0, 40))}`)
  }
  return {ok: errs.length === 0, errors: errs, warnings: warns, manifest: errs.length === 0 ? m : null}
}

// Parse manifest text with a size limit (before JSON.parse).
export function parseManifestText(text) {
  if (typeof text !== 'string') return {ok: false, errors: ['manifest text missing'], warnings: [], manifest: null}
  if (Buffer.byteLength(text) > MAX_BYTES) return {ok: false, errors: [`manifest exceeds ${MAX_BYTES} bytes`], warnings: [], manifest: null}
  try { return {ok: true, parsed: JSON.parse(text)} } catch { return {ok: false, errors: ['manifest is not valid JSON'], warnings: [], manifest: null} }
}

// Only a regular, non-symlink file within the size cap is ever opened: a FIFO/device could block the daemon and a symlink could point at an arbitrary file.
const defaultRead = p => { const st = lstatSync(p); if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BYTES) throw new Error('unreadable'); return readFileSync(p, 'utf8') }

// Load and validate <root>/.mrm/testdeps.json. state: missing | invalid | valid. Never throws.
export function loadManifest(root, {readText = defaultRead} = {}) {
  let text
  try { text = readText(join(root, ...MANIFEST_PATH.split('/'))) } catch (e) {
    return {state: 'missing', ok: false, errors: [MANIFEST_PATH + ' is missing or unreadable'], warnings: [], manifest: null}
  }
  const p = parseManifestText(text)
  if (!p.ok) return {state: 'invalid', ...p}
  const v = validateManifest(p.parsed, {root, readText})
  return {state: v.ok ? 'valid' : 'invalid', ...v}
}

// ---------- authoritative source pointers ----------
// Returns {range, reason}. Supported: JSON files with #dot.path (package.json#engines.node), .nvmrc/.node-version, CMakeLists.txt, pyproject.toml.
export function resolveSource(root, source, readText = defaultRead) {
  const [file, pointer] = String(source).split('#')
  if (!relPathOk(file)) return {range: null, reason: 'unsafe path'}
  let text
  try { text = readText(join(root, ...file.split('/'))) } catch { return {range: null, reason: 'file not found'} }
  const base = file.split('/').pop()
  try {
    if (/\.json$/i.test(base)) {
      let v = JSON.parse(text)
      for (const k of (pointer ?? '').split('.').filter(Boolean)) { if (!isObj(v) || !Object.hasOwn(v, k)) return {range: null, reason: 'pointer not found'}; v = v[k] }
      return typeof v === 'string' && validRange(v) ? {range: v, reason: null} : {range: null, reason: 'pointer is not a version range'}
    }
    if (base === '.nvmrc' || base === '.node-version') {
      const v = text.trim().replace(/^v/i, '')
      return parseVersion(v) || /^\d+(\.\d+)?$/.test(v) ? {range: v, reason: null} : {range: null, reason: 'not a version'}
    }
    if (base === 'CMakeLists.txt') { const m = /cmake_minimum_required\s*\(\s*VERSION\s+([0-9][0-9.]*)/i.exec(text); return m ? {range: '>=' + m[1], reason: null} : {range: null, reason: 'no cmake_minimum_required'} }
    if (base === 'pyproject.toml') { const m = /^\s*requires-python\s*=\s*["']([^"']{1,64})["']/m.exec(text); return m && validRange(m[1].replace(/,\s*/g, ' ')) ? {range: m[1].replace(/,\s*/g, ' '), reason: null} : {range: null, reason: 'no requires-python'} }
  } catch { return {range: null, reason: 'unparseable'} }
  return {range: null, reason: 'unsupported source type'}
}
// Two ranges "agree" if some sample version satisfies both (cheap deterministic probe over plausible versions).
function rangesOverlap(a, b) {
  for (let M = 0; M <= 40; M++) for (const m of [0, 1, 2, 5, 10, 20]) for (const p of [0, 1, 5]) { const v = `${M}.${m}.${p}`; if (satisfies(v, a) && satisfies(v, b)) return true }
  return false
}

// ---------- worker capability inventory ----------
// Report printed by a worker probe (JSON):
// {schema:"mrm-worker-caps/1", os:"windows|linux|macos", arch:"x64|arm64|x86", cpus:int, ram_mb:int, disk_free_mb:int,
//  gpu:{present:bool, vendor?:str, vram_mb?:int}, devices?:[label], tools:[{name, version}], verified_at:<unix seconds or ISO string>}
export const DEFAULT_MAX_AGE_S = 7 * 86400
export function parseCapabilities(input, {now = Date.now() / 1000, max_age_s = DEFAULT_MAX_AGE_S} = {}) {
  const errors = []
  let r = input
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > MAX_BYTES) return {ok: false, inventory: null, errors: ['report too large']}
    try { r = JSON.parse(input) } catch { return {ok: false, inventory: null, errors: ['report is not valid JSON']} }
  }
  if (!isObj(r)) return {ok: false, inventory: null, errors: ['report must be a JSON object']}
  strictKeys(r, ['schema', 'os', 'arch', 'cpus', 'ram_mb', 'disk_free_mb', 'gpu', 'devices', 'tools', 'verified_at'], 'report', errors)
  if (r.schema !== CAPS_SCHEMA) errors.push(`schema must be "${CAPS_SCHEMA}"`)
  if (!OSES.includes(r.os)) errors.push('os must be one of ' + OSES.join(', '))
  if (!ARCHES.includes(r.arch)) errors.push('arch must be one of ' + ARCHES.join(', '))
  int(r.cpus, 'cpus', errors, 1, 4096); int(r.ram_mb, 'ram_mb', errors, 1, 16777216); int(r.disk_free_mb, 'disk_free_mb', errors, 0, 1073741824)
  let gpu = {present: false}
  if (r.gpu !== undefined) {
    if (!isObj(r.gpu) || typeof r.gpu.present !== 'boolean') errors.push('gpu must be {present:boolean, vendor?, vram_mb?}')
    else { strictKeys(r.gpu, ['present', 'vendor', 'vram_mb'], 'gpu', errors); gpu = {present: r.gpu.present, vendor: typeof r.gpu.vendor === 'string' ? r.gpu.vendor.slice(0, 40) : null, vram_mb: Number.isSafeInteger(r.gpu.vram_mb) ? r.gpu.vram_mb : null} }
  }
  const devices = Array.isArray(r.devices) ? r.devices.filter(d => typeof d === 'string' && NAME.test(d)).slice(0, 16) : []
  const tools = {}
  if (!Array.isArray(r.tools) || r.tools.length > 256) errors.push('tools must be a list of up to 256 {name, version}')
  else r.tools.forEach((t, i) => {
    if (!isObj(t) || typeof t.name !== 'string' || !NAME.test(t.name) || typeof t.version !== 'string' || !parseVersion(t.version)) errors.push(`tools[${i}] must be {name, version} with a concrete version`)
    else tools[t.name.toLowerCase()] = t.version.trim().replace(/^v/i, '')
  })
  let verified_at = null
  if (typeof r.verified_at === 'number') verified_at = r.verified_at
  else if (typeof r.verified_at === 'string' && !Number.isNaN(Date.parse(r.verified_at))) verified_at = Date.parse(r.verified_at) / 1000
  if (verified_at !== null && verified_at > 1e11) verified_at /= 1000
  if (errors.length) return {ok: false, inventory: null, errors}
  // Unverified is never available: no/invalid/future/stale timestamp -> verified:false, and eligibility() treats every tool as absent.
  const verified = verified_at !== null && Number.isFinite(verified_at) && verified_at <= now + 300 && now - verified_at <= max_age_s
  return {ok: true, errors: [], inventory: {schema: CAPS_SCHEMA, os: r.os, arch: r.arch, cpus: r.cpus, ram_mb: r.ram_mb, disk_free_mb: r.disk_free_mb, gpu, devices, tools, verified_at, verified,
    unverified_reason: verified ? null : verified_at === null ? 'no verified_at timestamp' : verified_at > now + 300 ? 'verified_at is in the future' : 'capability check is stale'}}
}

// ---------- eligibility ----------
const allCommands = m => COMMAND_GROUPS.flatMap(g => (m.commands?.[g] ?? []).map(c => ({...c, group: g})))
export function effectiveClasses(manifest, cmd) { return cmd.classes ?? manifest.remote_execution?.classes ?? [] }

// eligibility(manifest, workload_id, worker_inventory[, {root}]) -> {eligible, missing:[{name,need,have}], reasons[], evidence_scope}
export function eligibility(manifest, workload_id, inv, {root = null, readText} = {}) {
  const reasons = [], missing = []
  const out = eligible => ({eligible, missing, reasons, evidence_scope: inv ? {os: inv.os, arch: inv.arch, gpu: !!inv.gpu?.present, applies_to_other_platforms: false} : null})
  const v = validateManifest(manifest)
  if (!v.ok) { reasons.push('manifest is invalid: ' + v.errors[0]); return out(false) }
  const cmd = allCommands(manifest).find(c => c.id === workload_id)
  if (!cmd) { reasons.push('unknown workload ' + JSON.stringify(String(workload_id).slice(0, 40))); return out(false) }
  if (!inv || !inv.verified) { reasons.push('worker capabilities are unverified' + (inv?.unverified_reason ? ' (' + inv.unverified_reason + ')' : '') + '; unverified capability is never treated as available'); inv = inv ? {...inv, tools: {}} : null; if (!inv) return out(false) }
  const classes = effectiveClasses(manifest, cmd)
  if (manifest.remote_execution.supported === false) reasons.push('remote execution is not supported by this repository' + (manifest.local_only_reason ? ': ' + manifest.local_only_reason : ''))
  for (const c of classes) if (NEVER_REMOTE.includes(c)) reasons.push(`workload class ${c} never runs remotely`)
  if (!classes.length) reasons.push('workload declares no remote execution class')
  const osList = cmd.os ?? (classes.includes('os_specific') ? null : manifest.platforms.os)
  if (osList && !osList.includes(inv.os)) reasons.push(`worker OS ${inv.os} is not supported for this workload (needs ${osList.join('/')}); a result on another OS is not evidence for it`)
  const archList = cmd.arch ?? (classes.includes('arch_specific') ? null : manifest.platforms.arch)
  if (archList && !archList.includes(inv.arch)) reasons.push(`worker architecture ${inv.arch} is not supported for this workload (needs ${archList.join('/')})`)
  const hw = manifest.hardware ?? {}
  if (hw.gpu === true || classes.includes('gpu')) {
    if (!inv.gpu?.present) { reasons.push('workload needs a GPU and the worker has none'); missing.push({name: 'gpu', need: 'present', have: null, kind: 'hardware'}) }
    else if (hw.gpu_vram_mb && !(inv.gpu.vram_mb >= hw.gpu_vram_mb)) { reasons.push('worker GPU memory is insufficient or unknown'); missing.push({name: 'gpu_vram_mb', need: '>=' + hw.gpu_vram_mb, have: inv.gpu.vram_mb ?? null, kind: 'hardware'}) }
  }
  if (classes.includes('hardware')) for (const d of hw.devices ?? []) if (!inv.devices.includes(d)) { reasons.push('worker lacks required device ' + d); missing.push({name: d, need: 'present', have: null, kind: 'hardware'}) }
  const res = manifest.resources
  const need = (name, want, have) => { if (!(have >= want)) missing.push({name, need: '>=' + want, have: have ?? null, kind: 'resource'}) }
  need('ram_mb', Math.max(res.peak_memory_mb, hw.min_ram_mb ?? 0), inv.ram_mb); need('cpus', res.cpus, inv.cpus); need('disk_free_mb', res.disk_mb, inv.disk_free_mb)
  const required = cmd.requires ? manifest.toolchain.filter(t => cmd.requires.map(x => x.toLowerCase()).includes(t.name.toLowerCase())) : manifest.toolchain.filter(t => t.mandatory)
  for (const t of required) {
    const ranges = [t.version]
    if (t.source && root) { const r = resolveSource(root, t.source, readText); if (r.range) ranges.push(r.range) }   // declared and authoritative-source ranges must both hold
    const rs = ranges.filter(Boolean), range = rs.length ? [...new Set(rs)].join(' & ') : '*'
    const have = inv.tools[t.name.toLowerCase()] ?? null
    if (have === null || !(rs.every(x => satisfies(have, x)))) missing.push({name: t.name, need: range, have, kind: t.kind})
  }
  if (missing.length) reasons.push(`${missing.length} requirement(s) not met by the worker`)
  return out(reasons.length === 0)
}

// ---------- owner-local installer allowlist and provisioning plan ----------
// Schema mrm-installers/1 (owner-local file, never committed):
// {schema, installers:[{name, version (exact), os, arch, method, url (https), sha256 (64 hex), argv[] (fixed arguments), approved_at}]}
const METHODS = ['msi', 'exe', 'zip', 'tar', 'pkg', 'deb', 'rpm', 'winget_pinned', 'brew_pinned', 'apt_pinned']
export function validateInstallers(a) {
  const errs = []
  if (!isObj(a)) return {ok: false, errors: ['allowlist must be an object'], installers: []}
  strictKeys(a, ['schema', 'installers'], 'allowlist', errs)
  if (a.schema !== INSTALLERS_SCHEMA) errs.push(`schema must be "${INSTALLERS_SCHEMA}"`)
  if (!Array.isArray(a.installers) || a.installers.length > 256) errs.push('installers must be a list of up to 256 entries')
  else a.installers.forEach((x, i) => {
    const p = `installers[${i}]`
    if (!isObj(x)) { errs.push(p + ' must be an object'); return }
    strictKeys(x, ['name', 'version', 'os', 'arch', 'method', 'url', 'sha256', 'argv', 'approved_at', 'verify'], p, errs)
    str(x.name, p + '.name', errs, {max: 64, re: NAME})
    if (!parseVersion(x.version)) errs.push(p + '.version must be one exact version (pinned)')
    if (!OSES.includes(x.os)) errs.push(p + '.os must be one of ' + OSES.join(', '))
    if (!ARCHES.includes(x.arch)) errs.push(p + '.arch must be one of ' + ARCHES.join(', '))
    if (!METHODS.includes(x.method)) errs.push(p + '.method must be one of ' + METHODS.join(', '))
    if (!(typeof x.url === 'string' && /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~%\/+-]*)?$/.test(x.url) && x.url.length <= 300)) errs.push(p + '.url must be a plain https URL')
    if (!(typeof x.sha256 === 'string' && /^[a-f0-9]{64}$/.test(x.sha256))) errs.push(p + '.sha256 must be 64 lower-case hex characters (checksum-verified)')
    if (!Array.isArray(x.argv) || x.argv.length > 16 || x.argv.some(s => typeof s !== 'string' || s.length > 128 || SHELL_BAD.test(s))) errs.push(p + '.argv must be a list of up to 16 plain argument strings')
    if (x.verify !== undefined) {   // optional post-install version check (lib/provision.mjs refuses entries without it)
      if (!isObj(x.verify)) errs.push(p + '.verify must be an object')
      else {
        strictKeys(x.verify, ['exe', 'args'], p + '.verify', errs)
        if (!relPathOk(x.verify.exe)) errs.push(p + '.verify.exe must be a relative path')
        if (x.verify.args !== undefined && (!Array.isArray(x.verify.args) || x.verify.args.length > 8 || x.verify.args.some(s => typeof s !== 'string' || s.length > 64 || SHELL_BAD.test(s)))) errs.push(p + '.verify.args must be up to 8 plain argument strings')
      }
    }
    if (!(typeof x.approved_at === 'string' && !Number.isNaN(Date.parse(x.approved_at)))) errs.push(p + '.approved_at must be an ISO timestamp')
  })
  return {ok: errs.length === 0, errors: errs, installers: errs.length === 0 ? a.installers : []}
}

// provisioning_plan(missing, approved_installers[, {os, arch}]): steps only for tools with an approved, pinned, checksum-verified entry that
// satisfies the need on the worker's OS/arch. Everything else is needs_owner_approval. Resource and hardware shortfalls cannot be provisioned.
// Pure: never installs, downloads or runs anything. `approved_installers` is the validated allowlist (object or installers array).
export function provisioning_plan(missing, approved_installers, {os = null, arch = null} = {}) {
  const v = Array.isArray(approved_installers) ? validateInstallers({schema: INSTALLERS_SCHEMA, installers: approved_installers}) : validateInstallers(approved_installers)
  const list = v.installers
  const steps = [], needs_owner_approval = [], cannot_provision = []
  for (const m of Array.isArray(missing) ? missing : []) {
    if (m.kind === 'resource' || m.kind === 'hardware') { cannot_provision.push({name: m.name, need: m.need, have: m.have ?? null}); continue }
    const hit = list.filter(x => x.name.toLowerCase() === String(m.name).toLowerCase() && (!os || x.os === os) && (!arch || x.arch === arch) && String(m.need ?? '*').split(' & ').every(r => satisfies(x.version, r)))
      .sort((a, b) => cmp(parseVersion(b.version), parseVersion(a.version)))[0]
    if (hit) steps.push({name: hit.name, version: hit.version, method: hit.method, url: hit.url, sha256: hit.sha256, argv: hit.argv, ...(hit.verify ? {verify: hit.verify} : {}), os: hit.os, arch: hit.arch, verify_checksum_before_run: true})
    else needs_owner_approval.push({name: m.name, need: m.need ?? '*', reason: v.ok || list.length ? 'no approved pinned installer satisfies the need on this worker' : 'no valid owner allowlist'})
  }
  return {executes: false, allowlist_valid: v.ok, steps, needs_owner_approval, cannot_provision}
}

// ---------- compliance ----------
export function compliance(root, opts) {
  const r = loadManifest(root, opts)
  return {state: r.state, compliant: r.state === 'valid', errors: r.errors.slice(0, 20), warnings: r.warnings.slice(0, 20)}
}

// ---------- ops ----------
const obj = (properties = {}, required = []) => ({type: 'object', properties, required, additionalProperties: false})
const I = (min, max) => ({type: 'integer', minimum: min, maximum: max})
// Wire form of mrm-worker-caps/1 (verified_at as unix seconds; parseCapabilities also accepts ISO strings when called directly).
const CAPS_INPUT = obj({schema: {type: 'string', maxLength: 24, enum: [CAPS_SCHEMA]}, os: {type: 'string', maxLength: 8, enum: OSES}, arch: {type: 'string', maxLength: 8, enum: ARCHES},
  cpus: I(1, 4096), ram_mb: I(1, 16777216), disk_free_mb: I(0, 1073741824), verified_at: I(0, 1e11),
  gpu: obj({present: {type: 'boolean'}, vendor: {type: 'string', maxLength: 40}, vram_mb: I(0, 1048576)}, ['present']),
  devices: {type: 'array', maxItems: 16, items: {type: 'string', maxLength: 64}},
  tools: {type: 'array', maxItems: 256, items: obj({name: {type: 'string', maxLength: 64}, version: {type: 'string', maxLength: 64}}, ['name', 'version'])}}, ['schema', 'os', 'arch', 'cpus', 'ram_mb', 'disk_free_mb', 'tools', 'verified_at'])
export const OPS_FRAGMENT = {
  testdeps_validate: {auth: 'project', desc: 'Validate this repository\'s own .mrm/testdeps.json (mrm-testdeps/1) and report errors and warnings. Read-only; refuses nothing.', input: obj()},
  testdeps_status: {auth: 'any', desc: 'Testing-dependency manifest compliance. A project sees its own details plus per-project state for the organization (other projects appear through compartment redaction; their error text is withheld); the owner sees every project with errors. Missing manifests are non-compliance, never a refusal.', input: obj()},
  worker_eligibility: {auth: 'owner', desc: 'Owner only: can a worker (a parsed mrm-worker-caps/1 report) run one manifest workload of a project? Returns eligible, missing {name,need,have}, reasons and an owner-allowlist provisioning plan (never executed).',
    input: obj({project: {type: 'string', maxLength: 40, pattern: '^[a-z][a-z0-9-]{0,39}$'}, workload: {type: 'string', maxLength: 40, pattern: '^[a-z][a-z0-9_-]{0,39}$'}, report: CAPS_INPUT}, ['project', 'workload', 'report'])},
}

const summary = m => m ? {toolchain: m.toolchain.length, workloads: allCommands(m).map(c => ({id: c.id, group: c.group, classes: effectiveClasses(m, c)})), remote_execution: m.remote_execution} : null

// db: node:sqlite handle. readInstallers: () => owner-local allowlist object or null.
export function createHandlers({db, now, readInstallers = () => null, readText = undefined} = {}) {
  const rootOf = id => db.prepare('SELECT root FROM projects WHERE id=?').get(id)?.root ?? null
  const own = id => { const root = rootOf(id); return root ? {id, ...compliance(root, {readText})} : {id, state: 'missing', compliant: false, errors: ['project root unknown'], warnings: []} }
  const approved = () => db.prepare("SELECT id FROM projects WHERE status='APPROVED' ORDER BY id").all().map(r => r.id)
  const fail = (code, message) => Object.assign(new Error(message), {code})
  return {
    testdeps_validate: ctx => {
      const root = rootOf(ctx.project)
      if (!root) throw fail('E_NOT_FOUND', 'unknown project')
      const r = loadManifest(root, {readText})
      return {project: ctx.project, path: MANIFEST_PATH, state: r.state, ok: r.ok, errors: r.errors.slice(0, 50), warnings: r.warnings.slice(0, 50), summary: summary(r.manifest)}
    },
    testdeps_status: ctx => {
      const rows = approved().map(own), owner = ctx.kind === 'owner'
      const projects = rows.map(r => ({id: r.id, state: r.state, compliant: r.compliant, ...(owner ? {errors: r.errors, warnings: r.warnings} : {})}))
      const out = {schema: SCHEMA, advisory: true, note: 'A missing manifest is recorded as non-compliance; registration is never refused.', total: rows.length, compliant: rows.filter(r => r.compliant).length, projects}
      if (ctx.kind === 'project') out.self = rows.find(r => r.id === ctx.project) ?? own(ctx.project)
      return out
    },
    worker_eligibility: (ctx, a) => {
      const root = rootOf(a.project)
      if (!root) throw fail('E_NOT_FOUND', 'unknown project')
      const m = loadManifest(root, {readText})
      if (!m.ok) return {project: a.project, eligible: false, missing: [], reasons: ['manifest ' + m.state + ': ' + m.errors[0]], provisioning: null}
      const caps = parseCapabilities(a.report, {now: now()})
      if (!caps.ok) throw fail('E_INVALID', 'report: ' + caps.errors.slice(0, 3).join('; '))
      const e = eligibility(m.manifest, a.workload, caps.inventory, {root, readText})
      const list = readInstallers()
      return {project: a.project, workload: a.workload, ...e, provisioning: provisioning_plan(e.missing, list ?? {schema: INSTALLERS_SCHEMA, installers: []}, {os: caps.inventory.os, arch: caps.inventory.arch})}
    },
  }
}
