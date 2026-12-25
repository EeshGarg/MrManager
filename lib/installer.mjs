// Deterministic per-user installer. No elevation. Never deletes configuration or operational data.
import {cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, lstatSync, copyFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {homedir} from 'node:os'
import {VERSION, SCHEMA_VERSION, knownDesktop} from './paths.mjs'
import {posixLayout} from './xdg.mjs'
import * as posix from './posixinstall.mjs'
import {withInstallLock} from './installlock.mjs'
import {defaultConfig, loadConfig, discovery, writeJsonAtomic} from './config.mjs'
import {writeSecret, readSecret, hasSecret, newToken, hashToken} from './secrets.mjs'
import {ping, startDaemon, stopDaemon, call, tokenFor, discoveryPort} from './client.mjs'

export const SOURCE = fileURLToPath(new URL('..', import.meta.url))
const FILES = ['mr.mjs', 'council.mjs', 'monitor.mjs', 'demo.mjs', 'package.json', 'README.md', 'CHANGELOG.md', 'UPSTREAM.md', 'lib', 'scripts', 'docs', 'org']
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const win = process.platform === 'win32'
const readJson = (f, d = null) => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return d } }
const ps = (script, env = {}) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
  {encoding: 'utf8', windowsHide: true, timeout: 30000, env: {...process.env, ...env}}).trim()
const manifestFile = paths => join(paths.app, 'install.json')
const live = paths => !paths.sandbox && win
const livePosix = paths => !paths.sandbox && process.platform === 'linux'
const xdgHere = () => posixLayout({env: process.env, home: homedir(), platform: 'linux'})
const DAEMON_UNIT = 'mrmanager.service'

function ensureDirs(paths) {
  for (const d of [paths.app, paths.versions, paths.bin, paths.config, paths.state, paths.cache, paths.logs, paths.data, paths.backups, paths.transcripts, paths.checkpoints, paths.exports])
    mkdirSync(d, {recursive: true})
}
function ensureConfig(paths) {
  if (!existsSync(paths.pathsFile)) writeJsonAtomic(paths.pathsFile, {data: paths.data, desktop_resolved_at: new Date().toISOString()})
  if (!existsSync(paths.configFile)) writeJsonAtomic(paths.configFile, defaultConfig(paths))
  for (const name of ['owner', 'enroll']) if (!hasSecret(paths, name)) writeSecret(paths, name, newToken())
  writeJsonAtomic(paths.authFile, {owner: hashToken(readSecret(paths, 'owner')), enroll: hashToken(readSecret(paths, 'enroll')),
    note: 'SHA-256 hashes only. Tokens live in credentials/ under OS protection.'})
}
// `current` is normally a junction to the version folder. Some sessions (e.g. an SSH network logon) create junctions that
// cannot be traversed (Windows treats the session as remote); then `current` becomes a plain copy of the version folder.
function removeCurrent(paths) {
  try { if (lstatSync(paths.current).isSymbolicLink()) unlinkSync(paths.current); else rmSync(paths.current, {recursive: true, force: true}) } catch {}
}
function pointCurrent(paths, version) {
  const target = join(paths.versions, version)
  removeCurrent(paths)
  try {
    symlinkSync(target, paths.current, 'junction')
    if (existsSync(join(target, 'mr.mjs')) && !existsSync(join(paths.current, 'mr.mjs'))) throw new Error('junction not traversable')
  } catch {
    removeCurrent(paths)
    cpSync(target, paths.current, {recursive: true})
  }
}
function writeShims(paths) {
  const node = process.execPath
  for (const name of ['mr', 'mrmanager']) {
    if (win) writeFileSync(join(paths.bin, name + '.cmd'), `@echo off\r\n"${node}" --disable-warning=ExperimentalWarning "%~dp0..\\current\\mr.mjs" %*\r\n`)
    writeFileSync(join(paths.bin, name), posix.relShimText(win ? node.replace(/\\/g, '/') : node), {mode: 0o755})
    if (win) writeFileSync(join(paths.bin, name + '.ps1'), `& "${node}" --disable-warning=ExperimentalWarning "$PSScriptRoot\\..\\current\\mr.mjs" @args\r\nexit $LASTEXITCODE\r\n`)
  }
}
function addToPath(paths) {
  if (livePosix(paths)) { const b = xdgHere().binHome; posix.writeShim(b, process.execPath, join(paths.current, 'mr.mjs')); return `shim written to ${b} (make sure it is on PATH)` }
  if (!live(paths)) return 'skipped (sandbox)'
  return ps(`$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true);
    $v=[string]$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);
    $kind=if($k.GetValueNames() -contains 'Path'){$k.GetValueKind('Path')}else{[Microsoft.Win32.RegistryValueKind]::ExpandString};
    if(($v -split ';') -notcontains $env:MR_BIN){$k.SetValue('Path',(($v.TrimEnd(';')+';'+$env:MR_BIN).TrimStart(';')),$kind);'added'}else{'present'};
    [Environment]::SetEnvironmentVariable('MRMANAGER_BIN',$env:MR_BIN,'User')`, {MR_BIN: paths.bin})
}
function removeFromPath(paths) {
  if (livePosix(paths)) return posix.removeShim(xdgHere().binHome)
  if (!live(paths)) return
  ps(`$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true);
    $v=[string]$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);
    $n=(($v -split ';') | Where-Object {$_ -and $_ -ne $env:MR_BIN}) -join ';';
    if($n -ne $v){$k.SetValue('Path',$n,$k.GetValueKind('Path'))};
    [Environment]::SetEnvironmentVariable('MRMANAGER_BIN',$null,'User')`, {MR_BIN: paths.bin})
}
export const autostartCommand = paths =>
  `"${join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe')}" --headless "${process.execPath}" --disable-warning=ExperimentalWarning "${join(paths.current, 'mr.mjs')}" daemon start`
function setAutostart(paths, on) {
  if (livePosix(paths)) {
    const dir = xdgHere().systemdUser
    if (!on) { posix.removeUnit(dir, DAEMON_UNIT); return 'unit removed' }
    posix.writeUnit(dir, DAEMON_UNIT, posix.daemonUnit({node: process.execPath, entry: join(paths.current, 'mr.mjs')}))
    return `unit written, NOT enabled: run systemctl --user enable --now ${DAEMON_UNIT}`
  }
  if (!live(paths)) return 'skipped (sandbox)'
  if (on) execFileSync('reg.exe', ['add', RUN_KEY, '/v', 'MrManager', '/t', 'REG_SZ', '/d', autostartCommand(paths), '/f'], {windowsHide: true, stdio: 'ignore'})
  else try { execFileSync('reg.exe', ['delete', RUN_KEY, '/v', 'MrManager', '/f'], {windowsHide: true, stdio: 'ignore'}) } catch {}
  return on ? 'enabled' : 'disabled'
}
function readAutostart() {
  try { return execFileSync('reg.exe', ['query', RUN_KEY, '/v', 'MrManager'], {encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']}).match(/REG_SZ\s+(.*)/)?.[1]?.trim() ?? null } catch { return null }
}
async function migrateDb(paths) {
  const {open, schemaVersion} = await import('./store.mjs')
  const db = open(paths)
  const v = schemaVersion(db); db.close()
  return v
}

function copyVersion(paths, source) {
  const dest = join(paths.versions, VERSION)
  rmSync(dest, {recursive: true, force: true})
  mkdirSync(dest, {recursive: true})
  for (const f of FILES) if (existsSync(join(source, f))) cpSync(join(source, f), join(dest, f), {recursive: true})
}

async function installLocked(paths, {source = SOURCE, start = true, autostart = true} = {}) {
  const steps = []
  ensureDirs(paths); steps.push('directories')
  ensureConfig(paths); steps.push('configuration and protected credentials')
  const prior = readJson(manifestFile(paths), {history: []})
  const dest = join(paths.versions, VERSION)
  const running = await ping(paths)
  if (running) { await stopDaemon(paths); steps.push(`stopped daemon ${running.version}`) }
  if (source !== dest) { copyVersion(paths, source); steps.push('copied ' + VERSION) }
  steps.push('database schema ' + await migrateDb(paths))
  pointCurrent(paths, VERSION)
  writeShims(paths); steps.push('cli aliases mr, mrmanager')
  steps.push('PATH ' + addToPath(paths))
  steps.push('autostart ' + setAutostart(paths, autostart))
  const previous = prior.current && prior.current !== VERSION ? prior.current : prior.previous ?? null
  writeJsonAtomic(manifestFile(paths), {current: VERSION, previous, db_schema: SCHEMA_VERSION, node: process.execPath, installed_at: new Date().toISOString(),
    history: [...(prior.history || []), {version: VERSION, db_schema: SCHEMA_VERSION, at: new Date().toISOString()}].slice(-20)})
  writeJsonAtomic(paths.discovery, discovery(paths, loadConfig(paths)))
  steps.push('discovery ' + paths.discovery)
  if (start) {
    const r = await startCurrent(paths)
    steps.push(r.running ? 'daemon running' : 'daemon NOT running: ' + (r.note ?? ''))
  }
  // Enrollment keepers are never created here: each is an explicit per-repository opt-in (mr keeper autostart --root <repo> --apply).
  return {installed: VERSION, previous, steps, keepers: 'none added (opt-in per repository: mr keeper autostart --root <repo> --apply)'}
}

// Start the daemon from the installed copy (not from the source checkout).
async function startCurrent(paths) {
  const entry = join(paths.current, 'mr.mjs')
  if (await ping(paths)) return {running: true}
  const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', entry, 'daemon', 'start'], {encoding: 'utf8', windowsHide: true, env: process.env, timeout: 30000})
  return JSON.parse(out)
}

async function uninstallLocked(paths) {
  const steps = []
  const {pathKey, within} = await import('./identity.mjs')
  for (const keep of [paths.data, paths.config]) if (within(keep, paths.app) || within(paths.app, keep))
    return {uninstalled: false, note: 'refusing: data or configuration overlaps the application folder (' + keep + ')'}
  void pathKey
  if (await ping(paths)) { await stopDaemon(paths); steps.push('daemon stopped') }
  setAutostart(paths, false); steps.push('autostart removed')
  removeFromPath(paths); steps.push('PATH entry removed')
  removeCurrent(paths)
  rmSync(paths.app, {recursive: true, force: true}); steps.push('application removed')
  for (const f of [paths.discovery, paths.daemonFile]) rmSync(f, {force: true})
  rmSync(paths.cache, {recursive: true, force: true}); steps.push('discovery and cache removed')
  return {uninstalled: true, steps, kept: {configuration_and_credentials: paths.config, operational_data: paths.data},
    note: 'Configuration, credentials and operational data were kept. Delete them manually only if you intend to discard them.'}
}

async function rollbackLocked(paths) {
  const m = readJson(manifestFile(paths))
  if (!m?.previous || !existsSync(join(paths.versions, m.previous))) return {rolled_back: false, note: 'no previous installed version available'}
  const prevEntry = m.history.findLast(h => h.version === m.previous)
  if (await ping(paths)) await stopDaemon(paths)
  let restored = null
  if (prevEntry && prevEntry.db_schema < m.db_schema) {
    const {backup} = await import('./store.mjs')
    backup(paths, null, 'pre-rollback')   // VACUUM INTO: includes committed WAL pages
    const candidates = readdirSync(paths.backups).filter(f => f.endsWith(`-pre-v${m.db_schema}.sqlite`)).sort()
    if (!candidates.length) { await startCurrent(paths); return {rolled_back: false, note: 'schema downgrade needs a pre-migration backup and none was found; daemon restarted'} }
    copyFileSync(join(paths.backups, candidates.at(-1)), paths.db)
    for (const x of ['-wal', '-shm']) rmSync(paths.db + x, {force: true})
    restored = candidates.at(-1)
  }
  pointCurrent(paths, m.previous)
  writeJsonAtomic(manifestFile(paths), {...m, current: m.previous, previous: m.current, db_schema: prevEntry?.db_schema ?? m.db_schema, rolled_back_at: new Date().toISOString()})
  const r = await startCurrent(paths)
  return {rolled_back: true, current: m.previous, restored_backup: restored, daemon: r.running ? 'running' : 'not running'}
}

export async function verify(paths) {
  const checks = []
  const add = (name, ok, detail = '') => checks.push({check: name, ok: !!ok, detail})
  const [maj, min] = process.versions.node.split('.').map(Number)
  add('node >= 22.13 with node:sqlite', maj > 22 || (maj === 22 && min >= 13), process.version)
  const m = readJson(manifestFile(paths))
  add('install manifest', m?.current, m?.current ?? 'missing')
  add('current version files', existsSync(join(paths.current, 'mr.mjs')), paths.current)
  add('cli aliases', (win ? ['mr.cmd', 'mrmanager.cmd'] : ['mr', 'mrmanager']).every(f => existsSync(join(paths.bin, f))), paths.bin)
  const d = readJson(paths.discovery)
  add('discovery file', d?.version && d?.protocol, paths.discovery)
  add('discovery has no secrets', d && !/[a-f0-9]{64}/.test(JSON.stringify(d)))
  add('configuration', existsSync(paths.configFile), paths.configFile)
  let creds = false
  try { creds = ['owner', 'enroll'].every(n => /^[a-f0-9]{64}$/.test(readSecret(paths, n) ?? '')) } catch {}
  add('protected credentials readable', creds)
  const v = await ping(paths, 3000)
  add('daemon reachable', v, v ? `v${v.version} protocol ${v.protocol}` : 'not running')
  add('daemon version matches install', v && m && v.version === m.current, v?.version ?? '')
  const notes = []
  if (v) {
    const livePort = discoveryPort(paths), cfgPort = loadConfig(paths).port
    if (livePort && livePort !== cfgPort) { add('daemon port', true, `FALLBACK port ${livePort}: configured port ${cfgPort} could not be bound (excluded range or in use); clients follow discovery`); notes.push(`daemon is running on fallback port ${livePort}, not the configured ${cfgPort}`) }
    try { const h = await call(paths, 'health', {}, {token: tokenFor(paths, 'health', null)}); add('authenticated health', h.ok, 'storage ' + h.storage) }
    catch (e) { add('authenticated health', false, e.code) }
    // Strict-tier consistency (owner config): a strict project that is public or has remote enabled should be impossible; report it as a finding. Older daemons lack the op: skip.
    try { const t = await call(paths, 'classification_tiers', {}, {token: tokenFor(paths, 'classification_tiers', null)}); add('classification tiers consistent', !t.findings.length, t.findings.length ? t.findings.map(f => f.project + ':' + f.finding).join(', ') : `strict ${t.configured.strict}, elevated ${t.configured.elevated}`)
      // A pattern matching no registered project may be pre-registration, so this never fails verify, but it is loud: that project would resolve to standard.
      const ph = t.pattern_health
      if (ph?.unmatched_count) { add('classification tier patterns match registered projects', true, `WARNING: ${ph.unmatched_count} pattern(s) match no registered project: ${ph.unmatched.map(u => u.tier + ':' + u.pattern).join(', ')}`); notes.push(ph.warning) }
    } catch {}
  }
  if (live(paths)) {
    add('autostart registered', readAutostart(), readAutostart() ?? 'missing')
    let onPath = false
    try { onPath = ps(`[Environment]::GetEnvironmentVariable('Path','User')`).split(';').includes(paths.bin) } catch {}
    add('aliases on user PATH (new terminals)', onPath)
  }
  if (livePosix(paths)) add('cli shim on disk', existsSync(join(xdgHere().binHome, 'mr')), xdgHere().binHome)
  add('data separate from application', win ? !paths.data.toLowerCase().startsWith(paths.app.toLowerCase()) : !paths.data.startsWith(paths.app), paths.data)
  return {ok: checks.every(c => c.ok), version: VERSION, checks, ...(notes.length ? {notes} : {})}
}

async function repairLocked(paths, {source = SOURCE} = {}) {
  const steps = []
  ensureDirs(paths); ensureConfig(paths); steps.push('directories, configuration, credentials')
  const m = readJson(manifestFile(paths))
  // An interrupted upgrade can leave the running version's folder half-copied: restore it from the source this build runs from.
  if (m?.current === VERSION && source !== join(paths.versions, VERSION) && !existsSync(join(paths.versions, VERSION, 'mr.mjs')) && existsSync(join(source, 'mr.mjs'))) {
    copyVersion(paths, source); steps.push('restored version folder ' + VERSION)
  }
  if (m?.current && existsSync(join(paths.versions, m.current))) { pointCurrent(paths, m.current); steps.push('current -> ' + m.current) }
  writeShims(paths); steps.push('aliases')
  steps.push('PATH ' + addToPath(paths))
  steps.push('autostart ' + setAutostart(paths, true))
  const running = await ping(paths)
  if (running && running.version !== m?.current) { await stopDaemon(paths); steps.push('stopped mismatched daemon') }
  if (!(running && running.version === m?.current)) writeJsonAtomic(paths.discovery, discovery(paths, loadConfig(paths)))   // a live daemon owns discovery (it may be on a fallback port)
  let r = {running: false}
  try { r = await startCurrent(paths) } catch (e) { steps.push('daemon start failed: ' + String(e.message).split('\n')[0]) }
  steps.push(r.running ? 'daemon running' : 'daemon not running')
  return {repaired: true, steps, verify: await verify(paths)}
}
export {readAutostart, migrateDb, knownDesktop}

// Mutating install operations are serialised per install root (see installlock.mjs): concurrent upgrades queue instead of corrupting each other.
const locked = fn => (paths, ...a) => withInstallLock(join(paths.state, 'install.lock'), () => fn(paths, ...a))
export const install = locked(installLocked)
export const uninstall = locked(uninstallLocked)
export const rollback = locked(rollbackLocked)
export const repair = locked(repairLocked)
