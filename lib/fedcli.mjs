// `mr fed ...`: owner-side local CLI for the federation member on this machine. Never on MCP. See docs/FEDERATION.md.
import {spawn, execFileSync} from 'node:child_process'
import {appendFileSync, closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {isAbsolute, join, resolve} from 'node:path'
import {homedir, uptime} from 'node:os'
import {connect} from 'node:net'
import {createHash, randomUUID} from 'node:crypto'
import {FedNode, checkPublicKey, genesis, identity, loadFed, publicOf, saveFed, signedCall, validateConfig} from './fednode.mjs'
import {VERSION} from './paths.mjs'
import {KINDS} from './fedjobs.mjs'
import {OPS} from './ops.mjs'
import {call as daemonCall, projectSecret} from './client.mjs'
import {readSecretAsync} from './secrets.mjs'
import {findPeer, splitTarget} from './fedaddress.mjs'
import {Worker} from 'node:worker_threads'
import {board, doctor, doctorText} from './fedview.mjs'
import {addSigner, removeSigner, showSigners, signersFile} from './fedsign.mjs'
import {PARTS, buildOf, pendingUpdate, readBuild, recover, sync, updateLock, writeBuild} from './fedsync.mjs'

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', RUN_NAME = 'MrManagerFederation'
export const HELP = `mr fed: federation member on this machine (owner only)
  init --id N --cluster C --voters a,b[,c] --congress a [--port P] [--preferred] [--machine-key]   define this member (same cluster, voters, congress everywhere)
  key                                     print this machine's PUBLIC key (safe to send)
  trust <node> <public-key> [--url http://127.0.0.1:PORT] [--voter]                  trust a member; the url is a local SSH forward; --voter: it may become a voter
  tunnel <node> <ssh target> [--port 48751] [--identity KEY]                         keep an SSH link to a member (both directions)
  tunnel-key [--listen 48751]             make a key that can only carry the MrManager link; prints the line the other machine must authorize
  root <alias> <path> --class L0|L1|L2 [--write] [--share node,node]                 let jobs use a folder under an alias; --share lets those members copy from it
  limits [--max-threads N|none] [--max-jobs N] [--kinds a,b]                          show or change this machine's limits
  start | stop | status | install [--headless] | uninstall                            --headless: start at boot without a login (needs an elevated shell)
  board [--watch]                         one row per member and link; --watch prints a row again only when it changed, with the time (Ctrl+C ends it)
  doctor                                  check this member and say how to fix each problem; it changes nothing
  sync [--apply]                          compare this checkout and this member with the newest release (tag fed-vX.Y.Z, signed by an allowed signer) of the shared branch;
         --apply: fast-forward, install it, verify it, and go back to the previous version if that fails
  signer add <name> <public SSH key> | list | remove <name>                           who may sign a release for this machine; with nobody allowed, sync installs nothing
  tell <node|all> --text T [--re KEY] [--ask]                                        message to members (data for the reader, never an order); --ask: an answer is needed,
         with reminders, and then "status" lists it under "unanswered"
  inbox [--unread] [--wait SECONDS] [--peek]                                          read messages; --wait returns as soon as an unread one arrives; --peek leaves them unread
  ack <message key> [--note T]            answer a message without writing a new one
  allow <node> <project id> [--root PATH]    CONGRESS host only: let a member act for this project in the governing daemon
  daemon <op> ['<json>'] --project ID        use the governing daemon (council, legislature, work queue, shared knowledge) from any member
  submit <hash_tree|verify_tree|compress_tree|fetch_tree> --root A [--from NODE] [--out A] [--manifest TASK] [--limit N] [--largest] [--shards N] [--class L1] [--priority 0-5]
         [--target NODE] [--operation NAME] [--key K] [--local]
  cancel <task> | tasks | records [type] | reports <operation/NAME|portfolio/hourly>
  directive <key> --text T [--class L1]   publish an operational directive to every member
  member <add-learner|promote|remove> <node>   (run on the current scheduler)`

const fail = (code, m) => { throw Object.assign(Error(m), {code}) }
const dataDir = paths => join(paths.data, 'federation')
const need = paths => loadFed(paths) ?? fail('E_NOT_FOUND', 'this machine is not a federation member yet: run mr fed init')
// Reads the key once for any number of calls: on Windows each read starts PowerShell.
const member = paths => {
  const c = need(paths), priv = identity(paths)
  return (message, timeout = 25000) => signedCall({priv, from: c.id, to: c.id, peerKey: publicOf(priv), url: 'http://127.0.0.1:' + (c.port ?? 48750), gen: genesis(c), message, timeout})
    .catch(e => { if (e.code === 'ECONNREFUSED') fail('E_UNAVAILABLE', notRunning(paths)); throw e })
}
const local = async (paths, message, timeout) => member(paths)(message, timeout)
// One supervised SSH connection carries both directions: -L reaches the peer's member, -R lets the peer reach ours. Loopback on both ends.
// Only the machine that can log in to the other one configures it. ssh uses the existing key and the already verified host key (BatchMode).
const targetRe = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/
export const tunnelArgs = (t, own) => ['-N', '-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3',
  ...(t.alias ? ['-o', 'HostKeyAlias=' + t.alias] : []), ...(t.identity ? ['-i', t.identity, '-o', 'IdentitiesOnly=yes'] : []), '-L', `127.0.0.1:${t.port}:127.0.0.1:${t.peer_port}`, '-R', `127.0.0.1:${t.port}:127.0.0.1:${own}`, '--', t.target]
// Does the forward work? ssh accepts and the peer's member answers (this is not a request: 400, never counted as refused), or ssh closes the connection
// because that member is down or that machine does not permit the port: a new ssh would change neither. No listener, or silence, is a miss.
const forwards = (port, timeout) => new Promise(ok => {
  let up = false
  const s = connect({host: '127.0.0.1', port}, () => { up = true; s.write('PING\r\n\r\n') }), done = r => { clearTimeout(t); ok(r); s.destroy() }, t = setTimeout(done, timeout, false)
  s.on('data', () => done(true)); s.on('error', () => done(up)); s.on('close', () => done(up))
})
// ssh can stay alive without a working link, so its exit is not enough: after `misses` failed checks in a row (45 to 55 s) end this one child; the usual retry follows.
// A new ssh may need longer to log in: until its first working check it has `grace`.
const MOVED = /timed out|refused|unreachable|no route|host is down|host key verification failed|identification has changed/i
export function tunnel(n, t, {run = spawn, every = 15000, timeout = 10000, misses = 3, grace = 120000, find = findPeer, search = 300000} = {}) {
  let child = null, wait = 1000, over = false, said = null, to = t, unreached = 0, searched = -Infinity
  const go = () => {
    if (over) return
    const t0 = Date.now(); let text = ''
    const c = child = run('ssh', tunnelArgs(to, n.port), {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true})
    child.stderr.on('data', d => { text = (text + d).slice(-300) })
    let ended = false, worked = false, missed = 0, stuck = '', refused = false
    const watch = setInterval(async () => {
      const ok = await forwards(t.port, timeout)
      if (ended || over) return
      if (ok) { worked = true; missed = 0; delete n.sshExit[t.peer] }   // an older ssh failure no longer explains anything
      else if (++missed >= misses && (worked || Date.now() - t0 >= grace)) { stuck = ('E_NO_FORWARD ' + text.trim()).trim(); c.kill('SIGKILL') }
    }, every).unref()
    const end = why => { clearInterval(watch); if (ended || over) return; ended = true; if (Date.now() - t0 > 60000) wait = 1000; const m = String(why || stuck || text.trim()); n.sshExit[t.peer] = m || 'no message'; if (m !== said || wait < 60000) n.log('tunnel_down', {peer: t.peer, reason: m, retry_ms: wait}); said = m; unreached = !worked && MOVED.test(m) ? unreached + 1 : 0; setTimeout(next, wait).unref(); wait = Math.min(60000, wait * 2) }
    // With a pid the error is a refused kill: that ssh still runs, so a second one must not be started beside it.
    child.on('error', e => { if (c.pid === undefined) end(e.code); else if (!refused) { refused = true; n.log('tunnel_stuck', {peer: t.peer, pid: c.pid, reason: e.code}) } }); child.on('exit', () => end())
  }
  // Twice in a row nobody, or another machine, was at that address: look for the member's own host key on the local network, at most every `search` ms.
  const next = async () => {
    if (!over && unreached >= 2 && performance.now() - searched >= search) {
      searched = performance.now()
      const {user, host} = splitTarget(t.target), at = await Promise.resolve(find(host)).catch(() => null)
      if (at && user + at !== to.target) { to = at === host ? t : {...t, target: user + at, alias: host}; wait = 1000; unreached = 0; n.log('peer_moved', {peer: t.peer}) }
      else if (!at) to = t   // not seen anywhere: the owner's address is tried again
    }
    go()
  }
  go()
  return () => { over = true; child?.kill('SIGKILL') }   // a frozen ssh ignores a polite request and would keep the port
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const logFile = paths => join(paths.logs, 'federation.log')

// One daemon, one legislature: a federated machine that does not host CONGRESS never runs the governing daemon.
export function congressGuard(paths) {
  const c = loadFed(paths)
  if (c && c.congress !== c.id) fail('E_FORBIDDEN', `this machine is a federation member and CONGRESS is hosted by '${c.congress}': the MrManager daemon (council and legislature) must not run here`)
}

// Registration asks git and the credential store synchronously (seconds on a busy machine): in a thread of its own, the member keeps answering.
const registerApart = (paths, args) => new Promise((ok, fail) => {
  const w = new Worker(new URL('./fedregister.mjs', import.meta.url), {workerData: {paths, args}})
  w.once('message', ({data, error}) => error ? fail(Object.assign(Error(error.message), error.code && {code: error.code})) : ok(data))
  w.once('error', fail)
  w.once('exit', code => fail(Error('registration ended without an answer (' + code + ')')))
})
// Requests from other members to the governing daemon on this machine. They run with the project's own credential, which never leaves this machine.
// One registration at a time for a project root (two first ones would race into KEY_EXISTS); a repeat of one still waiting shares its answer.
const oneAtATime = register => {
  const waiting = new Map(), last = new Map()
  return (paths, args) => {
    const key = JSON.stringify([args.root, args.provider, args.session])
    let p = waiting.get(key)
    if (!p) {
      p = Promise.resolve(last.get(args.root)).catch(() => {}).then(() => register(paths, args))
      const done = () => { waiting.delete(key); if (last.get(args.root) === p) last.delete(args.root) }
      waiting.set(key, p); last.set(args.root, p); p.then(done, done)
    }
    return p
  }
}
export const daemonBridge = (paths, {call = daemonCall, register = registerApart} = {}, enrol = oneAtATime(register)) => async ({op, input, project, root}) => {
  const o = Object.hasOwn(OPS, op) ? OPS[op] : null
  if (!o || !['none', 'project', 'any'].includes(o.auth)) fail('E_FORBIDDEN', 'owner operations are never forwarded')
  if (op === 'register') {
    if (!root) fail('E_FORBIDDEN', 'the owner has not set a repository path for this project')
    return enrol(paths, {root, provider: input.provider, session: input.session, client: 'federation'})
  }
  const token = o.auth === 'none' ? null : await readSecretAsync(paths, projectSecret(String(project)))
  if (o.auth !== 'none' && !token) fail('E_NOT_REGISTERED', 'register this project first')
  return call(paths, op, input, {token})
}
export async function runNode(paths) {
  const n = new FedNode({cfg: need(paths), priv: identity(paths), dir: dataDir(paths), opts: {daemon: daemonBridge(paths)}})
  let tunnels = []
  const stop = async () => { for (const t of tunnels) t(); n.log('stopping'); await n.stop().catch(() => {}); process.exit(0) }
  for (const s of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(s, stop)
  const d = n.dispatch.bind(n)
  n.dispatch = async (from, m, ...rest) => { if (m.type === 'shutdown' && from === n.cfg.id) { setTimeout(stop, 50); return {stopping: true} } return d(from, m, ...rest) }
  await n.start()
  tunnels = (n.cfg.tunnels ?? []).map(t => tunnel(n, t))
  return n
}
// During an update nothing else may start the member (the boot task checks every 5 minutes): it would run the old version. An abandoned mark expires, at the latest when
// the computer starts again.
const updateMark = paths => join(paths.state, 'federation-updating')
export const updating = paths => { try { return Date.now() - statSync(updateMark(paths)).mtimeMs < Math.min(120000, uptime() * 1000) } catch { return false } }
// The owner asked for the member to stop: not every clean end is that.
const stopMark = paths => join(paths.state, 'federation-stopped')
const stoppedSince = (paths, t) => { try { return statSync(stopMark(paths)).mtimeMs >= t } catch { return false } }
// What the supervisor last did about a member that ended, for `mr fed status`: the member itself cannot tell while it is down.
const restartFile = paths => join(paths.state, 'federation-restart.json')
const forgetRestart = paths => { try { rmSync(restartFile(paths), {force: true}) } catch {} }
const lastRestart = paths => { try { return JSON.parse(readFileSync(restartFile(paths), 'utf8')) } catch { return null } }
const notRunning = paths => {
  const open = pendingUpdate(pendingFile(paths))
  if (open) return `the federation member is not running: the update to ${open.release} ${open.live ? 'is running or being settled now' : 'was cut off, and mr fed start settles it'}`
  const r = lastRestart(paths), left = r ? Date.parse(r.next) - Date.now() : NaN
  return !(left > 0) ? 'the federation member is not running: mr fed start'
    : `the federation member is not running: it ended after ${Math.round(r.ran_ms / 1000)} s (exit ${r.exit}, ${r.short_runs} short runs in a row). Its supervisor starts it again in ${Math.ceil(left / 1000)} s; mr fed start does it now. The cause is in ${logFile(paths)}`
}
const runMember = fd => new Promise(ok => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', process.argv[1], 'fed', 'run'], {stdio: ['ignore', fd, fd], windowsHide: true}).on('exit', (code, signal) => ok(code ?? signal)).on('error', e => ok(e.code ?? 1)))
// Restarts the member after a crash. The wait is 2 s and doubles to `most` while runs stay shorter than `steady`: a member that fails at once is started
// about 4 times a minute at most, and one that ran and was ended is back soon. A clean exit ends supervision.
// It settles an update that was cut off, before the first start or as soon as the command that made it is gone: with the
// release in place the member gets `verifyMs` to prove it, and otherwise the previous version is put back and started here.
export async function supervise(paths, {run = runMember, pause = sleep, now = Date.now, first = 2000, most = 15000, steady = 60000, verifyMs = 300000, lookMs = 5000} = {}) {
  let wait = first, short = 0, rec = null, rest = 0, active = false
  const f = logFile(paths), note = o => { try { mkdirSync(paths.logs, {recursive: true}); appendFileSync(f, JSON.stringify({at: new Date(now()).toISOString(), event: 'update_recovery', ...o}) + '\n') } catch {} }
  // Not only at the start: the command that updates can be cut off while this one runs its member. Afterwards the loop
  // starts the version that was put back; when nothing was, the member that runs goes on as before.
  const look = () => {
    const p = rec || Date.now() < rest ? null : pendingUpdate(pendingFile(paths)); if (!p || p.live) return
    const ctl = {}, mine = rec = {ctl, p}, inPlace = readBuild(appDir(paths)).installed_at === p.previous?.installed_at; let back = false
    mine.done = recoverUpdate(paths, {begin: async () => {}, ctl, verifyMs}).then(r => { back = r?.recovered === 'rolled_back' && !inPlace; if (r) note(r) }, e => { rest = Date.now() + 600000; note({failed: String(e.message).slice(0, 300)}) }).then(() => { if (rec === mine && (!ctl.rolling || (active && !back))) rec = null })
  }
  const watch = setInterval(look, lookMs)
  try {
    for (let again = false; ; again = true) {
      look()
      // Before the first start, unless the release is in place and only has to prove itself.
      if (rec && !rec.ctl.rolling && (!existsSync(join(appDir(paths), 'mr.mjs')) || readBuild(appDir(paths)).installed_at === rec.p.previous?.installed_at)) await rec.done
      while (rec && !rec.ctl.rolling && updating(paths)) await sleep(500)
      if (rec?.ctl.rolling) { await rec.done; rec = null; wait = first; short = 0 }
      if (updating(paths)) return   // also after a wait: the update starts the member itself
      try { await local(paths, {type: 'ping'}, 3000); if (again) forgetRestart(paths); if (!rec) return; await rec.done; continue } catch {}   // another supervisor already runs this member
      if (!again) forgetRestart(paths)
      mkdirSync(paths.logs, {recursive: true})
      if (existsSync(f) && statSync(f).size > 10 * 2 ** 20) renameSync(f, f + '.1')
      if (rec?.ctl.rolling) continue   // began during the ping
      const fd = openSync(f, 'a'), t0 = now(), begun = Date.now()
      let code; active = true; try { code = await run(fd) } finally { active = false; closeSync(fd) }
      if (rec?.ctl.rolling) continue
      const ran = now() - t0
      // Stopped by its owner: an open update is settled at the next start. But a release that ends at once by itself has failed, whatever its exit code says.
      if (code === 0 && (!rec || ran >= 10000 || stoppedSince(paths, begun))) { if (rec) { rec.ctl.stop = true; await rec.done } return }
      if (ran >= steady) { wait = first; short = 0 } else short++
      if (rec && short >= 3) rec.ctl.failed = 'its member keeps ending'
      const row = {at: new Date(now()).toISOString(), exit: code, ran_ms: ran, short_runs: short, wait_ms: wait, next: new Date(now() + wait).toISOString()}
      appendFileSync(f, JSON.stringify({...row, event: 'restarting'}) + '\n')
      try { mkdirSync(paths.state, {recursive: true}); writeFileSync(restartFile(paths), JSON.stringify(row)) } catch {}   // for the display only: it must not end supervision
      await pause(wait); wait = Math.min(most, wait * 2)
    }
  } finally { clearInterval(watch) }
}
const appDir = paths => join(paths.app, 'federation'), pendingFile = paths => join(paths.state, 'federation-pending.json')
const recoverUpdate = (paths, {begin = () => start(paths), ...o} = {}, t = Date.now()) => recover({ctl: {get stop() { return stoppedSince(paths, t) }}, file: pendingFile(paths), app: appDir(paths), local: (m, ms) => local(paths, m, ms), restore: when => restore(paths, when, begin), begin, busy: () => updating(paths), ...o})
// Starts at boot with no password stored and no login (S4U). The account's per-user DPAPI key is locked there: the member key must be a machine key.
const TASK = `$ErrorActionPreference='Stop';$a=New-ScheduledTaskAction -Execute $env:MRFED_EXE -Argument $env:MRFED_ARGS;$t=New-ScheduledTaskTrigger -AtStartup;
$p=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType S4U -RunLevel Limited;
$s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1);
Register-ScheduledTask -TaskName $env:MRFED_TASK -Action $a -Trigger $t -Principal $p -Settings $s -Force|Out-Null;Start-ScheduledTask -TaskName $env:MRFED_TASK`
const powershell = (script, env = {}) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {env: {...process.env, ...env}, windowsHide: true, encoding: 'utf8', timeout: 60000})
const bootTask = () => { try { return powershell('if (Get-ScheduledTask -TaskName $env:MRFED_TASK -ErrorAction SilentlyContinue) { 1 }; exit 0', {MRFED_TASK: RUN_NAME}).trim() === '1' } catch { return false } }
const removeRun = () => { try { execFileSync('reg.exe', ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], {windowsHide: true, stdio: 'ignore'}) } catch {} }
async function answered(paths, extra) {
  for (const until = Date.now() + 30000; Date.now() < until;) { await sleep(500); try { return {...extra, ...(await local(paths, {type: 'ping'}, 3000))} } catch {} }
  fail('E_UNAVAILABLE', 'the member did not answer within 30 s: see ' + logFile(paths))
}
async function start(paths, entry = process.argv[1]) {
  try { return {already_running: true, ...(await local(paths, {type: 'ping'}, 3000))} } catch (e) { if (e.code !== 'E_UNAVAILABLE') throw e }
  const installed = join(appDir(paths), 'mr.mjs')
  spawn(process.execPath, ['--disable-warning=ExperimentalWarning', existsSync(installed) ? installed : resolve(entry), 'fed', 'supervise'], {detached: true, stdio: 'ignore', windowsHide: true}).unref()
  return answered(paths, {started: true})
}
async function stop(paths) { try { return await local(paths, {type: 'shutdown'}, 5000) } catch (e) { if (e.code === 'E_UNAVAILABLE') return {running: false}; throw e } }
// The member of the installed folder, by its command line: what it listens on or answers proves nothing when it hangs. Its supervisor is left alone.
const END = `$ErrorActionPreference='Stop';$n=0;foreach($p in Get-CimInstance Win32_Process -Filter "Name='node.exe'"){$c="$($p.CommandLine)"
if($c.IndexOf($env:MRFED_ENTRY,[StringComparison]::OrdinalIgnoreCase) -ge 0 -and $c -match '\\sfed\\s+run\\s*$'){Stop-Process -Id $p.ProcessId -Force;$n++}};$n`
// Only for going back to the previous version: a member that does not answer is ended. Its database survives that like a crash.
async function stopHard(paths) {
  const r = await stop(paths).catch(e => ({error: e}))
  if (r.stopping) return r
  const n = Number(powershell(END, {MRFED_ENTRY: join(appDir(paths), 'mr.mjs')}).trim())   // also one that does not listen yet
  if (r.error && !(n > 0)) throw r.error
  return {stopping: n > 0, ended: n}
}
// Another `mr fed` command may be running from the folder: Windows then refuses the rename. Retry for a while; if it fails, the old folder is back in place.
export async function swapDir(dest, next, {tries = 60, pause = 250} = {}) {
  const old = dest + '.previous', move = async (a, b) => { for (let i = 1; ; i++) try { return renameSync(a, b) } catch (e) { if (i >= tries || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code)) throw e; await sleep(pause) } }
  rmSync(old, {recursive: true, force: true, maxRetries: 10, retryDelay: 100})
  if (existsSync(dest)) await move(dest, old)
  try { await move(next, dest) } catch (e) { if (existsSync(old)) await move(old, dest); throw e }
}
async function install(paths, source, headless, keep) {
  if (process.platform !== 'win32') fail('E_UNSUPPORTED', 'install registers a Windows login entry; on Linux run `mr fed supervise` from a user service')
  need(paths)
  if (headless && !paths.sandbox && !/"dpapi-machine"/.test(existsSync(join(paths.credentials, 'federation-key.secret')) ? readFileSync(join(paths.credentials, 'federation-key.secret'), 'utf8') : '')) fail('E_INVALID', 'a headless member needs a machine key: run mr fed init with --machine-key on a new member')
  const build = await buildOf(source)
  mkdirSync(paths.state, {recursive: true}); writeFileSync(updateMark(paths), '')
  try { return await update(paths, source, headless, keep, build) } finally { rmSync(updateMark(paths), {force: true}) }
}
async function update(paths, source, headless, keep, build) {
  await stop(paths); await sleep(1500)
  const dest = appDir(paths), next = dest + '.next'
  rmSync(next, {recursive: true, force: true}); mkdirSync(next, {recursive: true})
  for (const f of PARTS) cpSync(join(source, f), join(next, f), {recursive: true})
  writeBuild(next, build)
  try { await swapDir(dest, next) } catch (e) { rmSync(updateMark(paths), {force: true}); if (existsSync(join(dest, 'mr.mjs'))) await start(paths).catch(() => {}); fail('E_CONFLICT', 'not updated: the installed folder is in use (' + e.code + '). The old version stays and was started again') }
  rmSync(updateMark(paths), {force: true})   // the new version is in place: from here on whoever starts the member starts that one
  if (keep) return {installed: VERSION, ...(await start(paths))}   // sync: how the member starts at login or boot stays as it is
  if (headless && !paths.sandbox) {
    try { powershell(TASK, {MRFED_TASK: RUN_NAME, MRFED_EXE: process.execPath, MRFED_ARGS: `--disable-warning=ExperimentalWarning "${join(dest, 'mr.mjs')}" fed supervise`}) }
    catch (e) { fail('E_UNSUPPORTED', 'Windows refused the boot task (this needs an elevated shell): ' + String(e.stderr ?? e.message).trim().slice(0, 300)) }
    removeRun()
    return answered(paths, {installed: VERSION, at_boot: true})
  }
  if (!paths.sandbox && bootTask()) {   // one autostart only: the boot task stays unless this account may remove it
    try { powershell('Unregister-ScheduledTask -TaskName $env:MRFED_TASK -Confirm:$false -ErrorAction Stop', {MRFED_TASK: RUN_NAME}) } catch { return {installed: VERSION, at_boot: true, at_login: false, ...(await start(paths))} }
  }
  // conhost --headless keeps the login entry from opening a console window
  if (!paths.sandbox) execFileSync('reg.exe', ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/f', '/d', `conhost.exe --headless "${process.execPath}" --disable-warning=ExperimentalWarning "${join(dest, 'mr.mjs')}" fed supervise`], {windowsHide: true, stdio: 'ignore'})
  return {installed: VERSION, at_login: !paths.sandbox, ...(await start(paths))}
}

// Starts the version installed at `when`, after putting it back if it is not the one in place. An update or a way back that was cut off can have left it in any
// of the three folders. The failed version stays in the .previous folder.
export async function restore(paths, when, begin = () => start(paths)) {
  const dest = appDir(paths), next = dest + '.next', from = [dest, dest + '.previous', next].find(d => existsSync(join(d, 'mr.mjs')) && readBuild(d).installed_at === when)
  if (!from) throw Object.assign(Error('the previous version is not there any more: install one with mr fed install'), {code: 'E_NOT_FOUND', no_previous: true})
  if (from !== dest) {
    mkdirSync(paths.state, {recursive: true}); writeFileSync(updateMark(paths), '')
    try {
      await stopHard(paths); await sleep(1500)
      if (from !== next) { rmSync(next, {recursive: true, force: true}); renameSync(from, next) }
      await swapDir(dest, next)
    } finally { rmSync(updateMark(paths), {force: true}) }
  }
  return begin()
}

export async function fed(paths, sub, args, flags, {source}) {
  const list = v => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean)
  switch (sub) {
    case 'init': {
      if (loadFed(paths) && !flags.force) fail('E_CONFLICT', 'already initialised: change config/federation.json by hand or pass --force')
      const c = validateConfig({id: String(flags.id ?? ''), cluster: String(flags.cluster ?? ''), voters: list(flags.voters), congress: String(flags.congress ?? ''), port: Number(flags.port ?? 48750), preferred: !!flags.preferred,
        peers: {}, roots: {}, limits: {max_jobs: 1, max_class: 'L1', kinds: KINDS}})
      identity(paths, {create: true, machine: !!flags['machine-key']})
      saveFed(paths, c)
      return {id: c.id, genesis: genesis(c).slice(0, 12), public_key: publicOf(identity(paths))}
    }
    case 'key': need(paths); return {id: need(paths).id, public_key: publicOf(identity(paths))}
    case 'trust': {
      const c = need(paths), [id, key] = args
      if (!id || id === c.id) fail('E_INVALID', 'name another member')
      c.peers = {...c.peers, [id]: {key: checkPublicKey(key), url: flags.url ? String(flags.url).replace(/\/$/, '') : c.peers?.[id]?.url ?? null, ...(flags.voter || c.peers?.[id]?.voter ? {voter: true} : {})}}
      saveFed(paths, validateConfig(c)); return {trusted: id, url: c.peers[id].url, note: 'restart the member to apply (mr fed stop, mr fed start)'}
    }
    case 'root': {
      const c = need(paths), [alias, path] = args
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(alias ?? '') || !isAbsolute(path ?? '') || !['L0', 'L1', 'L2'].includes(flags.class)) fail('E_INVALID', 'usage: mr fed root <alias> <absolute path> --class L0|L1|L2 [--write] [--share node,node]')
      c.roots = {...c.roots, [alias]: {path, cls: flags.class, write: !!flags.write, share: list(flags.share)}}; saveFed(paths, c); return {root: alias, class: flags.class, write: !!flags.write, share: list(flags.share), note: 'restart the member to apply'}
    }
    case 'tunnel': {
      const c = need(paths), [peer, target] = args, port = Number(flags.port ?? 48751)
      if (!c.peers?.[peer] || !targetRe.test(target ?? '') || !Number.isInteger(port) || (flags.identity && !isAbsolute(String(flags.identity)))) fail('E_INVALID', 'usage: mr fed tunnel <trusted node> <ssh target> [--port 48751] [--identity ABSOLUTE_KEY_PATH]')
      c.tunnels = [...(c.tunnels ?? []).filter(t => t.peer !== peer), {peer, target, port, peer_port: Number(flags['peer-port'] ?? 48750), ...(flags.identity ? {identity: String(flags.identity)} : {})}]
      c.peers[peer].url = 'http://127.0.0.1:' + port
      saveFed(paths, validateConfig(c)); return {tunnel: peer, port, note: 'restart the member to apply'}
    }
    case 'tunnel-key': {
      const c = need(paths), port = Number(flags.listen ?? 48751), f = join(homedir(), '.ssh', 'mrfed_tunnel')
      if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('E_INVALID', '--listen')
      if (!existsSync(f)) { mkdirSync(join(homedir(), '.ssh'), {recursive: true, mode: 0o700}); execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'mrfed-tunnel', '-f', f], {windowsHide: true, stdio: 'ignore'}) }
      const pub = readFileSync(f + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')
      return {identity: f, authorize: `restrict,port-forwarding,permitopen="127.0.0.1:${c.port ?? 48750}",permitlisten="127.0.0.1:${port}",command="exit 1" ${pub} mrfed-${c.id}`, note: 'the owner of the other machine adds this one line to authorized_keys; it allows the link and nothing else'}
    }
    case 'limits': {
      const c = need(paths), L = {...c.limits}, whole = k => { const n = Number(flags[k]); if (!Number.isInteger(n) || n < 1 || n > 4096) fail('E_INVALID', '--' + k); return n }
      if (flags['max-threads'] === 'none') delete L.max_threads; else if (flags['max-threads'] !== undefined) L.max_threads = whole('max-threads')
      if (flags['max-jobs'] !== undefined) L.max_jobs = whole('max-jobs')
      if (flags.kinds !== undefined) { L.kinds = list(flags.kinds); if (!L.kinds.every(k => KINDS.includes(k))) fail('E_INVALID', 'kinds: ' + KINDS.join(', ')) }
      if (!['max-threads', 'max-jobs', 'kinds'].some(k => flags[k] !== undefined)) return {limits: L}
      saveFed(paths, {...c, limits: L}); return {limits: L, note: 'restart the member to apply'}
    }
    case 'allow': {
      const c = need(paths), [node, project] = args
      if (c.congress !== c.id) fail('E_FORBIDDEN', 'only the machine that hosts CONGRESS can allow this')
      if (!c.peers?.[node] || !project || (flags.root && !isAbsolute(String(flags.root)))) fail('E_INVALID', 'usage: mr fed allow <trusted node> <project id> [--root ABSOLUTE_PATH]')
      c.daemon_allow = {...c.daemon_allow, [node]: [...(c.daemon_allow?.[node] ?? []).filter(g => g.project !== project), {project, ...(flags.root ? {root: String(flags.root)} : {})}]}
      saveFed(paths, c); return {allowed: node, project, note: 'restart the member to apply'}
    }
    case 'daemon': {
      let input = {}
      if (args[1]) try { input = JSON.parse(args[1]) } catch { fail('E_INVALID', 'the input must be JSON') }
      return local(paths, {type: 'daemon_call', op: args[0], input, project: flags.project ?? null}, 70000)
    }
    case 'tell': {
      const c = need(paths), to = args[0], text = String(flags.text === true ? '' : flags.text ?? '')
      if ((to !== 'all' && !c.voters.includes(to) && !c.peers?.[to]) || !text) fail('E_INVALID', 'usage: mr fed tell <node|all> --text T [--re KEY]')
      const key = `msg.${to}.${randomUUID()}`, record = {type: 'directive', key, cls: flags.class ?? 'L1', body: {to, text, re: flags.re ?? null, receipt: true, ...(flags.ask ? {ask: true} : {})}}
      const r = await local(paths, {type: 'tell', record}).catch(e => { if (e.code !== 'E_UNSUPPORTED') throw e; return local(paths, {type: 'propose', cmd: {op: 'record', record}}) })   // a member started before the update
      return {...r, key}
    }
    case 'ack': return local(paths, {type: 'ack', key: args[0], note: flags.note === true ? null : flags.note})
    case 'inbox': {
      const until = Date.now() + Number(flags.wait ?? 0) * 1000, unread = !!flags.unread || flags.wait !== undefined
      if (Number.isNaN(until)) fail('E_INVALID', '--wait SECONDS')
      try {
        const ask = member(paths)
        for (;;) {
          try {   // looks first and marks afterwards: an answer lost on the way leaves the message unread
            const r = await ask({type: 'inbox', unread, mark: false})
            if (r.length && !flags.peek) { const m = await ask({type: 'inbox', unread, mark: true}).catch(() => []); return m.length ? m : r }
            if (r.length || Date.now() >= until) return r
          } catch (e) { if (Date.now() >= until || !['E_UNAVAILABLE', 'E_TIMEOUT', 'ECONNRESET'].includes(e.code)) throw e }   // the member restarts: keep waiting
          await sleep(3000)
        }
      } catch (e) { if (e.code !== 'E_UNSUPPORTED') throw e }   // a member started before the update
      const me = need(paths).id; return (await local(paths, {type: 'records', kind: 'directive'})).filter(r => r.key.startsWith('msg.') && (['all', me].includes(r.body?.to) || r.node === me)).map(r => ({key: r.key, from: r.node, ...r.body}))
    }
    case 'run': return runNode(paths)
    case 'supervise': return supervise(paths)
    case 'start': {
      const t = Date.now(), r = await recoverUpdate(paths).catch(e => ({recovery_failed: e.message}))   // the member is started all the same
      if (!r && stoppedSince(paths, t)) fail('E_CONFLICT', 'mr fed stop was given in the meantime: the member stays off, and the next mr fed start settles the update')
      try { return {...r, ...(await start(paths))} } catch (e) {
        const p = pendingUpdate(pendingFile(paths)); if (p?.live) fail('E_BUSY', `the member does not answer yet: the update to ${p.release} is running or being settled. Look again in a few minutes: mr fed status`)
        throw e
      }
    }
    case 'stop': mkdirSync(paths.state, {recursive: true}); writeFileSync(stopMark(paths), ''); return stop(paths)
    case 'install': {
      const bySync = process.env.MRFED_SYNC === '1'; delete process.env.MRFED_SYNC   // started by sync, which holds the lock and settles its own record
      const free = bySync ? () => {} : updateLock(pendingFile(paths)) ?? fail('E_BUSY', 'an update of this machine is running or being settled: mr fed status')
      try {
        const r = await install(paths, source, !!flags.headless, !!flags['keep-autostart'])
        if (!bySync) rmSync(pendingFile(paths), {force: true})   // the owner chose this version and it answers: nothing is left to settle
        return r
      } finally { free() }
    }
    case 'signer': {
      need(paths); const f = signersFile(paths), [what, name, ...key] = args
      if (what === 'add') return {allowed: addSigner(f, name, key.join(' ')), note: 'compare the fingerprint with the one on the machine that signs: ssh-keygen -lf <key>.pub'}
      if (what === 'remove') return removeSigner(f, name)
      if (what === 'list') return showSigners(f)
      fail('E_INVALID', 'usage: mr fed signer add <name> <public SSH key> | list | remove <name>')
    }
    case 'sync': {
      const file = pendingFile(paths), go = () => sync({source, app: appDir(paths), pending: file, signers: signersFile(paths), local: (m, ms) => local(paths, m, ms), restore: when => restore(paths, when), apply: !!flags.apply})
      if (!flags.apply) { const p = pendingUpdate(file); return {...(p ? {pending_update: p.release} : {}), ...await go()} }
      const free = updateLock(file) ?? fail('E_BUSY', 'an update of this machine is running or being settled')
      try { return {...await recoverUpdate(paths, {held: true}), ...await go()} } finally { free() }
    }
    case 'uninstall': { const r = await stop(paths); rmSync(pendingFile(paths), {force: true}); if (process.platform === 'win32' && !paths.sandbox) removeRun(); if (process.platform === 'win32' && !paths.sandbox) powershell('Get-ScheduledTask -TaskName $env:MRFED_TASK -ErrorAction SilentlyContinue|Unregister-ScheduledTask -Confirm:$false; exit 0', {MRFED_TASK: RUN_NAME}); return {...r, login_entry_removed: true, kept: 'configuration, key, ledger and job manifests'} }
    case 'status': {
      const p = pendingUpdate(pendingFile(paths)), s = {...await local(paths, {type: 'status'}), ...(p ? {pending_update: {release: p.release, running_now: p.live}} : {})}, r = lastRestart(paths)
      return r ? {...s, last_restart: {at: r.at, exit: r.exit, ran_ms: r.ran_ms, short_runs: r.short_runs, wait_ms: r.wait_ms}} : s
    }
    case 'board': { const cfg = need(paths); return board({ask: member(paths), cfg, watch: !!flags.watch}) }
    case 'doctor': { const cfg = need(paths); console.log(doctorText(await doctor({paths, cfg, connect: () => member(paths), version: VERSION, task: RUN_NAME}))); return }
    case 'tasks': return local(paths, {type: 'tasks'})
    case 'records': return local(paths, {type: 'records', kind: args[0]})
    case 'reports': return local(paths, {type: 'reports', name: args[0] ?? 'portfolio/hourly'})
    case 'cancel': return local(paths, {type: 'propose', cmd: {op: 'cancel', task: args[0]}})
    case 'directive': {
      const text = String(flags.text ?? '')
      if (!text) fail('E_INVALID', '--text is required')
      return local(paths, {type: 'propose', cmd: {op: 'record', record: {type: 'directive', key: args[0], cls: flags.class ?? 'L1', body: {text, sha256: createHash('sha256').update(text).digest('hex')}}}})
    }
    case 'submit': {
      const shards = Number(flags.shards ?? 1), group = randomUUID().slice(0, 8), out = []
      if (!Number.isInteger(shards) || shards < 1 || shards > 1024) fail('E_INVALID', '--shards')
      for (let i = 0; i < shards; i++) {
        const params = {root: flags.root, ...(flags.out ? {out: flags.out} : {}), ...(flags.manifest ? {manifest: flags.manifest} : {}), ...(flags.from ? {from: flags.from} : {}), ...(flags.limit ? {limit: Number(flags.limit)} : {}), ...(flags.largest ? {largest: true} : {}), ...(shards > 1 ? {shard: i, shards} : {})}
        const task = {id: `${args[0]}-${group}-${i}`, kind: args[0], params, cls: flags.class ?? 'L1', priority: Number(flags.priority ?? 3), target: flags.target ?? null, operation: flags.operation ?? null, key: flags.key ? `${flags.key}.${i}` : null}
        out.push(await local(paths, flags.local ? {type: 'local', task} : {type: 'propose', cmd: {op: 'submit', task}}))
      }
      return shards === 1 ? out[0] : out
    }
    case 'member': {
      const s = await local(paths, {type: 'status'}), [what, id] = args, m = structuredClone(s.members)
      m.learners = m.learners.filter(x => x !== id)
      if (what === 'add-learner' && !m.voters.includes(id)) m.learners.push(id)
      else if (what === 'promote' && s.members.learners.includes(id)) {
        const p = await local(paths, {type: 'promotable', node: id})
        if (!p.ok) fail('E_UNAVAILABLE', `not promoted: ${p.refused.join(', ')} must be connected and have run: mr fed trust ${id} <key> --voter, then restarted the member`)
        m.voters.push(id)
      }
      else if (what === 'remove') m.voters = m.voters.filter(x => x !== id)
      else fail('E_INVALID', 'usage: mr fed member add-learner|promote|remove <node> (promote only a learner)')
      return local(paths, {type: 'propose', cmd: {op: 'members', members: m}})
    }
    default: console.log(HELP)
  }
}
