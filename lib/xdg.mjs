// XDG Base Directory resolution, pure (env, home and platform are arguments). The XDG spec says a relative or empty
// value must be ignored, so only absolute values are honoured; anything else falls back to the standard default.
import {posix, win32} from 'node:path'

const abs = (v, platform) => typeof v === 'string' && v !== '' && (platform === 'win32' ? win32 : posix).isAbsolute(v) ? v : null

export function xdgDirs({env = process.env, home, platform = process.platform} = {}) {
  const j = (platform === 'win32' ? win32 : posix).join
  const h = home || env.HOME
  if (!h) throw new Error('home directory unknown')
  const pick = (name, fallback) => abs(env[name], platform) ?? j(h, ...fallback)
  return {
    dataHome: pick('XDG_DATA_HOME', ['.local', 'share']),
    stateHome: pick('XDG_STATE_HOME', ['.local', 'state']),
    configHome: pick('XDG_CONFIG_HOME', ['.config']),
    cacheHome: pick('XDG_CACHE_HOME', ['.cache']),
    // ~/.local/bin is the conventional per-user executable directory (not an XDG variable, but on most distro PATHs).
    binHome: j(h, '.local', 'bin'),
  }
}

// Application layout for a non-Windows host: {app, config, state, cache, data}.
export function posixLayout(opts = {}) {
  const x = xdgDirs(opts), j = posix.join
  return {app: j(x.dataHome, 'mrmanager', 'app'), config: j(x.configHome, 'mrmanager'), state: j(x.stateHome, 'mrmanager'),
    cache: j(x.cacheHome, 'mrmanager'), data: j(x.dataHome, 'mrmanager', 'data'), binHome: x.binHome, systemdUser: j(x.configHome, 'systemd', 'user')}
}
