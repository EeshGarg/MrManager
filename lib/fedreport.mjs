// The hourly report of one member: CPU, RAM, disk, network, work, errors and recovery actions since its previous report.
// It is the body of the existing `portfolio/hourly` report, so no ledger rule changes: members of any version store and show it, and the ledger
// keeps the newest 240 of them. Errors carry codes only, never messages or paths: a message can contain a host name or an address.
import {execFile} from 'node:child_process'
import {readFile, stat, statfs} from 'node:fs/promises'
import {promisify} from 'node:util'
import {CLASSES} from './fedledger.mjs'

const exec = promisify(execFile), pct = x => x == null ? null : Math.round(x * 100), GIB = 2 ** 30
export const MAX_REPORT = 4096   // the ledger refuses a longer body
const ERRORS = ['executor_error', 'work_error', 'timer_error', 'reconcile_refused', 'peer_down', 'tunnel_down', 'tunnel_stuck', 'message_unanswered', 'follower_lost_entries']
const RECOVERY = {started: 'member_started', peer_reconnected: 'peer_reconnected', orphan_released: 'orphan_released', message_reminder: 'message_reminder'}

// Counters since the last report. They are saved every minute, so a restart does not lose the hour (a crash loses at most its last minute).
// slots: the hours already reported, as many as the ledger keeps. ran: time the member ran since the last report, measured without the clock.
export const newTally = (from, slots = null, net = null) => ({slots: slots ?? [], ran: 0, from, net, n: 0, cpu: 0, cpu_max: null, ram_max: null, completed: 0, errors: {}, last: [], recovery: {}})
const add = (o, k) => { o[k] = (o[k] ?? 0) + 1 }
// A report replaces the one its member wrote for the same hour. So after a restart, or when the clock was set back or forth, an hour already
// reported is not written again by an almost empty report: its counters wait for the next hour. A clock that ran ahead for days has also used up
// the hours to come. To keep that from silencing the member for as long, such an hour is replaced after all once REPLACE_MS of work is waiting.
export const KEEP_SLOTS = 240, REPLACE_MS = 3 * 3600000
export const due = (y, slot) => !y.slots.includes(slot) || y.ran >= REPLACE_MS
export const nextTally = (y, now, slot, net) => newTally(now, [...y.slots.filter(s => s !== slot), slot].slice(-KEEP_SLOTS), net)
export function sample(y, {cpu, ram, ms = 0, now = y.from}) {
  y.ran += ms
  if (y.from > now) y.from = now   // the clock was set back
  if (cpu != null) { y.n++; y.cpu += cpu; y.cpu_max = Math.max(y.cpu_max ?? 0, cpu) }
  y.ram_max = Math.max(y.ram_max ?? 0, ram)
}
// Every log line of the member passes here once.
export function count(y, at, event, d = {}) {
  const fail = k => {
    add(y.errors, k)
    const code = /^[A-Z][A-Z0-9_]{1,39}$/.test(d.code ?? '') ? d.code : null
    y.last = [...y.last, {at, error: k, ...(code ? {code} : {}), ...(d.peer ? {peer: d.peer} : {}), ...(d.task ? {task: d.task} : {})}].slice(-5)
  }
  if (event === 'task_ended') { if (d.why) add(y.recovery, 'task_stopped_' + d.why); else if (d.success) y.completed++; else fail('task_failed') }
  else if (event === 'scheduler') {
    if (d.scheduler && d.scheduler !== d.before) add(y.recovery, 'scheduler_found')
    else if (!d.scheduler && d.before) fail('scheduler_lost')
  } else if (ERRORS.includes(event)) fail(event)
  else if (Object.hasOwn(RECOVERY, event)) add(y.recovery, RECOVERY[event])
}

// Free space of the volume with the member's data and of each volume with a root, once per volume. A volume that does not answer is reported
// as unknown and not asked again while that request is still open: each open request occupies one of the few threads Node uses for files.
const open = new Set()
export async function disks(dir, roots = {}, wait = 5000) {
  const out = [], seen = new Set()
  for (const [name, path] of [['data', dir], ...Object.entries(roots).filter(([, r]) => CLASSES.includes(r?.cls)).map(([a, r]) => [a, r.path])].slice(0, 12)) {
    let v = null, timer
    if (!open.has(path)) {
      open.add(path)
      const ask = Promise.all([stat(path), statfs(path)]).catch(() => null).finally(() => open.delete(path))
      v = await Promise.race([ask, new Promise(r => { timer = setTimeout(r, wait, null) })]); clearTimeout(timer)
    }
    if (v && seen.has(v[0].dev)) continue
    if (v) seen.add(v[0].dev)
    out.push({name: name.slice(0, 32), free_gib: v ? Math.round(v[1].bavail * v[1].bsize / GIB) : null, total_gib: v ? Math.round(v[1].blocks * v[1].bsize / GIB) : null})
  }
  return out.slice(0, 8)
}

// Bytes received and sent by the network adapters since they came up. Virtual adapters are left out: they would count the same traffic twice.
export function parseNetDev(text) {
  const t = {rx: 0, tx: 0}
  for (const l of text.split('\n')) { const m = l.match(/^\s*([^:\s]+):\s*(.+)$/); if (!m || /^(lo|veth|docker|br|virbr|tun|tap|wg|bond|dummy)/.test(m[1])) continue; const f = m[2].trim().split(/\s+/).map(Number); t.rx += f[0]; t.tx += f[8] }
  return t
}
const PS_NET = `$r=0;$t=0;foreach($n in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()){if('Loopback','Tunnel' -contains [string]$n.NetworkInterfaceType -or $n.Description -match 'virtual|hyper-v|vpn|\\btap\\b|wireguard|wintun'){continue};$s=$n.GetIPStatistics();$r+=$s.BytesReceived;$t+=$s.BytesSent};"$r $t"`
export async function netTotals() {
  try {
    if (process.platform === 'linux') return parseNetDev(await readFile('/proc/net/dev', 'utf8'))
    if (process.platform !== 'win32') return null
    const m = (await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_NET], {windowsHide: true, timeout: 20000})).stdout.trim().match(/^(\d+) (\d+)$/)
    return m ? {rx: Number(m[1]), tx: Number(m[2])} : null
  } catch { return null }
}
// After a restart of the machine or adapter the counter starts again: what it shows now is then the least that was transferred.
const since = (now, was) => now == null || was == null ? null : Math.round((now >= was ? now - was : now) / 2 ** 20)

// base: the fields earlier versions already sent; they keep their names. The lists are dropped if the body would be too long for the ledger.
export function build(base, y, {now, version, capacity: c, disks: d, net, peers, active, pending}) {
  const body = {...base, version, from: new Date(y.from).toISOString(), minutes: Math.max(0, Math.round((now - y.from) / 60000)),
    cpu: {now_pct: pct(c.cpu_load), avg_pct: y.n ? pct(y.cpu / y.n) : null, peak_pct: pct(y.cpu_max), logical: c.cpu_logical},
    ram: {total_mib: c.mem_total, used_pct: pct(1 - c.mem_free / c.mem_total), peak_pct: pct(y.ram_max)},
    disks: d, net: {rx_mib: since(net?.rx, y.net?.rx), tx_mib: since(net?.tx, y.net?.tx), peers_up: peers.filter(Boolean).length, peers: peers.length},
    active: active.slice(0, 5), completed: y.completed, pending, errors: y.errors, last_errors: y.last, recovery: y.recovery}
  for (const k of ['active', 'last_errors', 'disks']) if (JSON.stringify(body).length > MAX_REPORT) { body[k] = []; body.shortened = true }
  return body
}