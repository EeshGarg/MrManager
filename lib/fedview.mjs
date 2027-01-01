// `mr fed board` and `mr fed doctor`: what the federation looks like from this machine, in plain words. Read-only: they ask the local member for its
// status and read files and Windows settings. They send no command to the ledger and mark no message as read. See docs/FEDERATION.md.
import {execFile} from 'node:child_process'
import {existsSync, readFileSync, realpathSync, statSync, statfsSync} from 'node:fs'
import {dirname, join} from 'node:path'
import os from 'node:os'
import {configFile} from './fednode.mjs'
import {waiting} from './fedmsg.mjs'
import {MIN_FREE_GIB} from './fedjobs.mjs'
import {pendingUpdate} from './fedsync.mjs'

const GiB = 2 ** 30, UNKNOWN = 'unknown'
const two = n => String(n).padStart(2, '0')
const clock = d => [d.getHours(), d.getMinutes(), d.getSeconds()].map(two).join(':')
const when = v => { const d = new Date(v ?? NaN); return Number.isNaN(d.getTime()) ? UNKNOWN : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${clock(d)}` }
// Reasons come from ssh, versions from other machines: one line each, no control characters.
const plain = v => String(v).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`
const memberDown = e => ['E_UNAVAILABLE', 'ECONNREFUSED'].includes(e.code) ? 'not running' : 'not answering (' + (e.code ?? e.message) + ')'

// ---- board ----
// Records and tasks are fetched again only when the ledger has moved: a watch must not make the member send its whole ledger every few seconds.
export async function snapshot(ask, prev = null) {
  const s = await ask({type: 'status'})
  if (prev && prev.s.id === s.id && prev.s.log.commit === s.log.commit) return {...prev, s}
  const [records, tasks] = await Promise.all([ask({type: 'records', kind: 'directive'}), ask({type: 'tasks'})])
  return {s, records, tasks}
}
// Per receiver: messages from anyone that it has not read, and questions it has read but not answered. Messages without receipts cannot be judged.
export function waitingFor({s, records}) {
  const st = {records: Object.fromEntries(records.map(r => [r.type + '/' + r.key, r])), members: s.members, nodes: s.nodes}, out = {}
  for (const from of new Set(records.map(r => r.node))) for (const w of waiting(st, from)) {
    const o = out[w.to] ??= {unread: 0, unanswered: 0}
    if (w.state === 'read') o.unanswered++; else o.unread++
  }
  return out
}
export const COLUMNS = ['who', 'status', 'since', 'version', 'last contact', 'waiting messages', 'running work']
export function boardRows(snap) {
  const {s, tasks} = snap, mail = waitingFor(snap), rows = [], peers = Object.keys(s.peers).sort()
  // This copy of the ledger is current only while the scheduler is in reach.
  const fresh = !!s.scheduler && (s.scheduler === s.id || !!s.peers[s.scheduler]?.connected)
  const role = id => id === s.scheduler ? ', scheduler' : s.members.voters.includes(id) ? ', voter' : s.members.learners.includes(id) ? ', learner' : ', not a member'
  const messages = id => { const m = mail[id]; return m ? [m.unread && m.unread + ' unread', m.unanswered && m.unanswered + ' unanswered'].filter(Boolean).join(', ') : 'none' }
  // Only a member in contact is said to be working. Of another one the ledger shows no more than the tasks it still holds.
  const held = id => { const list = tasks.filter(x => x.state === 'claimed' && x.node === id).map(x => x.kind + (x.operation ? ` (${x.operation})` : '')); return list.length ? 'holds ' + list.join(', ') : UNKNOWN }
  const work = id => {
    const list = tasks.filter(x => x.state === 'claimed' && x.node === id).map(x => x.kind + (x.operation ? ` (${x.operation})` : ''))
    if (id === s.id) for (const r of s.running) if (r.local) list.push('local job' + (r.operation ? ` (${r.operation})` : ''))
    const more = (id === s.id ? s.running.length : s.nodes[id]?.running ?? 0) - list.length   // the member lists only its newest 200 tasks
    if (more > 0) list.push(list.length ? `${more} more` : plural(more, 'job'))
    return list.join(', ') || (id === s.id || s.nodes[id] ? 'none' : UNKNOWN)
  }
  rows.push({who: 'member ' + s.id, status: 'up' + role(s.id) + (s.scheduling ? '' : ', no scheduler'), since: when(s.started), version: s.version, 'last contact': 'this machine', 'waiting messages': messages(s.id), 'running work': work(s.id)})
  for (const id of peers) {
    // "up" needs contact between that member and this one. Every member reports to the scheduler itself, so the scheduler has no other source; elsewhere a
    // report in the ledger shows that the member was heard, never that it is still up. An older member of this machine does not give `reported_after`.
    const p = s.peers[id], n = s.nodes[id], elsewhere = fresh && s.scheduler !== s.id
    // Start and version come from its last report. A member in contact may have restarted or been updated since, when its reports do not arrive here.
    const current = fresh && p.reports_now !== false
    rows.push({who: 'member ' + id, status: (p.connected ? 'up' : elsewhere ? 'no direct link' : 'no contact') + role(id), since: when(!p.connected ? p.down?.since : current ? n?.started : null), version: (!p.connected || current) && n?.version || UNKNOWN,
      'last contact': p.connected ? 'now' : p.reported_after ? `last heard after ${when(p.reported_after)}, by the scheduler` : p.last_contact ? when(p.last_contact) : 'none since start',
      'waiting messages': fresh ? messages(id) : UNKNOWN, 'running work': !fresh ? UNKNOWN : p.connected ? work(id) : held(id)})
  }
  for (const id of peers) {
    const p = s.peers[id]
    rows.push({who: `link ${s.id}-${id}`, status: p.connected ? 'connected' : p.down?.state === 'never_connected' ? 'never connected' : 'down', since: when(p.connected ? p.since : p.down?.since), version: '-',
      'last contact': p.connected ? 'now' : p.last_contact ? when(p.last_contact) : 'none since start', 'waiting messages': '-', 'running work': '-'})
  }
  // Seen by the scheduler only, and kept until its member restarts: it says that a loss was seen, not that the member still lacks the entries.
  for (const a of s.alerts ?? []) rows.push({...Object.fromEntries(COLUMNS.map(c => [c, '-'])), who: 'alert ' + a.peer, status: 'lost ledger entries it had confirmed'})
  return rows
}
// Without a running member nothing is known about the others: say that, never "down".
function blindRows(cfg, e, since) {
  const row = (who, status, at = UNKNOWN) => ({...Object.fromEntries(COLUMNS.map(c => [c, UNKNOWN])), who, status, since: at})
  return [row('member ' + cfg.id, memberDown(e), since), ...[...new Set([...cfg.voters, ...Object.keys(cfg.peers ?? {})])].filter(x => x !== cfg.id).sort().map(x => row('member ' + x, UNKNOWN))]
}
const line = (cells, widths) => cells.map((c, i) => i === cells.length - 1 ? c : c.padEnd(widths[i])).join('  ')
const cellsOf = r => COLUMNS.map(c => plain(r[c]))

export async function board({ask, cfg, watch = false, every = 5000, print = console.log, now = () => new Date(), sleep = ms => new Promise(r => setTimeout(r, ms)), over = () => false}) {
  let snap = null, widths = null, lost = null, shown = new Map()
  for (;;) {
    let rows
    try { snap = await snapshot(ask, snap); rows = boardRows(snap); lost = null } catch (e) { snap = null; lost ??= when(now()); rows = blindRows(cfg, e, watch ? lost : UNKNOWN) }
    const at = watch ? clock(now()) + '  ' : ''
    if (!widths) {
      widths = COLUMNS.map((c, i) => Math.max(c.length, ...rows.map(r => cellsOf(r)[i].length)))
      print((watch ? 'time      ' : '') + line(COLUMNS, widths))
    }
    const next = new Map()
    for (const r of rows) { const cells = cellsOf(r), text = cells.join('\n'); next.set(r.who, text); if (shown.get(r.who) !== text) print(at + line(cells, widths)) }
    // While this member is down its links are not listed; they are not gone.
    for (const [who, text] of shown) if (!next.has(who)) { if (lost) next.set(who, text); else print(at + who.padEnd(widths[0]) + '  removed') }
    shown = next
    if (!watch) { if (rows.some(r => /^(no contact|down|never|not |unknown)|no scheduler|no direct|lost ledger/.test(r.status))) print('\nWhat is wrong and how to fix it: mr fed doctor'); return }
    if (over()) return
    await sleep(every)
  }
}

// ---- doctor ----
const ok = (check, text) => ({check, state: 'ok', text})
const bad = (check, text, fix) => ({check, state: 'problem', text, fix})
const dunno = (check, text) => ({check, state: 'unknown', text})
const RESTART = 'on this machine run: mr fed stop, then mr fed start'

function linkFix(id, p, cfg, skew) {
  const why = p.down?.reason ?? '', ours = (cfg.tunnels ?? []).some(t => t.peer === id), has = re => re.test(why)
  if (!p.trusted) return `run "mr fed key" on ${id}, then here: mr fed trust ${id} <that key> --url http://127.0.0.1:<link port>, and restart this member`
  if (!cfg.peers?.[id]?.url) return `set the link address: mr fed trust ${id} <its key> --url http://127.0.0.1:<link port>, and restart this member`
  if (skew) return `compare the clocks of both machines first (see "clock")`
  if (has(/permission denied/i)) return `${id} refuses this machine's SSH login: its owner must authorize the line that "mr fed tunnel-key" prints here`
  if (has(/host key verification failed/i)) return `the SSH host key of ${id} is unknown or has changed: compare it on ${id} itself, then log in once by hand with ssh`
  if (has(/could not resolve|timed out|no route|unreachable|connection refused/i)) return `${id} does not answer over the network: check that it is on, awake, connected, and that its SSH server runs`
  if (has(/forwarding failed|E_NO_FORWARD/i)) return `SSH works but the link port is taken or not permitted on ${id}: run "mr fed doctor" there; the link retries by itself`
  if (has(/not signed by the expected node/)) return `${id} refuses this machine or has another key: compare "mr fed key" on both with what each trusts, and check that --cluster, --voters and --congress are the same`
  if (has(/ECONNREFUSED/) && !ours) return `the link is opened from ${id}: check that ${id} is on and its member runs (there: mr fed status)`
  return `check that ${id} is on and its member runs (there: mr fed start); the link reconnects by itself`
}

export function linkChecks(s, cfg, clocks) {
  const out = []
  for (const [id, p] of Object.entries(s.peers)) out.push(p.connected ? ok('links', `connected to ${id}`)
    : bad('links', `no link to ${id} since ${when(p.down?.since)}${p.down?.state === 'never_connected' ? ' (when this member started)' : ''}${p.down?.reason ? ': ' + p.down.reason : ''}`, linkFix(id, p, cfg, Math.abs(clocks?.[id]?.ms ?? clocks?.[id]?.unsigned_ms ?? 0) > 300000)))
  if (!s.scheduling) out.push(bad('scheduler', `no scheduler: ${s.quorum.voters_connected} of ${s.members.voters.length} voters are connected here and ${s.quorum.need} are needed. Work for this machine only continues`, 'restore the links to the other voters; a scheduler is then elected by itself'))
  else out.push(ok('scheduler', `${s.scheduler} schedules` + (s.quorum.automatic_failover ? '' : `; with ${plural(s.members.voters.length, 'voter')} nobody takes over if one is lost`)))
  for (const a of s.alerts ?? []) out.push(bad('ledger', `${a.peer} had confirmed the ledger up to entry ${a.match}, but then its copy ended at ${a.last}`, `find out why on ${a.peer}: its data folder was deleted or restored from an older copy, or its disk fails. Its copy is filled again by itself. This stays listed until the member here restarts`))
  return out
}
export function trustChecks(s, cfg, refusals = {}) {
  const out = [], {voters, learners} = s.members
  for (const id of [...voters, ...learners]) if (id !== s.id) {
    if (cfg.peers?.[id]) out.push(ok('trust', `the key of ${id} is trusted here`))
    else out.push(bad('trust', `${id} belongs to the federation but is not trusted here`, `run "mr fed key" on ${id}, then here: mr fed trust ${id} <that key>${voters.includes(id) ? ' --voter' : ''}, and restart this member`))
  }
  for (const id of Object.keys(cfg.peers ?? {})) if (![...voters, ...learners].includes(id)) out.push(bad('trust', `${id} is trusted here but does not belong to the federation`, `to add it, run on the scheduler${s.scheduler ? ` (${s.scheduler})` : ''}: mr fed member add-learner ${id}. Otherwise its owner has left or never joined, and nothing needs it`))
  // The original voters need no flag. For a later one the flag is what lets this machine accept it even with an old member list (Raft.accepts).
  for (const id of voters) if (id !== s.id && cfg.peers?.[id]) {
    if (cfg.voters.includes(id) || cfg.peers[id].voter === true) out.push(ok('voter flags', `${id} is a voter and accepted as one here`))
    else out.push(bad('voter flags', `${id} is a voter but not marked as one here`, `here: mr fed trust ${id} ${cfg.peers[id].key} --voter, and restart this member`))
  }
  for (const id of learners) {
    const r = refusals[id]
    if (id === s.id) out.push(ok('voter flags', 'this member is a learner: it works and receives everything but has no vote'))
    else if (cfg.peers?.[id]?.voter !== true) out.push(ok('voter flags', `${id} is a learner and not marked as a future voter here`))
    else if (!r) out.push(dunno('voter flags', `${id} is marked as a future voter here; whether the other voters accept it could not be asked`))
    else if (r.ok) out.push(ok('voter flags', `${id} is a learner and every voter accepts it: it can be promoted`))
    else out.push(bad('voter flags', `${id} is to become a voter, but not every voter accepts it yet: ${r.refused.join(', ')}`, `on ${r.refused.join(' and ')}: mr fed trust ${id} <its key> --voter, then restart that member; it must also be connected`))
  }
  return out
}

// What is wrong with the command that is to start the member, or null. entry: the installed mr.mjs.
const place = f => { try { f = realpathSync.native(f) } catch {} return f.replaceAll('/', '\\').toLowerCase() }
function fault(command, entry, exists) {
  const found = re => [...command.matchAll(re)].map(m => m[1] ?? m[2]), script = found(/"([^"]*mr\.mjs)"|(\S+mr\.mjs)/gi)[0], node = found(/"([^"]*\.exe)"|(\S+\.exe)/gi).find(x => !/(^|\\)conhost\.exe$/i.test(x))
  if (!script || !/\sfed\s+supervise\s*$/.test(command)) return 'does not start the member'
  if (place(script) !== place(entry)) return `starts ${script} and not the installed member ${entry}`
  return !exists(script) ? `starts ${script}, which is not there` : node && /[\\/]/.test(node) && !exists(node) ? `uses ${node}, which is not there` : null
}
// p: {task, run, chain} from startupProbe. task.command and run: the command lines Windows will start. chain: this member's process, then its parents, as far as this account may see them.
export function startChecks(p, {key, running, entry, exists = existsSync}) {
  if (!p) return [dunno('start', 'how this member starts could not be checked on this system')]
  const out = [], [self, parent, ...above] = p.chain ?? [], names = above.map(x => x.name.toLowerCase())
  if (running && !self) out.push(dunno('start', 'how this member was started is not visible to this account'))
  else if (running) {
    const supervised = parent?.name.toLowerCase() === 'node.exe'
    const how = names.includes('sshd.exe') || parent?.name.toLowerCase() === 'sshd.exe' ? 'over an SSH session, and may end with it' : supervised && names[0] === 'svchost.exe' && self.session === 0 ? 'by the boot task' : supervised && names[0] === 'conhost.exe' ? 'at sign-in'
      : self.session === 0 ? 'in the background, without a signed-in user' : 'in a signed-in session, and ends when that user signs out'
    if (parent && !supervised) out.push(bad('start', `started ${how}. Nothing restarts it after a crash`, RESTART))
    else out.push(ok('start', `started ${how}` + (parent ? '; it is restarted after a crash' : '; what started it has ended or is not visible')))
  }
  const t = p.task, boots = t && typeof t === 'object' && t.enabled && t.boot && [1, 2, 5].includes(t.logon)   // 1 password, 2 S4U, 5 service account: no login needed
  if (t === 'denied') out.push(dunno('comes back', 'a boot task exists, but this account may not read it: check it in an administrator PowerShell with Get-ScheduledTask MrManagerFederation'))
  else if (t === 'failed') out.push(dunno('comes back', 'Windows did not say whether a boot task exists'))
  else if (boots && key === 'dpapi') out.push(bad('comes back', 'the boot task runs before anyone signs in, but the member key opens only after sign-in', 'here: mr fed install (starts at sign-in). To start without sign-in the member needs a machine key: see "A machine nobody logs in to" in docs/FEDERATION.md'))
  else if ((boots || p.run) && typeof (boots ? t.command : p.run) !== 'string') out.push(dunno('comes back', `${boots ? 'the boot task' : 'an entry for the sign-in'} exists, but what it starts could not be read`))
  else if (boots && fault(t.command, entry, exists)) out.push(bad('comes back', `the boot task ${fault(t.command, entry, exists)}`, 'run fed-boot.ps1 once in an administrator PowerShell'))
  // 0x41301 running, 0x41303 not run yet
  else if (boots && ![0, 0x41301, 0x41303].includes(t.result)) out.push(bad('comes back', `the boot task exists, but its last run ended with 0x${(t.result >>> 0).toString(16).toUpperCase()}`, 'see the end of the member log (federation.log); if the task cannot log on, the account needs the right "Log on as a batch job"'))
  else if (boots) out.push(ok('comes back', 'by itself when the computer starts, without a login' + (t.repeats ? ', and a regular check starts it if it has ended' : '') + (t.result === 0x41303 ? '. The task has not run yet, so this is not proved' : '')))
  else if (p.run && fault(p.run, entry, exists)) out.push(bad('comes back', `the entry for the sign-in ${fault(p.run, entry, exists)}`, 'here: mr fed install'))
  else if (p.run && key === 'dpapi-machine') out.push(bad('comes back', 'only when its account signs in, although it has a machine key for a computer nobody signs in to', 'run fed-boot.ps1 once in an administrator PowerShell'))
  else if (p.run) out.push(ok('comes back', 'when this account signs in, not before. A restart without sign-in leaves it off'))
  else if (t) out.push(bad('comes back', t.enabled ? 'the boot task does not start the member when the computer starts' : 'the boot task is disabled', t.enabled ? 'run fed-boot.ps1 once in an administrator PowerShell' : 'in an administrator PowerShell: Enable-ScheduledTask MrManagerFederation'))
  else out.push(bad('comes back', 'nothing starts this member again after a restart of the computer', 'here: mr fed install'))
  return out
}
// roots and data: free bytes, or null when the folder cannot be read.
export function resourceChecks({data, roots, mem}, limits = {}) {
  const out = [], gib = n => (n / GiB).toFixed(1) + ' GiB'
  const disk = (what, free, floor, effect, missing) => out.push(free === null ? bad('disk', `${what}: the folder cannot be read`, missing) : free < floor ? bad('disk', `${what}: ${gib(free)} free, less than ${gib(floor)}. ${effect}`, 'free space on that drive') : ok('disk', `${what}: ${gib(free)} free`))
  disk('member data', data, GiB, 'The ledger could stop being saved', 'connect that drive, or check the data folder of MrManager')
  for (const r of roots) disk(`folder "${r.alias}"`, r.free, r.write ? r.floor : 0, 'Jobs that write there are refused', `connect that drive, or set the folder again: mr fed root ${r.alias} <path> --class ${r.cls}${r.write ? ' --write' : ''}${r.share?.length ? ' --share ' + r.share.join(',') : ''}`)
  const used = 100 * (mem.total - mem.free) / mem.total, max = limits.mem_max_pct ?? 90, preferred = limits.mem_preferred_pct ?? 70, text = `${gib(mem.free)} of ${gib(mem.total)} free (${Math.round(used)}% used)`
  if (mem.free < 2 * GiB || used > max) out.push(bad('memory', text + '. Running jobs are stopped and no new one starts', 'close programs that use much memory'))
  else out.push(ok('memory', text + (used > preferred ? '. Only urgent jobs start until less is used' : '')))
  return out
}
export function clockChecks(s, clocks) {
  const out = []
  for (const id of Object.keys(s.peers)) {
    const ms = clocks?.[id]?.ms, claim = clocks?.[id]?.unsigned_ms, off = n => `${Math.round(Math.abs(n) / 1000)} s ${n > 0 ? 'ahead of' : 'behind'} this machine`
    // A member whose clock is far off refuses requests, and a refusal is not signed: anything on that port could have said it.
    if (ms == null && Math.abs(claim ?? 0) >= 30000) { out.push(dunno('clock', `${id}: not confirmed. An answer without a signature says it is ${off(claim)}. Compare both clocks by hand: above 300 s every request between them is refused`)); continue }
    if (ms == null) { out.push(dunno('clock', `${id}: not measured, ${clocks ? 'it gave no signed answer' : 'the running member is an older version'}`)); continue }
    const text = Math.abs(ms) < 2000 ? `${id}: same time, within 2 s` : `${id} is ${off(ms)}`
    out.push(Math.abs(ms) < 30000 ? ok('clock', text) : bad('clock', text + (Math.abs(ms) > 300000 ? '. Above 300 s every request between them is refused' : '. Above 300 s requests would be refused'), 'on the machine whose time is wrong: Windows Settings, Time & language, Date & time, Sync now'))
  }
  return out
}
export function messageChecks(snap) {
  const {s} = snap, mine = waitingFor(snap)[s.id], out = []
  if (mine?.unread) out.push(bad('messages', `${plural(mine.unread, 'message')} for this machine not read`, 'here: mr fed inbox --unread'))
  if (mine?.unanswered) out.push(bad('messages', `${plural(mine.unanswered, 'question')} read here but not answered`, 'here: mr fed inbox shows the key; answer with mr fed tell <node> --text T --re <key>, or mr fed ack <key>'))
  for (const u of s.unanswered ?? []) out.push(bad('messages', `${u.to} has not ${u.state === 'read' ? 'answered' : 'read'} a message from this machine for ${u.minutes} min (${u.cause}): ${u.key}`,
    !s.peers[u.to]?.connected ? `restore the link to ${u.to} first (see "links")` : u.state === 'read' ? `on ${u.to}: mr fed ack ${u.key}, or a reply` : /no receipts/.test(u.cause) ? `update the member on ${u.to}, or answer there with mr fed tell ${s.id} --text T --re ${u.key}` : `on ${u.to} someone must run: mr fed inbox --unread`))
  if (!s.scheduling && s.outbox) out.push(bad('messages', `${plural(s.outbox, 'entry', 'entries')} (messages, results or reports) wait here to be sent`, 'nothing to do for them: they are sent once when there is a scheduler again'))
  if (!out.length) out.push(ok('messages', 'nothing is waiting for a reader or an answer'))
  return out
}

// Reads one task with its command, one registry value and the parents of one process. It starts, changes and ends nothing. A parent that ended can have left its number to
// a later process: only one created before its child counts.
const PROBE = `$ErrorActionPreference='Stop';$o=@{task=$null;run=$null;chain=@()}
try{$s=New-Object -ComObject Schedule.Service;$s.Connect();$t=$s.GetFolder('\\').GetTask($env:MRFED_TASK);$b=$false;$r=$false
foreach($g in $t.Definition.Triggers){if($g.Enabled){if($g.Type -eq 8){$b=$true};if($g.Repetition.Interval){$r=$true}}}
$c=$null;try{if($t.Definition.Actions.Count -eq 1){$a=$t.Definition.Actions.Item(1);$c='"'+[Environment]::ExpandEnvironmentVariables("$($a.Path)".Trim('"'))+'" '+$a.Arguments}}catch{}
$o.task=@{command=$c;enabled=[bool]$t.Enabled;logon=[int]$t.Definition.Principal.LogonType;boot=$b;repeats=$r;result=[int]$t.LastTaskResult}}
catch{$e=$_.Exception;while($e.InnerException){$e=$e.InnerException};if($e.HResult -eq -2147024891){$o.task='denied'}elseif($e.HResult -ne -2147024894){$o.task='failed'}}
try{$o.run=[string](Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name $env:MRFED_TASK).($env:MRFED_TASK)}catch{$o.run=$false}
try{$id=[int]$env:MRFED_PID;$last=$null;for($i=0;$i -lt 8 -and $id -gt 4;$i++){$p=Get-CimInstance Win32_Process -Filter "ProcessId=$id";if(-not $p -or ($last -and $p.CreationDate -gt $last)){break}
$o.chain+=@{name=$p.Name;session=[int]$p.SessionId};$last=$p.CreationDate;$id=[int]$p.ParentProcessId}}catch{}
$o|ConvertTo-Json -Depth 4 -Compress`
export const startupProbe = ({task, pid}) => new Promise(done => {
  if (process.platform !== 'win32') return done(null)
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROBE], {env: {...process.env, MRFED_TASK: task, MRFED_PID: String(pid ?? 0)}, windowsHide: true, encoding: 'utf8', timeout: 60000}, (e, text) => { try { done(e ? null : JSON.parse(text)) } catch { done(null) } })
})
const freeAt = f => { try { const s = statfsSync(f); return Number(s.bavail) * Number(s.bsize) } catch { return null } }
const keyKind = paths => { try { return JSON.parse(readFileSync(join(paths.credentials, 'federation-key.secret'), 'utf8')).backend } catch { return null } }

// ask: a function that sends one signed request to the local member, or throws. It is created here so that a damaged key is one finding, not the end.
export async function doctor({paths, cfg, connect, version, task, probe = paths.sandbox ? async () => null : startupProbe, mem = {total: os.totalmem(), free: os.freemem()}}) {
  const out = []; let snap = null, clocks = null, ask = null
  try { ask = connect() } catch (e) { out.push(bad('member', 'the member key cannot be read: ' + e.message, 'restore the key file from a backup, signed in as the account the member runs under')) }
  if (ask) try { snap = await snapshot(ask); out.push(ok('member', `${cfg.id} runs version ${snap.s.version}` + (snap.s.started ? ' since ' + when(snap.s.started) : ''))) }
  catch (e) { const what = memberDown(e); out.push(bad('member', `the member on this machine is ${what}`, what === 'not running' ? 'here: mr fed start. If it does not stay up, the reason is at the end of federation.log' : RESTART)) }
  const s = snap?.s, open = pendingUpdate(join(paths.state, 'federation-pending.json'))
  if (open) out.push(open.live ? ok('update', `an update to ${open.release} is running now`) : bad('update', `the update to ${open.release} was cut off`, 'here: mr fed start. It finishes the update if the release works, and otherwise goes back to the previous version'))
  if (s) {
    const changed = statSync(configFile(paths)).mtimeMs
    if (s.started && changed > Date.parse(s.started) + 1000) out.push(bad('member', 'its settings were changed after it started and do not apply yet', RESTART))
    if (s.version !== version) out.push(bad('member', `it runs version ${s.version}, but this command is version ${version}`, RESTART))
    clocks = await ask({type: 'clocks'}).catch(() => null)
    const refusals = {}
    for (const id of s.members.learners) if (id !== s.id && cfg.peers?.[id]?.voter) refusals[id] = await ask({type: 'promotable', node: id}).catch(() => null)
    out.push(...linkChecks(s, cfg, clocks), ...trustChecks(s, cfg, refusals))
  } else out.push(dunno('links', 'links, scheduler, trust, voter flags, clock and messages can be checked only while the member runs'))
  out.push(...startChecks(await probe({task, pid: s?.pid}), {key: keyKind(paths), running: !!s, entry: join(paths.app, 'federation', 'mr.mjs')}))
  let data = join(paths.data, 'federation'); while (!existsSync(data) && dirname(data) !== data) data = dirname(data)
  out.push(...resourceChecks({data: freeAt(data), mem, roots: Object.entries(cfg.roots ?? {}).map(([alias, r]) => ({alias, ...r, free: freeAt(r.path), floor: Math.max(1, r.min_free_gib ?? MIN_FREE_GIB) * GiB}))}, cfg.limits))
  if (s) out.push(...clockChecks(s, clocks), ...messageChecks(snap))
  return out
}
export function doctorText(list) {
  const n = k => list.filter(x => x.state === k).length, label = {ok: 'OK', problem: 'PROBLEM', unknown: 'UNKNOWN'}, w = Math.max(...list.map(x => x.check.length))
  return [...list.flatMap(x => [`${label[x.state].padEnd(7)}  ${x.check.padEnd(w)}  ${plain(x.text)}`, ...(x.fix ? [' '.repeat(9 + w + 2) + 'Fix: ' + plain(x.fix)] : [])]), '',
    (n('problem') ? plural(n('problem'), 'problem') : 'No problem found') + (n('unknown') ? `, ${n('unknown')} not known` : '') + '. Nothing was changed.'].join('\n')
}
