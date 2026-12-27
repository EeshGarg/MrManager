// Worker protocol v1 building blocks (pure; no I/O). Not wired into dispatch: automatic dispatch stays off, and nothing here
// marks a worker usable. Existing MrLAN code (mrlan.mjs) already owns leases, classification ceilings, availability windows and
// memory admission; this module adds what the v1 draft needs on top:
//   - capability claims (normalizeCaps) and job requirement matching (matchRequires);
//   - the provider adapter contract (checkAdapter) and a deterministic mock adapter (createMockAdapter) for tests;
//   - archive entry safety for snapshots and returned results (checkArchiveEntries);
//   - infrastructure vs job failure classification with a quarantine counter (classifyFailure, nextHealth);
//   - clock skew policy (skewAction).
// Everything a worker reports is a claim: unknown or malformed values make a job ineligible, never eligible.

export const CAPS_SCHEMA = 1
export const OS_FAMILIES = ['windows', 'linux']
export const ARCHES = ['x86_64', 'arm64']
export const ADAPTER_METHODS = ['reach', 'exec', 'put', 'get', 'caps', 'lifecycle']
export const PROVIDER_KINDS = ['local', 'lan', 'cloud', 'mock']
export const SKEW_WARN_MS = 120000, SKEW_DRAIN_MS = 300000
export const QUARANTINE_AFTER = 3

const nat = v => Number.isSafeInteger(v) && v >= 0 ? v : null
const VERSION_RE = /^\d+(?:\.\d+){0,3}$/
const TOOL_RE = /^[a-z][a-z0-9_]{0,31}$/
export const MODEL_CLASSES = ['x86-64-v1', 'x86-64-v2', 'x86-64-v3', 'x86-64-v4', 'armv8']
export const APP_CONTROL_REASONS = ['noexec', 'selinux', 'applocker', 'wdac', 'other']
// Why an agent counts as admin. Linux: euid 0, passwordless sudo, or root-equivalent groups (docker, libvirt, wheel).
export const ADMIN_PATHS = ['euid0', 'sudo_nopasswd', 'group_wheel', 'group_docker', 'group_libvirt', 'windows_elevated', 'windows_admin_group']
export const SANDBOX_KINDS = ['podman-rootless', 'vm']

// Normalize an agent's capabilities.json. Unknown fields are dropped; invalid values become null (= unknown).
export function normalizeCaps(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const os = r.os && typeof r.os === 'object' ? r.os : {}
  const toolchains = {}
  if (r.toolchains && typeof r.toolchains === 'object') for (const [k, v] of Object.entries(r.toolchains)) {
    if (TOOL_RE.test(k) && typeof v === 'string' && VERSION_RE.test(v)) toolchains[k] = v
  }
  // vram_mb is often not knowable (Intel iGPUs, NVIDIA without nvidia-smi): null = unknown, which never meets a VRAM requirement
  const gpu = Array.isArray(r.gpu) ? r.gpu.filter(g => g && typeof g === 'object').map(g => ({vram_mb: nat(g.vram_mb)})) : null
  const adminPaths = Array.isArray(r.admin_paths) ? [...new Set(r.admin_paths.filter(x => ADMIN_PATHS.includes(x)))] : []
  const sb = r.sandbox && typeof r.sandbox === 'object' ? r.sandbox : null
  const ac = r.app_control && typeof r.app_control === 'object' ? r.app_control : {}
  return {
    schema: r.schema === CAPS_SCHEMA ? CAPS_SCHEMA : null,
    os_family: OS_FAMILIES.includes(os.family) ? os.family : null,
    arch: ARCHES.includes(r.arch) ? r.arch : null,
    threads: nat(r.cpu?.logical_threads),
    model_class: MODEL_CLASSES.includes(r.cpu?.model_class) ? r.cpu.model_class : null,
    ram_total_mb: nat(r.ram_mb?.total), ram_available_mb: nat(r.ram_mb?.available),
    work_free_mb: nat(r.disk_mb?.work_free),
    gpu, toolchains,
    executable_run_ok: ac.executable_run_ok === true,
    app_control_reason: ac.executable_run_ok === true ? null : (APP_CONTROL_REASONS.includes(ac.reason) ? ac.reason : null),
    // fail closed: admin is false only when the agent says so explicitly AND reports no admin path
    admin: !(r.admin === false && adminPaths.length === 0), admin_paths: adminPaths,
    // a disposable sandbox the agent creates and destroys per job; root may exist inside it, never on the host
    sandbox: sb && SANDBOX_KINDS.includes(sb.kind) && sb.per_job === true ? {kind: sb.kind, root_inside: sb.root_inside === true} : null,
  }
}

// Numeric dotted-version compare; null when either is not a version.
export function compareVersions(a, b) {
  if (!VERSION_RE.test(String(a)) || !VERSION_RE.test(String(b))) return null
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return Math.sign(d) }
  return 0
}

// requires: {os?, arch?, min_ram_mb?, min_work_free_mb?, min_threads?, gpu_vram_mb?, toolchains?: {name: minVersion},
//   min_model_class?, privileged_in_sandbox?: true}. privileged_in_sandbox jobs (e.g. image builds that need root) run only inside a
//   per-job disposable VM with root inside it; host admin still makes the worker ineligible.
// Returns {eligible, unmet: [codes]}. Unknown capability = unmet (never assumed). Unmet means not eligible, not failed.
export function matchRequires(caps, requires = {}) {
  const c = caps ?? {}, q = requires ?? {}, unmet = []
  if (c.schema !== CAPS_SCHEMA) unmet.push('caps_schema')
  if (!c.executable_run_ok) unmet.push('app_control')
  if (c.admin) unmet.push('admin_agent')   // the agent is expected to run without elevation
  if (q.os && c.os_family !== q.os) unmet.push('os')
  if (q.arch && c.arch !== q.arch) unmet.push('arch')
  if (q.min_model_class) {
    const need = MODEL_CLASSES.indexOf(q.min_model_class), have = MODEL_CLASSES.indexOf(c.model_class)
    // classes compare only within one family (x86-64 levels); armv8 never satisfies an x86 level and vice versa
    if (need < 0 || have < 0 || (need === 4) !== (have === 4) || have < need) unmet.push('model_class')
  }
  if (q.privileged_in_sandbox && !(c.sandbox?.kind === 'vm' && c.sandbox.root_inside)) unmet.push('sandbox')
  const atLeast = (have, need, code) => { if (need != null && !(have != null && have >= need)) unmet.push(code) }
  atLeast(c.ram_available_mb, q.min_ram_mb, 'ram')
  atLeast(c.work_free_mb, q.min_work_free_mb, 'disk')
  atLeast(c.threads, q.min_threads, 'threads')
  if (q.gpu_vram_mb != null && !(Array.isArray(c.gpu) && c.gpu.some(g => g.vram_mb != null && g.vram_mb >= q.gpu_vram_mb))) unmet.push('gpu')
  for (const [tool, min] of Object.entries(q.toolchains ?? {})) {
    const have = c.toolchains?.[tool]
    const cmp = have == null ? null : compareVersions(have, min)
    if (cmp == null || cmp < 0) unmet.push('toolchain:' + tool)
  }
  return {eligible: unmet.length === 0, unmet}
}

// Adapter contract check: every method present and a known provider kind. Returns missing pieces (empty = conforms).
export function checkAdapter(a) {
  const missing = ADAPTER_METHODS.filter(m => typeof a?.[m] !== 'function')
  if (!PROVIDER_KINDS.includes(a?.kind)) missing.push('kind')
  return missing
}

// Deterministic in-memory adapter. script: {[worker]: {reachable?, rtt_ms?, caps?, exec?: [results...], putFails?: n, getSha?: hex,
// lifecycle?: bool}}. Each exec call shifts the next scripted result ({exit, stdout, stderr} or {throw: code}); calls are logged.
export function createMockAdapter(script = {}) {
  const calls = [], files = new Map()
  const w = name => script[name] ?? {}
  const unreachable = name => { const e = new Error('worker unreachable'); e.code = 'E_UNREACHABLE'; e.worker = name; return e }
  const guard = (op, name) => { calls.push(op); if (w(name).reachable === false) throw unreachable(name) }
  return {
    kind: 'mock', calls,
    async reach(name) { calls.push('reach'); return w(name).reachable === false ? {ok: false, rtt_ms: null} : {ok: true, rtt_ms: w(name).rtt_ms ?? 1} },
    async exec(name, argv) {
      guard('exec', name); if (!Array.isArray(argv) || !argv.every(x => typeof x === 'string')) throw new TypeError('argv must be an array of strings')
      const q = w(name).exec ?? [], r = q.length ? q.shift() : {exit: 0, stdout: '', stderr: ''}
      if (r.throw) { const e = new Error('scripted failure'); e.code = r.throw; throw e }
      return {exit: r.exit ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? ''}
    },
    async put(name, local, remote, sha256) {
      guard('put', name); const s = w(name); if (s.putFails > 0) { s.putFails--; const e = new Error('transfer failed'); e.code = 'E_TRANSFER'; throw e }
      files.set(name + ':' + remote, sha256); return {ok: true}
    },
    async get(name, remote, local, expected) {
      guard('get', name); const sha = w(name).getSha ?? files.get(name + ':' + remote) ?? null
      return {ok: expected == null || sha === expected, sha256: sha}
    },
    async caps(name) { guard('caps', name); return normalizeCaps(w(name).caps) },
    async lifecycle(name, op) { guard('lifecycle', name); return w(name).lifecycle ? {ok: true, op} : {ok: false, reason: 'unsupported'} },
  }
}

// Archive entry safety, applied before unpacking a snapshot on a worker and before accepting returned results on the coordinator.
// entries: [{path, type: 'file'|'dir'|'symlink'|'hardlink'|other, size?, target?, mode?}]. caps: {maxFiles, maxBytes}.
// Returns {ok, problems:[{path, reason}], strip_mode:[paths]}. strip_mode lists entries with setuid/setgid bits: the extractor must always
// clear them (and never restore ownership); they are not a rejection on their own.
// Writing through a link is the classic escape: each link can look harmless alone while a chain leaves the root. So no entry may have
// a symlink entry as a path prefix (path_through_symlink), and a hardlink must name a regular file entry of the same archive.
export function checkArchiveEntries(entries, {maxFiles = 50000, maxBytes = 500 * 1024 * 1024} = {}) {
  const problems = [], seen = new Set(), strip = []
  if (!Array.isArray(entries)) return {ok: false, problems: [{path: null, reason: 'not_a_list'}]}
  if (entries.length > maxFiles) problems.push({path: null, reason: 'too_many_files'})
  let total = 0
  const norm = x => String(x).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const links = new Set(entries.filter(e => e?.type === 'symlink' && typeof e.path === 'string').map(e => norm(e.path)))
  const files = new Set(entries.filter(e => e?.type === 'file' && typeof e.path === 'string').map(e => norm(e.path)))
  const bad = p => typeof p !== 'string' || p === '' || p.includes('\0') || /^[\\/]/.test(p) || /^[a-zA-Z]:/.test(p) ||
    p.split(/[\\/]/).some(s => s === '..') || /[<>:"|?*]/.test(p.replace(/^[a-zA-Z]:/, ''))
  for (const e of entries) {
    const p = e?.path
    if (bad(p)) { problems.push({path: typeof p === 'string' ? p : null, reason: 'unsafe_path'}); continue }
    const key = norm(p)   // case-folded: Windows workers are case-insensitive
    if (seen.has(key)) problems.push({path: p, reason: 'duplicate_path'})
    seen.add(key)
    const parts = key.split('/')
    for (let i = 1; i < parts.length; i++) if (links.has(parts.slice(0, i).join('/'))) { problems.push({path: p, reason: 'path_through_symlink'}); break }
    if (Number.isInteger(e.mode) && (e.mode & 0o6000)) strip.push(p)
    if (e.type === 'hardlink') {
      // tar hardlink targets are archive-root relative: they must be a safe path naming a regular file in this archive
      if (bad(e.target) || !files.has(norm(e.target))) problems.push({path: p, reason: 'hardlink_escapes'})
    } else if (e.type === 'symlink') {
      const t = e.target
      // a target may climb with '..' as long as it stays inside the archive root (checked by depth below); absolute/drive/NUL never
      if (typeof t !== 'string' || t === '' || t.includes('\0') || /^[\\/]/.test(t) || /^[a-zA-Z]:/.test(t)) { problems.push({path: p, reason: 'symlink_escapes'}); continue }
      const depth = p.split(/[\\/]/).length - 1
      let d = depth
      for (const s of String(t).split(/[\\/]/)) { if (s === '..') d--; else if (s && s !== '.') d++; if (d < 0) break }
      if (d < 0) problems.push({path: p, reason: 'symlink_escapes'})
    } else if (e.type !== 'file' && e.type !== 'dir') problems.push({path: p, reason: 'special_file'})
    const size = nat(e.size)
    if (e.type === 'file') { if (size == null) problems.push({path: p, reason: 'unknown_size'}); else total += size }
  }
  if (total > maxBytes) problems.push({path: null, reason: 'too_large'})
  return {ok: problems.length === 0, problems, strip_mode: strip}
}

// Failure classification. Infrastructure failures retry elsewhere and count toward quarantine; job failures follow project policy.
const INFRA_CODES = new Set(['E_UNREACHABLE', 'E_TRANSFER', 'E_TIMEOUT', 'E_HASH_MISMATCH', 'E_APP_CONTROL', 'E_DISK_FULL'])
export function classifyFailure({error_code = null, exit = null, timed_out = false} = {}) {
  if (timed_out) return 'job_timeout'
  if (error_code && INFRA_CODES.has(error_code)) return 'infra'
  if (error_code) return 'infra_unknown'   // an unrecognized agent error is infrastructure until proven otherwise
  if (exit === 0) return 'ok'
  if (Number.isInteger(exit)) return 'job'
  return 'infra_unknown'
}

// health: {consecutive_infra, state}. A pinned host-key change quarantines immediately; N consecutive infra failures quarantine.
// Quarantine is sticky: only the owner clears it (ownerClear), never a later success.
export function nextHealth(health, {outcome, host_key_changed = false, ownerClear = false}) {
  const h = {consecutive_infra: health?.consecutive_infra ?? 0, state: health?.state ?? 'ready'}
  if (ownerClear) return {consecutive_infra: 0, state: 'ready'}
  if (h.state === 'quarantined') return h
  if (host_key_changed) return {...h, state: 'quarantined', reason: 'host_key_changed'}
  if (outcome === 'infra' || outcome === 'infra_unknown') h.consecutive_infra++
  else if (outcome === 'ok' || outcome === 'job' || outcome === 'job_timeout') h.consecutive_infra = 0
  if (h.consecutive_infra >= QUARANTINE_AFTER) return {...h, state: 'quarantined', reason: 'repeated_infra_failures'}
  return h
}

// Clock skew policy: leases depend on time. Unknown skew is not "fine": it blocks new leases like a drain.
export function skewAction(skewMs) {
  if (typeof skewMs !== 'number' || !Number.isFinite(skewMs)) return 'drain'
  const a = Math.abs(skewMs)
  return a > SKEW_DRAIN_MS ? 'drain' : a > SKEW_WARN_MS ? 'warn' : 'ok'
}
