// Canonical installation paths. Windows known folders are resolved at runtime, never hardcoded.
// MR_ROOT places every path under one sandbox folder (tests, accelerated simulations).
import {homedir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'

export const VERSION = '0.16.3'
export const PROTOCOL = '1'
export const SCHEMA_VERSION = 12
export const DEFAULT_PORT = 48740

export function knownDesktop() {
  if (process.platform !== 'win32') return join(homedir(), 'Desktop')
  // Shell known folder (honours OneDrive / folder redirection), not %USERPROFILE%\Desktop.
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Environment]::GetFolderPath("Desktop")'], {encoding: 'utf8', windowsHide: true, timeout: 20000}).trim()
}

export function resolvePaths(env = process.env) {
  let p
  if (env.MR_ROOT) {
    const r = env.MR_ROOT
    p = {app: join(r, 'app'), config: join(r, 'config'), state: join(r, 'state'), data: join(r, 'data'), sandbox: true}
  } else if (process.platform === 'win32') {
    const local = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    const roaming = env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    p = {app: join(local, 'Programs', 'MrManager'), config: join(roaming, 'MrManager'), state: join(local, 'MrManager'), data: null, sandbox: false}
  } else {
    const h = homedir()
    p = {app: join(env.XDG_DATA_HOME || join(h, '.local', 'share'), 'mrmanager', 'app'),
      config: join(env.XDG_CONFIG_HOME || join(h, '.config'), 'mrmanager'),
      state: join(env.XDG_STATE_HOME || join(h, '.local', 'state'), 'mrmanager'), data: null, sandbox: false}
  }
  if (!p.data) {
    try { p.data = JSON.parse(readFileSync(join(p.config, 'paths.json'), 'utf8')).data } catch {}
  }
  if (!p.data) p.data = join(knownDesktop(), 'projects', 'MrManager data')
  return {
    ...p,
    cache: join(p.state, 'Cache'),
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
