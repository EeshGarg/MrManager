// Linux hardware probes: /proc/meminfo and /sys/class/power_supply. Parsers are pure; readers take an injectable fs.
import {readFileSync, readdirSync} from 'node:fs'

// Returns {total, available, free} in bytes, or null when MemTotal is missing. MemAvailable (kernel >= 3.14) is the honest
// "can be used without swapping" figure; older kernels fall back to MemFree + Buffers + Cached.
export function parseMeminfo(text) {
  const kb = {}
  for (const line of String(text ?? '').split('\n')) {
    const m = /^(\w+(?:\([^)]*\))?):\s+(\d+)\s*(kB)?\s*$/.exec(line.trim())
    if (m) kb[m[1]] = Number(m[2]) * (m[3] ? 1024 : 1)
  }
  if (!Number.isFinite(kb.MemTotal) || kb.MemTotal <= 0) return null
  const free = kb.MemFree ?? 0
  const available = Number.isFinite(kb.MemAvailable) ? kb.MemAvailable : free + (kb.Buffers ?? 0) + (kb.Cached ?? 0)
  return {total: kb.MemTotal, available: Math.min(available, kb.MemTotal), free}
}

export function readMeminfo({read = readFileSync} = {}) {
  try { return parseMeminfo(read('/proc/meminfo', 'utf8')) } catch { return null }
}

// supplies: [{type, status, capacity, online}] with the string values of the sysfs files (any may be undefined).
// No Battery supply is a desktop (AC). Mains `online` = 1 or a battery status other than Discharging means AC.
export function parsePowerSupplies(supplies) {
  const list = Array.isArray(supplies) ? supplies : []
  const bat = list.find(s => String(s?.type ?? '').trim() === 'Battery')
  const desktop = {on_battery: false, power_source: 'ac', battery_pct: null}
  if (!bat) return desktop
  const cap = Number(String(bat.capacity ?? '').trim())
  const battery_pct = String(bat.capacity ?? '').trim() !== '' && Number.isFinite(cap) && cap >= 0 && cap <= 100 ? cap : null
  const status = String(bat.status ?? '').trim()
  if (status === 'Discharging') return {on_battery: true, power_source: 'battery', battery_pct}
  if (['Charging', 'Full', 'Not charging'].includes(status)) return {on_battery: false, power_source: 'ac', battery_pct}
  const mains = list.find(s => /^(Mains|USB)/.test(String(s?.type ?? '').trim()) && String(s.online ?? '').trim() === '1')
  if (mains) return {on_battery: false, power_source: 'ac', battery_pct}
  return {on_battery: null, power_source: 'unknown', battery_pct}
}

export function readPowerSupplies({dir = '/sys/class/power_supply', ls = readdirSync, read = readFileSync} = {}) {
  const rd = (n, f) => { try { return String(read(`${dir}/${n}/${f}`, 'utf8')).trim() } catch { return undefined } }
  let names = []
  try { names = ls(dir) } catch { return [] }
  return names.map(n => ({type: rd(n, 'type'), status: rd(n, 'status'), capacity: rd(n, 'capacity'), online: rd(n, 'online')}))
}
