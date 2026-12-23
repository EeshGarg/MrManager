// One coordinated collector per provider pool, owned by the daemon. Adapters never send model requests
// and never hand credentials to agents. Claude reuses the owner's existing monitor (cache file plus the
// optional trusted reader script); Codex reads rate_limits that Codex itself logs locally.
import {execFile} from 'node:child_process'
import {existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {snapshot} from '../monitor.mjs'

const BACKOFF_MAX = 1800

export function claudeAdapter(cfg = {}, home = homedir()) {
  const file = cfg.cache || join(home, '.claude', 'state', 'usage.json')
  let prev = {}, running = false, lastRun = -Infinity, failures = 0, status = cfg.reader ? 'idle' : 'cache-only', note = null
  const read = now => {
    let input = null
    try { input = JSON.parse(readFileSync(file, 'utf8')) } catch { note = existsSync(file) ? 'malformed cache' : 'no cache file' }
    prev = snapshot(input, now, prev)
    return {...prev, provider: 'claude', status, note, source: 'provider-reported via local monitor cache', updated_at: input?.updated_at ?? null}
  }
  // force=true is an agent refresh (reader enforces its own 60 s floor); scheduled calls rely on the reader's 5 min TTL.
  function collect(force, onDone) {
    if (!cfg.reader || running) return false
    const wait = failures ? Math.min(BACKOFF_MAX, 60 * 2 ** failures) : 60
    if ((performance.now() - lastRun) / 1000 < (force ? 60 : wait)) return false
    lastRun = performance.now(); running = true; status = 'refreshing'
    execFile(process.execPath, [cfg.reader, '--json', ...(force ? ['--refresh'] : [])], {timeout: 20000, windowsHide: true}, (err, out) => {
      running = false
      let n = null
      try { n = JSON.parse(out).note } catch { n = 'unreadable reader output' }
      if (err || n) { failures = Math.min(failures + 1, 6); status = 'degraded'; note = err ? 'reader failed' : n } else { failures = 0; status = 'completed'; note = null }
      onDone?.()
    })
    return true
  }
  return {pool: 'claude', read, collect}
}

function newestCodexLogs(dir, days = 3) {
  const out = []
  for (let d = 0; d < days; d++) {
    const t = new Date(Date.now() - d * 86400000)
    const p = join(dir, String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0'))
    try { for (const f of readdirSync(p)) if (f.endsWith('.jsonl')) out.push(join(p, f)) } catch {}
  }
  return out.map(f => [f, statSync(f).mtimeMs]).sort((a, b) => b[1] - a[1]).map(x => x[0])
}
function tail(file, bytes = 524288) {
  const size = statSync(file).size, fd = openSync(file, 'r')
  try { const b = Buffer.alloc(Math.min(bytes, size)); readSync(fd, b, 0, b.length, size - b.length); return b.toString('utf8') } finally { closeSync(fd) }
}
export function parseCodexLine(line) {
  const o = JSON.parse(line)
  const rl = o?.payload?.rate_limits
  if (!rl) return null
  const at = Math.floor(Date.parse(o.timestamp) / 1000)
  const w = x => x && Number.isFinite(x.used_percent) ? {used_percentage: x.used_percent, resets_at: x.resets_at, captured_at: at, window_minutes: x.window_minutes} : undefined
  const windows = {}
  for (const x of [rl.primary, rl.secondary]) {
    if (x?.window_minutes === 300) windows.five_hour = w(x)
    else if (x?.window_minutes === 10080) windows.seven_day = w(x)
  }
  return {updated_at: at, windows, plan: rl.plan_type ?? null}
}
export function codexAdapter(cfg = {}, home = homedir()) {
  const dir = cfg.sessions || join(process.env.CODEX_HOME || join(home, '.codex'), 'sessions')
  let prev = {}, note = null
  const read = now => {
    let input = null
    for (const f of newestCodexLogs(dir).slice(0, 5)) {
      const lines = tail(f).split('\n').filter(l => l.includes('"rate_limits"'))
      for (let i = lines.length - 1; i >= 0 && !input; i--) try { input = parseCodexLine(lines[i]) } catch {}
      if (input) break
    }
    note = input ? null : 'no recent Codex rate_limits event'
    prev = snapshot(input, now, prev)
    return {...prev, provider: 'codex', status: 'log-reader', note, source: 'provider-reported via Codex session log', updated_at: input?.updated_at ?? null}
  }
  return {pool: 'codex', read, collect: () => false}
}
