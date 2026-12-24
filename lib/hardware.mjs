// Hardware snapshot: CPU and memory from node:os, AC/battery state from one async PowerShell probe on Windows (sysfs and /proc/meminfo on Linux).
// sample() is synchronous and cached for ttlSeconds. The only child process is the battery probe, started at most
// once per ttl and backed off after failures. Nothing here throws; problems are reported in snapshot.errors.
import {execFile} from 'node:child_process'
import {readMeminfo, readPowerSupplies, parsePowerSupplies} from './linuxprobe.mjs'
import {cpus as osCpus, totalmem as osTotalmem, freemem as osFreemem} from 'node:os'

const BACKOFF_MAX = 600
const PROBE_TIMEOUT = 5000
const PS_CMD = 'Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus | ConvertTo-Json -Compress'
// BatteryStatus 2 is AC (per spec). 1, 4, 5 are discharging on battery. 3, 6-9 and 11 are mains-connected (charging or full).
const ON_BATTERY = new Set([1, 4, 5])
const ON_AC = new Set([2, 3, 6, 7, 8, 9, 11])
const NO_POWER = {on_battery: null, battery_pct: null, power_source: 'unknown'}

const short = e => String(e?.message ?? e).slice(0, 120)

function defaultRun() {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_CMD], {timeout: PROBE_TIMEOUT, windowsHide: true},
      (err, out) => err ? reject(err) : resolve(out))
  })
}

// Empty output or null means no battery (desktop), which is AC power. Throws on malformed JSON.
export function parseBattery(text) {
  const t = String(text ?? '').trim()
  const desktop = {on_battery: false, power_source: 'ac', battery_pct: null}
  if (!t) return desktop
  const o = JSON.parse(t)
  if (o !== null && typeof o !== 'object') throw new Error('unexpected power json')
  const b = (Array.isArray(o) ? o : [o]).find(x => x && typeof x === 'object')
  if (!b) return desktop
  const c = b.EstimatedChargeRemaining
  const battery_pct = Number.isFinite(c) && c >= 0 && c <= 100 ? c : null
  if (ON_BATTERY.has(b.BatteryStatus)) return {on_battery: true, power_source: 'battery', battery_pct}
  if (ON_AC.has(b.BatteryStatus)) return {on_battery: false, power_source: 'ac', battery_pct}
  return {on_battery: null, power_source: 'unknown', battery_pct}
}

export function hardwareSampler({ttlSeconds = 30, run = defaultRun, platform = process.platform,
  cpus = osCpus, totalmem = osTotalmem, freemem = osFreemem, meminfo = readMeminfo, supplies = readPowerSupplies} = {}) {
  const isLinux = platform === 'linux'
  const ttl = Math.max(1, Number(ttlSeconds) || 30)
  const isWin = platform === 'win32'
  let base = null, baseAt = -Infinity, prevCpu = null, cpuErr = null
  let linuxPower = null, power = {...NO_POWER}, powerErr = null, inFlight = false, nextAt = -Infinity, failures = 0

  function readCpu() {
    try {
      const list = cpus() ?? []
      let idle = 0, total = 0
      for (const c of list) { const t = c.times; idle += t.idle; total += t.user + t.nice + t.sys + t.idle + t.irq }
      cpuErr = null
      return {count: list.length, idle, total}
    } catch (e) {
      cpuErr = 'cpu read failed: ' + short(e)
      return {count: 0, idle: 0, total: 0}
    }
  }
  // Utilisation over the interval since the previous measurement. The first measurement has no baseline, so null.
  function cpuLoad(cur) {
    const prev = prevCpu
    prevCpu = cur
    if (!prev) return null
    const dt = cur.total - prev.total, di = cur.idle - prev.idle
    return dt > 0 ? Math.min(1, Math.max(0, 1 - di / dt)) : null
  }
  function measure(now) {
    const cur = readCpu()
    let mem_total_bytes = totalmem(), mem_free_bytes = freemem()
    if (isLinux) { const m = meminfo(); if (m) { mem_total_bytes = m.total; mem_free_bytes = m.available } }   // MemAvailable, not MemFree
    let lp = null
    if (isLinux) { try { lp = parsePowerSupplies(supplies()) } catch { lp = null } }
    linuxPower = lp
    base = {
      at: now, cpu_count: cur.count, cpu_load: cpuLoad(cur), mem_total_bytes, mem_free_bytes,
      mem_free_ratio: mem_total_bytes > 0 ? mem_free_bytes / mem_total_bytes : null,
    }
    baseAt = now
  }
  // One probe, never a loop. On failure the next allowed start doubles the interval, capped at 10 min.
  async function probe(now) {
    inFlight = true
    try {
      power = parseBattery(await run())
      powerErr = null
      failures = 0
      nextAt = now + ttl
    } catch (e) {
      failures++
      power = {...NO_POWER}
      powerErr = 'power probe failed: ' + short(e)
      nextAt = now + Math.max(ttl, Math.min(BACKOFF_MAX, ttl * 2 ** failures))
    } finally {
      inFlight = false
    }
  }

  function sample(nowSeconds) {
    const now = Number.isFinite(nowSeconds) ? nowSeconds : Date.now() / 1000
    try {
      if (!base || now < baseAt || now - baseAt >= ttl) measure(now)
      // A backwards clock step must not park the probe behind a far-future deadline.
      if (nextAt > now + BACKOFF_MAX) nextAt = now
      if (isWin && !inFlight && now >= nextAt) probe(now)
      const p = isWin ? power : linuxPower ?? NO_POWER
      const errors = [cpuErr, isWin ? powerErr : null].filter(Boolean)
      return {
        at: base.at, cpu_count: base.cpu_count, cpu_load: base.cpu_load, mem_total_bytes: base.mem_total_bytes,
        mem_free_bytes: base.mem_free_bytes, mem_free_ratio: base.mem_free_ratio, on_battery: p.on_battery,
        battery_pct: p.battery_pct, power_source: p.power_source, source: 'measured', errors,
      }
    } catch (e) {
      return {
        at: now, cpu_count: 0, cpu_load: null, mem_total_bytes: null, mem_free_bytes: null,
        mem_free_ratio: null, on_battery: null, battery_pct: null, power_source: 'unknown', source: 'measured',
        errors: ['sample failed: ' + short(e)],
      }
    }
  }
  return {sample}
}
