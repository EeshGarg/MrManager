// Canonical installation paths. Windows known folders are resolved at runtime, never hardcoded.
// MR_ROOT places every path under one sandbox folder (tests, accelerated simulations).
import {homedir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {posixLayout} from './xdg.mjs'

export const VERSION = '0.18.0'
export const PROTOCOL = '1'
export const SCHEMA_VERSION = 12
export const DEFAULT_PORT = 48740

export function knownDesktop() {
  if (process.platform !== 'win32') return join(homedir(), 'Desktop')
  // Shell known folder (honours OneDrive / folder redirection), not %USERPROFILE%\Desktop.
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Environment]::GetFolderPath("Desktop")'], {encoding: 'utf8', windowsHide: true, timeout: 20000}).trim()
}

export function resolvePaths(env = process.env, {platform = process.platform, home = homedir()} = {}) {
  let p, xdgCache = null, xdgData = null
  if (env.MR_ROOT) {
    const r = env.MR_ROOT
    p = {app: join(r, 'app'), config: join(r, 'config'), state: join(r, 'state'), data: join(r, 'data'), sandbox: true}
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    const roaming = env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    p = {app: join(local, 'Programs', 'MrManager'), config: join(roaming, 'MrManager'), state: join(local, 'MrManager'), data: null, sandbox: false}
  } else {
    const x = posixLayout({env, home, platform})
    p = {app: x.app, config: x.config, state: x.state, data: null, sandbox: false}
    xdgCache = x.cache; xdgData = x.data
  }
  if (!p.data) {
    try { p.data = JSON.parse(readFileSync(join(p.config, 'paths.json'), 'utf8')).data } catch {}
  }
  // Linux/XDG: operational data lives under $XDG_DATA_HOME, not on a Desktop folder. Windows keeps its Desktop location.
  if (!p.data) p.data = xdgData ?? join(knownDesktop(), 'projects', 'MrManager data')
  return {
    ...p,
    cache: xdgCache ?? join(p.state, 'Cache'),
    logs: join(p.state, 'logs'),
    discovery: join(p.state, 'discovery.json'),
    daemonFile: join(p.state, 'daemon.json'),
    credentials: join(p.config, 'credentials'),
    configFile: join(p.config, 'config.json'),
    authFile: join(p.config, 'auth.json'),
    pathsFile: join(p.config, 'paths.json'),
    db: join(p.data, 'manager.sqlite'),
    backups: join(p.data, 'backups'),
    transcripts: join(p.data, 'councils'),
    checkpoints: join(p.data, 'checkpoints'),
    exports: join(p.data, 'exports'),
    bin: join(p.app, 'bin'),
    current: join(p.app, 'current'),
    versions: join(p.app, 'versions'),
  }
}
