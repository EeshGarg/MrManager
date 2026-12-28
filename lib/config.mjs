// Owner configuration (non-secret) and published discovery contract (never contains secrets).
import {existsSync, mkdirSync, readFileSync, writeFileSync, renameSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname, join} from 'node:path'
import {DEFAULT_PORT, VERSION, PROTOCOL, SCHEMA_VERSION} from './paths.mjs'
import {OPS} from './ops.mjs'
import {defaultConfig as mrlanDefaults} from './mrlan.mjs'

export function defaultConfig(paths) {
  const reader = join(homedir(), '.claude', 'usage-read.mjs')
  return {
    version: 1,
    port: DEFAULT_PORT,
    mode: 'advisory',
    approval: {auto_approve_under: [dirname(paths.data)], default_weight: 10, default_floor: 0},
    council: {eligible_minutes: 60},
    // Rapid Fire: temporary staffing policy. authorized_level is the owner's ceiling (1, 3 or 4).
    rapid_fire: {authorized_level: 4, reserve_points: {five_hour: 10, seven_day: 10}, policy: {}},
    reports: {dir: null},
    channel: {dir: existsSync(join(dirname(paths.data), 'rapid fire')) ? join(dirname(paths.data), 'rapid fire') : null},
    telemetry: {claude: {reader: existsSync(reader) ? reader : null}, codex: {}},
    // MrLAN compute-pool bookkeeping: disabled by default (never dispatches anything; see docs/MRLAN.md).
    ...mrlanDefaults(),
    // Promotional sprint (advisory targets only; redemption is never automatic and is latched only from telemetry).
    utilization: {promo: {deadline: '2026-12-24T14:00:00-05:00', five_target: 96.5, weekly_target_by_deadline: 95, redeemed: false}},
    schedule: {events: []},
    // Knowledge compartments: a project is invisible (opaque pseudonym only) to other projects unless the owner marks it public.
    compartments: {default_disclosure: 'restricted'},
    // Owner-only classification tiers (lib/tiers.mjs). Match = case-insensitive project-id prefix or repo-basename glob ('*'). Names live only in the owner's config.
    classification_tiers: {strict: [], elevated: []},
    // Provider exhaustion/recovery detection (deterministic; telemetry only). exhausted_at is the used-percent that counts as exhausted.
    recovery: {exhausted_at: 99.5},
    // Coordinator lease admission keeps at least this much RAM free (MiB); values below 1024 are raised to 1024.
    leases: {min_free_mib: 2048},
    // Org propagation (lib/orgprop.mjs). reconcile.classified is deliberately NOT defaulted: org_reconcile refuses until the owner sets it (may be []). Names live only in the owner's config. autoApply stays off unless the owner turns it on.
    reconcile: {projects_root: null, exclude: [], autoApply: false, ack_sessions: 8, report_max_age_s: 10800},
  }
}
// Fail closed: only a MISSING config file means defaults. A config that exists but cannot be read or parsed must not silently
// become the defaults, because the defaults have no classification tiers (strict/elevated projects would turn standard).
// The last good config of this process is reused; with none, loading throws E_CONFIG.
const lastGood = new Map()
export function loadConfig(paths) {
  const base = defaultConfig(paths)
  let c
  try { c = JSON.parse(readFileSync(paths.configFile, 'utf8')) } catch (e) {
    if (e?.code === 'ENOENT') return base
    const prev = lastGood.get(paths.configFile)
    try { process.stderr.write(`config: ${paths.configFile} is unreadable or not valid JSON (${e?.code ?? 'parse error'}); ${prev ? 'keeping the last good config' : 'refusing to fall back to defaults'}\n`) } catch {}
    if (prev) return prev
    throw Object.assign(new Error('config file is unreadable or not valid JSON; fix it or remove it to use defaults'), {code: 'E_CONFIG'})
  }
  if (!c || typeof c !== 'object' || Array.isArray(c)) {
    const prev = lastGood.get(paths.configFile)
    if (prev) return prev
    throw Object.assign(new Error('config file must contain a JSON object'), {code: 'E_CONFIG'})
  }
  const merged = mergeConfig(base, c)
  lastGood.set(paths.configFile, merged)
  return merged
}
function mergeConfig(base, c) {
  {
    return {...base, ...c, approval: {...base.approval, ...c.approval}, council: {...base.council, ...c.council}, rapid_fire: {...base.rapid_fire, ...c.rapid_fire}, channel: {...base.channel, ...c.channel}, reports: {...base.reports, ...c.reports}, mrlan: {...base.mrlan, ...c.mrlan}, utilization: {...base.utilization, ...c.utilization, promo: {...base.utilization.promo, ...c.utilization?.promo}}, schedule: {...base.schedule, ...c.schedule}, recovery: {...base.recovery, ...c.recovery}, leases: {...base.leases, ...c.leases}, reconcile: {...base.reconcile, ...c.reconcile}, compartments: {...base.compartments, ...c.compartments}, classification_tiers: {...base.classification_tiers, ...c.classification_tiers},
      telemetry: {...base.telemetry, ...c.telemetry}}
  }
}
// On Windows a rename over a file that another process has open (other sessions and MCP servers read discovery.json
// constantly) fails with EPERM/EACCES/EBUSY for a moment. That once stopped the daemon at startup, so the rename is
// retried with a short backoff (about 2 s in total) before the error is raised.
const RENAME_RETRY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
export function writeJsonAtomic(file, data, {rename = renameSync, sleep = pause, attempts = 20} = {}) {
  mkdirSync(dirname(file), {recursive: true})
  writeFileSync(file + '.tmp', JSON.stringify(data, null, 2) + '\n')
  for (let i = 1; ; i++) {
    try { rename(file + '.tmp', file); return }
    catch (e) { if (!RENAME_RETRY.has(e?.code) || i >= attempts) throw e; sleep(Math.min(200, 10 * i)) }
  }
}
export function discovery(paths, cfg, daemon = null) {
  const node = process.execPath
  const entry = join(paths.current, 'mr.mjs')
  const win = process.platform === 'win32'
  const port = daemon?.port ?? cfg.port   // the live port (may be a fallback); clients read the endpoint from here
  const api = `http://127.0.0.1:${port}/v1`
  return {
    name: 'Mr. Manager', publisher: 'Usha Corporation of America', schema: 1,
    version: VERSION, protocol: PROTOCOL, db_schema: SCHEMA_VERSION, mode: cfg.mode,
    install_path: paths.app,
    cli: {path: join(paths.bin, win ? 'mr.cmd' : 'mr'), sh: join(paths.bin, 'mr'), aliases: ['mr', 'mrmanager'], node, entry,
      note: 'From bash/Git Bash use cli.sh (or plain `mr` on PATH). Calling mr.cmd by its quoted full path with quoted arguments breaks in cmd.exe. Most robust anywhere: "<node>" "<entry>" <command> ...'},
    mcp: {
      claude: {command: node, args: [entry, 'mcp', '--provider', 'claude'], transport: 'stdio'},
      codex: {command: node, args: [entry, 'mcp', '--provider', 'codex'], transport: 'stdio'},
      note: 'Launch from the repository root (or add --root <path>). The MCP server registers the session and sends heartbeats itself.',
    },
    api: {endpoint: api, version: `GET ${api}/version`, call: `POST ${api}/<operation>`, auth: 'Authorization: Bearer <token>; tokens are issued by mr register and stored with Windows DPAPI, never in this file',
      headers: ['X-Request-Id', 'Idempotency-Key']},
    capabilities: Object.keys(OPS),
    registration: {
      claude: 'mr register --root . --provider claude',
      codex: 'mr register --root . --provider codex',
      statuses: ['REGISTERED', 'PENDING_APPROVAL', 'QUEUED', 'DENIED', 'DEGRADED'],
      approval: 'Repositories under an owner-approved root are approved automatically; others wait for the owner (mr approve <project>).',
    },
    health: {command: 'mr health', doctor: 'mr doctor', http: `GET ${api}/version`},
    paths: {config: paths.config, data: paths.data, state: paths.state, cache: paths.cache},
    daemon: daemon ? {running: true, pid: daemon.pid, started_at: daemon.started_at, port, ...(port !== cfg.port ? {fallback: true, configured_port: cfg.port} : {})} : {running: false},
    updated_at: new Date().toISOString(),
  }
}
