#!/usr/bin/env node
// Mr. Manager CLI: `mr <command>`. Every operation goes through the daemon's versioned API.
import {resolve, join} from 'node:path'
import {resolvePaths, VERSION, PROTOCOL} from './lib/paths.mjs'
import {OPS, mcpTools} from './lib/ops.mjs'
import {call, tokenFor, tryProject, registerHere, startDaemon, stopDaemon, ping} from './lib/client.mjs'
import {loadConfig, discovery} from './lib/config.mjs'
import {localRunSplit, leaseRunSplit} from './lib/argsplit.mjs'
import {burnLine} from './lib/burnrate.mjs'
import {renderText as repoHealthText} from './lib/repohealth.mjs'
import {accuracyLines} from './lib/forecastacc.mjs'

const argv0 = process.argv.slice(2)
const dd = argv0[0] === 'local-run' ? localRunSplit(argv0) : argv0[0] === 'lease-run' ? leaseRunSplit(argv0) : -1
const childArgv = dd < 0 ? null : argv0.slice(dd + 1)
const argv = dd < 0 ? argv0 : argv0.slice(0, dd + (argv0[dd] === '--' ? 0 : 1))
const pos = [], flags = {}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a.startsWith('--')) { const [k, v] = a.slice(2).split(/=(.*)/s); flags[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true) }
  else pos.push(a)
}
const [cmd = 'help', ...rest] = pos
const paths = resolvePaths()
const print = x => console.log(JSON.stringify(x, null, 2))
const root = resolve(flags.root ?? '.')
const project = () => tryProject(root)
const int = (v, name) => { const n = Number(v); if (!Number.isSafeInteger(n)) throw Object.assign(Error(name + ' must be an integer'), {code: 'E_INVALID'}); return n }

async function op(name, args = {}) {
  if (flags.pool && OPS[name]?.input.properties?.pool) args.pool ??= flags.pool
  return call(paths, name, args, {token: tokenFor(paths, name, project())})
}
async function epoch() { return flags.epoch ? int(flags.epoch, 'epoch') : (await op('council')).epoch }

const HELP = `Mr. Manager ${VERSION} (protocol ${PROTOCOL})
  mr status | health | usage | refresh | version | capabilities | diagnostics
  mr register [--root .] [--provider claude|codex] [--session ID]
  mr org-reconcile [--apply] [--project DIR]   mr repo-health [--project DIR] [--json]   mr reconcile-ack --version X.Y.Z   (org propagation; docs/ORG-PROPAGATION.md)
  mr ci-usage [--days 7]   (owner: GitHub Actions run/minute estimate via gh; read-only)
  mr legislature-analytics [--days N]   mr blockers-rollup [--json] [--max-age S]   (owner; attendance/voting/lifecycle analytics; cross-project blocker rollup)
  mr heartbeat --session ID [--ttl S]          mr deregister --session ID
  mr beat [--session ID] [--ttl 600] [--provider claude|codex]   (one cheap call: registers the session if needed and renews its liveness; run it during real work)
  mr lease-run [--session ID] [--priority 3] [--purpose P] [--mem-mib N] [--cpu-pct N] [--disk-mib N] [--io low|med|high] [--ttl 120] [--wait 60] [--json] -- <program> [args...]
      (takes an advisory lease, runs the program, renews while it runs, releases, exits with its code; refuses if the lease is denied)
  mr allocation | council [--pool claude|codex]
  mr statement --task T --remaining R --requested N --minimum N --deadline D --justification J
  mr propose --shares a=40,b=60 --reason "..."     mr vote <project|abstain>
  mr request <donor> <points> [--note ...]         mr respond <id> accept|reject|counter [points]   mr cancel <id>
  mr report --event ID [--tokens N --tasks N --kind work|rework|verified]   mr error --event ID --code C
  mr channel [--addressed] [--limit N]
  mr hardware | staffing [--level 1|3|4] [--active development=4,testing=2] [--queue development=10]
  mr economics | knowledge | checkpoint --label L --summary S [--next N] | checkpoints
  mr forecast | forecast-accuracy | selfeval | utilization | pacing [--pool claude|codex]     mr reconcile | keepers
  mr lease_request|lease_renew|lease_release|lease_list|lease_admit '<json>'   (advisory local execution leases)
  mr compute_status | compute_storage | compute_lease|... '<json>'   (MrLAN compute pool; disabled by default)
  mr decisions [--state open|resolved|all]   mr decide ID --option N [--note TEXT]   mr briefing --now [--kind morning|evening]
   mr briefing | blockers | work_enqueue|work_claim|work_list|... '<json>'     (resumable work queue; advisory)
  mr keeper run --root DIR | status | autostart --root DIR [--apply]     (enrollment keeper; opt-in per repository)
  mr fleet-monitor [--interval 60] [--once] [--plain]     (read-only live fleet dashboard for your own console; one status probe per refresh)
  mr fed help                                    federation member on this machine: shared scheduler, ledger and jobs (docs/FEDERATION.md)
  mr fleet-run --worker W --root REPO --job smoke|demo|install|test|build|validate|check     (owner only, CLI only: gates, send, run, ledger row)
  mr local-run [--kind test|build|check|validate|smoke|demo|install] [--root DIR] [--label LABEL] [--json] -- <program> [args...]
      (owner only, CLI only: runs the program here without a shell, inherits output, exits with its code, gates on the coordinator memory limit, records one local ledger row; name npm.cmd, not npm)
  mr commit-check --install [--repo DIR] | --file MSG | --range A..B [--repo DIR] | --hook   (refuses AI co-author trailers, AI branding, AI session links)
  mr mail on|off|stop|pause|run|status|...     (opt-in: drafts replies to new mail, never sends; mr mail help)
  mr daemon start|stop|restart|status|run      mr mcp [--provider claude|codex] [--root DIR]
  mr mcp-config [--root DIR] [--provider claude|codex] [--write] [--force]   (print/write project-level MCP config)
  mr onboard [--provider claude|codex]         mr doctor | repair | verify | migrate | rollback | uninstall
  mr classification_tiers                      (owner only: resolved tier per project; tiers are set in config.json)
  mr projects | approve <project> [--weight N --floor N] | deny <project>     (owner only)
  mr <operation> '<json>'                      mr tools`

// Enrollment keeper: deterministic timers only, one per repository, never a model call (docs/KEEPER.md).
async function keeperCommand(sub) {
  const K = await import('./lib/keeper.mjs')
  const lockDir = join(paths.state, 'keepers')
  if (sub === 'status') return print(K.status(lockDir))
  const {discoverProject} = await import('./lib/identity.mjs')
  const id = discoverProject(root)
  if (sub === 'autostart') {
    const entry = K.autostartEntry(id.root, {app: paths.current, node: `"${process.execPath}"`})
    if (!flags.apply && process.platform !== 'linux') return print({...entry, applied: false, note: 'dry run: add --apply to write this HKCU Run entry'})
    if (process.platform === 'linux') {
      const [P, X, {homedir}] = await Promise.all([import('./lib/posixinstall.mjs'), import('./lib/xdg.mjs'), import('node:os')])
      const unit = P.keeperUnitName(id.root), dir = X.posixLayout({env: process.env, home: homedir(), platform: 'linux'}).systemdUser
      const text = P.keeperUnit({node: process.execPath, entry: join(paths.current, 'mr.mjs'), root: id.root})
      if (!flags.apply) return print({unit, dir, text, applied: false, note: 'dry run: add --apply to write this systemd --user unit (it is never enabled for you)'})
      return print({unit, applied: true, file: P.writeUnit(dir, unit, text), note: `unit written, NOT enabled: run systemctl --user enable --now ${unit}`})
    }
    if (process.platform !== 'win32') return print({...entry, applied: false, note: 'autostart entries are written on Windows and Linux only'})
    const {execFileSync} = await import('node:child_process')
    const query = () => { try { return execFileSync('reg.exe', ['query', entry.key, '/v', entry.name], {encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']}).match(/REG_SZ\s+(.*)/)?.[1]?.trim() ?? null } catch { return null } }
    if (query() === entry.command) return print({...entry, applied: false, unchanged: true})
    execFileSync('reg.exe', ['add', entry.key, '/v', entry.name, '/t', 'REG_SZ', '/d', entry.command, '/f'], {windowsHide: true, stdio: 'ignore'})
    return print({...entry, applied: true})
  }
  if (sub === 'run') {
    const ac = new AbortController()
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => ac.abort())
    const project = {id: id.id, root: id.root, worktree: id.worktree}
    const r = await K.run({lockDir, project, client: K.defaultClient(paths, project), signal: ac.signal,
      legacy: () => K.detectLegacyKeepers(id.root, {projectId: id.id})})
    print(r)
    if (!r.started) process.exitCode = 4
    return
  }
  throw Object.assign(new Error('usage: mr keeper run|status|autostart [--root DIR] [--apply]'), {code: 'E_INVALID'})
}

async function main() {
  if (cmd === 'help' || flags.help) return console.log(HELP)
  if (cmd === 'tools') return print(mcpTools())
  if (cmd === 'mcp') { const {mcp} = await import('./lib/mcp.mjs'); return mcp(paths, {provider: flags.provider ?? 'claude', root: flags.root}) }
  if (cmd === 'mcp-config') {
    const {mcpConfig} = await import('./lib/mcpconfig.mjs')
    return print(mcpConfig(paths, loadConfig(paths), {root, provider: flags.provider ?? 'claude', write: !!flags.write, force: !!flags.force}))
  }
  if (cmd === 'daemon') {
    const sub = rest[0] ?? 'status'
    if (sub === 'run' || sub === 'start' || sub === 'restart') (await import('./lib/fedcli.mjs')).congressGuard(paths)
    if (sub === 'run') { const {serve} = await import('./lib/daemon.mjs'); return serve(paths) }
    if (sub === 'start') return print(await startDaemon(paths))
    if (sub === 'stop') return print(await stopDaemon(paths))
    if (sub === 'restart') { await stopDaemon(paths); return print(await startDaemon(paths)) }
    return print({running: !!(await ping(paths)), version: (await ping(paths))?.version ?? null})
  }
  if (cmd === 'fed') { const {fed} = await import('./lib/fedcli.mjs'); const r = await fed(paths, rest[0], rest.slice(1), flags, {source: import.meta.dirname}); if (r !== undefined && !['run', 'supervise'].includes(rest[0])) print(r); return }
  if (cmd === 'fleet-monitor') {
    const F = await import('./lib/fleetmonitor.mjs')
    const ac = new AbortController()
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => { ac.abort(); setTimeout(() => process.exit(0), 100).unref() })
    const callOp = (name, args = {}) => call(paths, name, args, {token: tokenFor(paths, name, project())})
    await F.monitor({paths, callOp, signal: ac.signal, flags: {interval: flags.interval, once: !!flags.once, plain: !!flags.plain}})
    return
  }
  if (cmd === 'fleet-run') {
    const R = await import('./lib/fleetrun.mjs'), {redact} = await import('./lib/fleetmonitor.mjs')
    const callOp = (name, args = {}) => call(paths, name, args, {token: tokenFor(paths, name, project())})
    const proj = project()
    const r = proj ? await R.fleetRun({worker: String(flags.worker ?? ''), job: String(flags.job ?? ''), cfg: loadConfig(paths), project: proj, callOp, root: proj.worktree ?? root})
      : {ok: false, dispatched: false, refused: 'project_not_registered'}
    console.log(redact(JSON.stringify(r, null, 2)))
    process.exitCode = r.ok ? 0 : r.dispatched ? 1 : 3
    return
  }
  if (cmd === 'local-run') {
    if (!childArgv?.length) { console.error('usage: mr local-run [--kind K] [--root DIR] [--label L] [--json] -- <program> [args...]'); process.exitCode = 2; return }
    const L = await import('./lib/localrun.mjs'), os = await import('node:os')
    const callOp = (name, args = {}) => call(paths, name, args, {token: tokenFor(paths, name, null)})
    // Reserve from the daemon (70% normally); free/total are re-read live here (same machine, fresher than the daemon's 30 s cache).
    // Daemon unreachable: the strict 70% limit applies and the reason says so.
    const gate = async () => {
      let g = {max_used_pct: 70, reason: 'daemon_unreachable_strict_70'}
      try { g = await callOp('local_run_gate') } catch { console.error('mr local-run: daemon unreachable; applying the strict 70% memory limit') }
      return {...g, mem_total_mib: Math.floor(os.totalmem() / 1048576), mem_free_mib: Math.floor(os.freemem() / 1048576)}
    }
    const r = await L.localRun({kind: String(flags.kind ?? 'check'), root: flags.root === undefined ? '.' : String(flags.root), label: flags.label === undefined ? undefined : String(flags.label), program: childArgv[0], args: childArgv.slice(1), callOp, gate})
    const {exit, ...summary} = r
    if (flags.json) print(summary)
    else if (r.refused) console.error('mr local-run: refused (' + r.refused + ')' + (r.detail ? ': ' + r.detail : ''))
    else console.error('mr local-run: exit ' + r.exit_status + ', ' + r.wall_s + ' s, peak memory not measured, ' + (r.recorded?.ok ? 'recorded' : 'NOT recorded (' + r.recorded?.reason + ')'))
    if (r.recorded && !r.recorded.ok) console.error('mr local-run: warning: the outcome was not recorded (' + r.recorded.reason + '); nothing was retried')
    process.exitCode = exit
    return
  }
  if (cmd === 'commit-check') { const {commitCheckCommand} = await import('./lib/commitcheck.mjs'); return commitCheckCommand(rest, flags, print) }
  if (cmd === 'mail') { const {mailCommand} = await import('./lib/mailcli.mjs'); return mailCommand(paths, rest, flags, print) }
  if (cmd === 'blockers') return print(await op('work_blockers'))
  if (cmd === 'keeper') return keeperCommand(rest[0] ?? 'status')
  if (['install', 'upgrade', 'uninstall', 'rollback', 'verify', 'repair', 'doctor', 'migrate'].includes(cmd)) {
    const I = await import('./lib/installer.mjs')
    if (cmd === 'install' || cmd === 'upgrade') return print(await I.install(paths, {source: flags.from ? resolve(flags.from) : I.SOURCE, start: !flags['no-start'], autostart: !flags['no-autostart']}))
    if (cmd === 'uninstall') return print(await I.uninstall(paths))
    if (cmd === 'rollback') return print(await I.rollback(paths))
    if (cmd === 'repair') return print(await I.repair(paths))
    if (cmd === 'migrate') {
      if (await ping(paths)) return print({ok: false, note: 'stop the daemon first (mr daemon stop); the daemon migrates on start'})
      return print({db_schema: await I.migrateDb(paths)})
    }
    const v = await I.verify(paths)
    if (cmd === 'doctor') v.advice = v.checks.filter(c => !c.ok).map(c => ({check: c.check, try: c.check.startsWith('daemon') ? 'mr daemon start' : 'mr repair'}))
    print(v)
    process.exitCode = v.ok ? 0 : 1
    return
  }
  if (cmd === 'onboard') {
    const d = discovery(paths, loadConfig(paths)), p = flags.provider ?? 'claude'
    return print({
      register: d.registration[p],
      mcp_server: {mrmanager: {command: d.mcp[p].command, args: d.mcp[p].args}},
      claude_code: p === 'claude' ? {add: `claude mcp add mrmanager -- "${d.mcp.claude.command}" "${d.mcp.claude.args[0]}" mcp --provider claude`, '.mcp.json': {mcpServers: {mrmanager: {command: d.mcp.claude.command, args: d.mcp.claude.args}}}} : undefined,
      codex: p === 'codex' ? {config_toml: `[mcp_servers.mrmanager]\ncommand = ${JSON.stringify(d.mcp.codex.command)}\nargs = ${JSON.stringify(d.mcp.codex.args)}`} : undefined,
      agent_instructions: 'Mr. Manager is installed. Use the mrmanager MCP tools (or the mr CLI) to check status and allocation before heavy work and to take part in the hourly council. Allocations are advisory budget points, not provider credits. Never read Mr. Manager credential files.',
    })
  }
  if (cmd === 'register') return print(await registerHere(paths, {root, provider: flags.provider ?? 'claude', session: flags.session, client: 'cli'}))
  const simple = ['version', 'capabilities', 'health', 'status', 'usage', 'allocation', 'council', 'economics', 'knowledge', 'checkpoints', 'diagnostics', 'projects', 'classification_tiers', 'shutdown', 'hardware']
  if (cmd === 'channel') return print(await op('channel', {...(flags.limit ? {limit: int(flags.limit, 'limit')} : {}), ...(flags.addressed ? {addressed_only: true} : {})}))
  if (cmd === 'usage' && !rest[0]) {
    const r = await op('usage'); print(r)
    // short human summary on stderr so stdout stays machine-readable JSON; estimates only
    for (const [pool, p] of Object.entries(r?.pools ?? {})) for (const [win, f] of Object.entries(p?.forecast ?? {})) console.error('forecast ' + pool + ' ' + burnLine(win, f))
    return
  }
  if (simple.includes(cmd) && !rest[0]) return print(await op(cmd))
  if (cmd === 'staffing') {
    const roles = v => Object.fromEntries(String(v).split(',').map(x => { const [k, n] = x.split('='); return [k.trim(), int(n, k)] }))
    return print(await op('staffing', {...(flags.level ? {level: int(flags.level, 'level')} : {}), ...(flags.groups ? {groups: int(flags.groups, 'groups')} : {}),
      ...(flags.active ? {active: roles(flags.active)} : {}), ...(flags.queue ? {queue: roles(flags.queue)} : {})}))
  }
  if (cmd === 'refresh') return print(await op('refresh', flags.pool ? {pool: flags.pool} : {}))
  if (cmd === 'heartbeat') return print(await op(cmd, {session: flags.session ?? rest[0], ...(flags.ttl ? {ttl_s: int(flags.ttl, 'ttl')} : {})}))
  if (cmd === 'deregister') return print(await op(cmd, {session: flags.session ?? rest[0]}))
  if (cmd === 'beat' || cmd === 'lease-run') {
    const B = await import('./lib/leaserun.mjs'), {createHash} = await import('node:crypto')
    const provider = flags.provider ?? 'claude'
    // Stable per worktree so repeated beats renew one session instead of creating many.
    const session = String(flags.session ?? process.env.MRM_REP_SESSION ?? 'cli-' + provider + '-' + createHash('sha256').update(root).digest('hex').slice(0, 12))
    const heartbeat = (s, ttl_s) => op('heartbeat', {session: s, ttl_s})
    const register = s => registerHere(paths, {root, provider, session: s, client: 'cli'})
    if (cmd === 'beat') {
      const r = await B.beat({session, ttl_s: flags.ttl ? int(flags.ttl, 'ttl') : B.BEAT_DEFAULT_TTL_S, heartbeat, register})
      print(r); process.exitCode = r.ok ? 0 : 3
      return
    }
    if (!childArgv?.length) { console.error('usage: mr lease-run [--session ID] [--priority N] [--purpose P] [--mem-mib N] [--cpu-pct N] [--ttl S] [--wait S] [--json] -- <program> [args...]'); process.exitCode = 2; return }
    const b = await B.beat({session, ttl_s: 120, heartbeat, register})   // registers this session first when it is new
    if (!b.ok) { console.error('mr lease-run: refused (' + b.refused + ')'); process.exitCode = 3; return }
    const numFlag = (k, d) => flags[k] === undefined ? d : int(flags[k], k)
    const r = await B.leaseRun({program: childArgv[0], args: childArgv.slice(1), root: flags.root === undefined ? '.' : String(flags.root), session, priority: numFlag('priority', 3),
      purpose: flags.purpose === undefined ? undefined : String(flags.purpose), cpu_pct: numFlag('cpu-pct', 0), mem_mib: numFlag('mem-mib', 0), disk_mib: numFlag('disk-mib', 0),
      io: flags.io === undefined ? 'low' : String(flags.io), ttl_s: numFlag('ttl', 120), wait_s: numFlag('wait', 60), callOp: op,
      timers: {every: (ms, fn) => { const h = setInterval(fn, ms); return () => clearInterval(h) }, sleep: ms => new Promise(r => setTimeout(r, ms))}, log: m => console.error('mr lease-run: ' + m)})
    const {exit, ...summary} = r
    if (flags.json) print(summary)
    else if (r.refused) console.error('mr lease-run: refused (' + r.refused + ')' + (r.reasons?.length ? ': ' + r.reasons.join(',') : r.detail ? ': ' + r.detail : ''))
    else console.error('mr lease-run: exit ' + r.exit_status + ', ' + r.wall_s + ' s, lease ' + r.lease_id + ' ' + (r.released ? 'released' : 'NOT released (it will expire)') + ', ' + r.renewals + ' renewals')
    process.exitCode = exit
    return
  }
  if (cmd === 'statement') {
    const a = {epoch: await epoch()}
    for (const k of ['task', 'remaining', 'requested', 'minimum', 'deadline', 'utilization', 'dependencies', 'justification']) if (flags[k] !== undefined) a[k] = String(flags[k])
    if (flags.basis !== undefined) a.basis = JSON.parse(String(flags.basis))
    return print(await op('statement', a))
  }
  if (cmd === 'propose' && flags.shares) {
    const shares = Object.fromEntries(String(flags.shares).split(',').map(x => { const [k, v] = x.split('='); return [k.trim(), int(v, k)] }))
    return print(await op('propose', {epoch: await epoch(), shares, reason: String(flags.reason ?? ''), ...(flags.basis !== undefined ? {basis: JSON.parse(String(flags.basis))} : {})}))
  }
  if (cmd === 'vote' && rest[0]) return print(await op('vote', {epoch: await epoch(), choice: rest[0]}))
  if (cmd === 'request' && rest[0]) return print(await op('request', {epoch: await epoch(), from: rest[0], points: int(rest[1], 'points'), ...(flags.note ? {note: String(flags.note)} : {})}))
  if (cmd === 'respond' && rest[0] && rest[1]) return print(await op('respond', {epoch: await epoch(), id: rest[0], action: rest[1].toUpperCase(), ...(rest[2] ? {points: int(rest[2], 'points')} : {})}))
  if (cmd === 'cancel' && rest[0]) return print(await op('cancel', {epoch: await epoch(), id: rest[0]}))
  if (cmd === 'report' && flags.event) return print(await op('report', {event: String(flags.event), ...(flags.tokens !== undefined ? {tokens: int(flags.tokens, 'tokens')} : {}), ...(flags.tasks !== undefined ? {tasks: int(flags.tasks, 'tasks')} : {}), ...(flags.kind ? {kind: flags.kind} : {})}))
  if (cmd === 'error' && flags.event) return print(await op('error', {event: String(flags.event), code: String(flags.code)}))
  if (cmd === 'checkpoint' && flags.label) return print(await op('checkpoint', {label: String(flags.label), summary: String(flags.summary ?? ''), ...(flags.next ? {next: String(flags.next)} : {})}))
  if (cmd === 'approve' && rest[0]) return print(await op('approve', {project: rest[0], ...(flags.weight ? {weight: int(flags.weight, 'weight')} : {}), ...(flags.floor ? {floor: int(flags.floor, 'floor')} : {})}))
  if (cmd === 'deny' && rest[0]) return print(await op('deny', {project: rest[0]}))
  if (cmd === 'decisions') return print(await op('decision_list', {...(flags.state ? {state: String(flags.state)} : {}), ...(flags.project ? {project: String(flags.project)} : {})}))
  if (cmd === 'decide' && rest[0]) return print(await op('decision_resolve', {id: int(rest[0], 'id'), ...(flags.option !== undefined ? {option: int(flags.option, 'option')} : {}), ...(flags.note ? {note: String(flags.note)} : {})}))
  if (cmd === 'briefing' && flags.now) { const r = await op('briefing_now', {...(flags.kind ? {kind: String(flags.kind)} : {})}); return console.log(r.markdown) }
  if (cmd === 'ci-usage') return print(await op('ci_usage', flags.days ? {days: int(flags.days, 'days')} : {}))
  if (cmd === 'org-reconcile') return print(await op('org_reconcile', {...(flags.apply ? {apply: true} : {}), ...(flags.project ? {project: String(flags.project)} : {})}))
  if (cmd === 'repo-health') { const r = await op('repo_health', flags.project ? {project: String(flags.project)} : {}); return flags.json ? print(r) : console.log(repoHealthText(r)) }
  if (cmd === 'reconcile-ack' && flags.version) return print(await op('org_reconcile_ack', {version: String(flags.version), ...(flags.project ? {project: String(flags.project)} : {})}))
  if (cmd === 'forecast-accuracy') {
    const r = await op('forecast_accuracy'); print(r)
    for (const l of accuracyLines(r)) console.error('forecast-accuracy ' + l)
    return
  }
  if (cmd === 'legislature-analytics') return print(await op('legislature_analytics', flags.days ? {days: int(flags.days, 'days')} : {}))
  if (cmd === 'blockers-rollup') { const r = await op('blockers_rollup', flags['max-age'] ? {max_age_s: int(flags['max-age'], 'max-age')} : {}); return flags.json ? print(r) : console.log(r.markdown ?? JSON.stringify(r, null, 2)) }
  if (OPS[cmd]) return print(await op(cmd, JSON.parse(rest[0] || '{}')))   // generic JSON form
  console.log(HELP)
  process.exitCode = 2
}

main().catch(e => {
  print({ok: false, error: {code: e.code ?? 'E_INTERNAL', message: e.message}})
  console.error(`mr: ${e.code ?? 'E_INTERNAL'}: ${e.message}`)   // the JSON above is on stdout; a human or CI log reads stderr
  process.exitCode = 1
})
