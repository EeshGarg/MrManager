#!/usr/bin/env node
// Mr. Manager CLI: `mr <command>`. Every operation goes through the daemon's versioned API.
import {resolve} from 'node:path'
import {resolvePaths, VERSION, PROTOCOL} from './lib/paths.mjs'
import {OPS, mcpTools} from './lib/ops.mjs'
import {call, tokenFor, tryProject, registerHere, startDaemon, stopDaemon, ping} from './lib/client.mjs'
import {loadConfig, discovery} from './lib/config.mjs'

const argv = process.argv.slice(2)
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
  mr heartbeat --session ID          mr deregister --session ID
  mr allocation | council [--pool claude|codex]
  mr statement --task T --remaining R --requested N --minimum N --deadline D --justification J
  mr propose --shares a=40,b=60 --reason "..."     mr vote <project|abstain>
  mr request <donor> <points> [--note ...]         mr respond <id> accept|reject|counter [points]   mr cancel <id>
  mr report --event ID [--tokens N --tasks N --kind work|rework|verified]   mr error --event ID --code C
  mr channel [--addressed] [--limit N]
  mr hardware | staffing [--level 1|3|4] [--active development=4,testing=2] [--queue development=10]
  mr economics | knowledge | checkpoint --label L --summary S [--next N] | checkpoints
  mr daemon start|stop|restart|status|run      mr mcp [--provider claude|codex] [--root DIR]
  mr onboard [--provider claude|codex]         mr doctor | repair | verify | migrate | rollback | uninstall
  mr projects | approve <project> [--weight N --floor N] | deny <project>     (owner only)
  mr <operation> '<json>'                      mr tools`

async function main() {
  if (cmd === 'help' || flags.help) return console.log(HELP)
  if (cmd === 'tools') return print(mcpTools())
  if (cmd === 'mcp') { const {mcp} = await import('./lib/mcp.mjs'); return mcp(paths, {provider: flags.provider ?? 'claude', root: flags.root}) }
  if (cmd === 'daemon') {
    const sub = rest[0] ?? 'status'
    if (sub === 'run') { const {serve} = await import('./lib/daemon.mjs'); return serve(paths) }
    if (sub === 'start') return print(await startDaemon(paths))
    if (sub === 'stop') return print(await stopDaemon(paths))
    if (sub === 'restart') { await stopDaemon(paths); return print(await startDaemon(paths)) }
    return print({running: !!(await ping(paths)), version: (await ping(paths))?.version ?? null})
  }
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
  const simple = ['version', 'capabilities', 'health', 'status', 'usage', 'allocation', 'council', 'economics', 'knowledge', 'checkpoints', 'diagnostics', 'projects', 'shutdown', 'hardware']
  if (cmd === 'channel') return print(await op('channel', {...(flags.limit ? {limit: int(flags.limit, 'limit')} : {}), ...(flags.addressed ? {addressed_only: true} : {})}))
  if (simple.includes(cmd) && !rest[0]) return print(await op(cmd))
  if (cmd === 'staffing') {
    const roles = v => Object.fromEntries(String(v).split(',').map(x => { const [k, n] = x.split('='); return [k.trim(), int(n, k)] }))
    return print(await op('staffing', {...(flags.level ? {level: int(flags.level, 'level')} : {}), ...(flags.groups ? {groups: int(flags.groups, 'groups')} : {}),
      ...(flags.active ? {active: roles(flags.active)} : {}), ...(flags.queue ? {queue: roles(flags.queue)} : {})}))
  }
  if (cmd === 'refresh') return print(await op('refresh', flags.pool ? {pool: flags.pool} : {}))
  if (['heartbeat', 'deregister'].includes(cmd)) return print(await op(cmd, {session: flags.session ?? rest[0]}))
  if (cmd === 'statement') {
    const a = {epoch: await epoch()}
    for (const k of ['task', 'remaining', 'requested', 'minimum', 'deadline', 'utilization', 'dependencies', 'justification']) if (flags[k] !== undefined) a[k] = String(flags[k])
    return print(await op('statement', a))
  }
  if (cmd === 'propose' && flags.shares) {
    const shares = Object.fromEntries(String(flags.shares).split(',').map(x => { const [k, v] = x.split('='); return [k.trim(), int(v, k)] }))
    return print(await op('propose', {epoch: await epoch(), shares, reason: String(flags.reason ?? '')}))
  }
  if (cmd === 'vote' && rest[0]) return print(await op('vote', {epoch: await epoch(), choice: rest[0]}))
  if (cmd === 'request' && rest[0]) return print(await op('request', {epoch: await epoch(), from: rest[0], points: int(rest[1], 'points'), ...(flags.note ? {note: String(flags.note)} : {})}))
  if (cmd === 'respond' && rest[0] && rest[1]) return print(await op('respond', {epoch: await epoch(), id: rest[0], action: rest[1].toUpperCase(), ...(rest[2] ? {points: int(rest[2], 'points')} : {})}))
  if (cmd === 'cancel' && rest[0]) return print(await op('cancel', {epoch: await epoch(), id: rest[0]}))
  if (cmd === 'report' && flags.event) return print(await op('report', {event: String(flags.event), tokens: int(flags.tokens ?? 0, 'tokens'), tasks: int(flags.tasks ?? 0, 'tasks'), ...(flags.kind ? {kind: flags.kind} : {})}))
  if (cmd === 'error' && flags.event) return print(await op('error', {event: String(flags.event), code: String(flags.code)}))
  if (cmd === 'checkpoint' && flags.label) return print(await op('checkpoint', {label: String(flags.label), summary: String(flags.summary ?? ''), ...(flags.next ? {next: String(flags.next)} : {})}))
  if (cmd === 'approve' && rest[0]) return print(await op('approve', {project: rest[0], ...(flags.weight ? {weight: int(flags.weight, 'weight')} : {}), ...(flags.floor ? {floor: int(flags.floor, 'floor')} : {})}))
  if (cmd === 'deny' && rest[0]) return print(await op('deny', {project: rest[0]}))
  if (OPS[cmd]) return print(await op(cmd, JSON.parse(rest[0] || '{}')))   // generic JSON form
  console.log(HELP)
  process.exitCode = 2
}

main().catch(e => {
  print({ok: false, error: {code: e.code ?? 'E_INTERNAL', message: e.message}})
  process.exitCode = 1
})
