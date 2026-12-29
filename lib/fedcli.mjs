// `mr fed ...`: owner-side local CLI for the federation member on this machine. Never on MCP. See docs/FEDERATION.md.
import {spawn, execFileSync} from 'node:child_process'
import {appendFileSync, closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {isAbsolute, join, resolve} from 'node:path'
import {createHash, randomUUID} from 'node:crypto'
import {FedNode, checkPublicKey, genesis, identity, loadFed, publicOf, saveFed, signedCall, validateConfig} from './fednode.mjs'
import {VERSION} from './paths.mjs'

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', RUN_NAME = 'MrManagerFederation'
export const HELP = `mr fed: federation member on this machine (owner only)
  init --id N --cluster C --voters a,b[,c] --congress a [--port P] [--preferred]   define this member (same cluster, voters, congress everywhere)
  key                                     print this machine's PUBLIC key (safe to send)
  trust <node> <public-key> [--url http://127.0.0.1:PORT]                            trust a member; the url is a local SSH forward
  tunnel <node> <ssh target> [--port 48751] [--identity KEY]                         keep an SSH link to a member (both directions)
  root <alias> <path> --class L0|L1|L2 [--write]                                     let jobs use a folder under an alias
  start | stop | status | install | uninstall
  submit <hash_tree|verify_tree|compress_tree> --root A [--out A] [--manifest TASK] [--shards N] [--class L1] [--priority 0-5]
         [--target NODE] [--operation NAME] [--key K] [--local]
  cancel <task> | tasks | records [type] | reports <operation/NAME|portfolio/hourly>
  directive <key> --text T [--class L1]   publish an operational directive to every member
  member <add-learner|promote|remove> <node>   (run on the current scheduler)`

const fail = (code, m) => { throw Object.assign(Error(m), {code}) }
const dataDir = paths => join(paths.data, 'federation')
const need = paths => loadFed(paths) ?? fail('E_NOT_FOUND', 'this machine is not a federation member yet: run mr fed init')
const local = (paths, message, timeout = 25000) => {
  const c = need(paths), priv = identity(paths)
  return signedCall({priv, from: c.id, to: c.id, peerKey: publicOf(priv), url: 'http://127.0.0.1:' + (c.port ?? 48750), gen: genesis(c), message, timeout})
    .catch(e => { if (e.code === 'ECONNREFUSED') fail('E_UNAVAILABLE', 'the federation member is not running: mr fed start'); throw e })
}
// One supervised SSH connection carries both directions: -L reaches the peer's member, -R lets the peer reach ours. Loopback on both ends.
// Only the machine that can log in to the other one configures it. ssh uses the existing key and the already verified host key (BatchMode).
const targetRe = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/
export const tunnelArgs = (t, own) => ['-N', '-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3',
  ...(t.identity ? ['-i', t.identity, '-o', 'IdentitiesOnly=yes'] : []), '-L', `127.0.0.1:${t.port}:127.0.0.1:${t.peer_port}`, '-R', `127.0.0.1:${t.port}:127.0.0.1:${own}`, '--', t.target]
function tunnel(n, t) {
  let child = null, wait = 1000, over = false, said = null
  const go = () => {
    if (over) return
    const t0 = Date.now(); let text = ''
    child = spawn('ssh', tunnelArgs(t, n.port), {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true})
    child.stderr.on('data', d => { text = (text + d).slice(-300) })
    let ended = false
    const end = why => { if (ended || over) return; ended = true; if (Date.now() - t0 > 60000) wait = 1000; const m = String(why || text.trim()); if (m !== said || wait < 60000) n.log('tunnel_down', {peer: t.peer, reason: m, retry_ms: wait}); said = m; setTimeout(go, wait).unref(); wait = Math.min(60000, wait * 2) }
    child.on('error', e => end(e.code)); child.on('exit', () => end())
  }
  go()
  return () => { over = true; child?.kill() }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const logFile = paths => join(paths.logs, 'federation.log')

// One daemon, one legislature: a federated machine that does not host CONGRESS never runs the governing daemon.
export function congressGuard(paths) {
  const c = loadFed(paths)
  if (c && c.congress !== c.id) fail('E_FORBIDDEN', `this machine is a federation member and CONGRESS is hosted by '${c.congress}': the MrManager daemon (council and legislature) must not run here`)
}

export async function runNode(paths) {
  const n = new FedNode({cfg: need(paths), priv: identity(paths), dir: dataDir(paths)})
  let tunnels = []
  const stop = async () => { for (const t of tunnels) t(); n.log('stopping'); await n.stop().catch(() => {}); process.exit(0) }
  for (const s of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(s, stop)
  const d = n.dispatch.bind(n)
  n.dispatch = async (from, m) => { if (m.type === 'shutdown' && from === n.cfg.id) { setTimeout(stop, 50); return {stopping: true} } return d(from, m) }
  await n.start()
  tunnels = (n.cfg.tunnels ?? []).map(t => tunnel(n, t))
  return n
}
// Restarts the member after a crash (2 s doubling to 60 s). A clean exit ends supervision.
export async function supervise(paths) {
  mkdirSync(paths.logs, {recursive: true})
  const f = logFile(paths)
  let wait = 2000
  for (;;) {
    if (existsSync(f) && statSync(f).size > 10 * 2 ** 20) renameSync(f, f + '.1')
    const fd = openSync(f, 'a'), t0 = Date.now()
    const code = await new Promise(ok => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', process.argv[1], 'fed', 'run'], {stdio: ['ignore', fd, fd], windowsHide: true}).on('exit', ok).on('error', () => ok(1)))
    closeSync(fd)
    if (code === 0) return
    if (Date.now() - t0 > 300000) wait = 2000
    appendFileSync(f, JSON.stringify({at: new Date().toISOString(), event: 'restarting', exit: code, wait_ms: wait}) + '\n')
    await sleep(wait); wait = Math.min(60000, wait * 2)
  }
}
const appDir = paths => join(paths.app, 'federation')
async function start(paths, entry = process.argv[1]) {
  try { return {already_running: true, ...(await local(paths, {type: 'ping'}, 3000))} } catch (e) { if (e.code !== 'E_UNAVAILABLE') throw e }
  const installed = join(appDir(paths), 'mr.mjs')
  spawn(process.execPath, ['--disable-warning=ExperimentalWarning', existsSync(installed) ? installed : resolve(entry), 'fed', 'supervise'], {detached: true, stdio: 'ignore', windowsHide: true}).unref()
  for (let i = 0; i < 40; i++) { await sleep(500); try { return {started: true, ...(await local(paths, {type: 'ping'}, 3000))} } catch {} }
  fail('E_UNAVAILABLE', 'the member did not answer within 20 s: see ' + logFile(paths))
}
async function stop(paths) { try { return await local(paths, {type: 'shutdown'}, 5000) } catch (e) { if (e.code === 'E_UNAVAILABLE') return {running: false}; throw e } }
async function install(paths, source) {
  if (process.platform !== 'win32') fail('E_UNSUPPORTED', 'install registers a Windows login entry; on Linux run `mr fed supervise` from a user service')
  need(paths)
  await stop(paths); await sleep(1500)
  const dest = appDir(paths), next = dest + '.next'
  rmSync(next, {recursive: true, force: true}); mkdirSync(next, {recursive: true})
  for (const f of ['lib', 'mr.mjs', 'council.mjs', 'package.json']) cpSync(join(source, f), join(next, f), {recursive: true})
  rmSync(dest + '.previous', {recursive: true, force: true})
  if (existsSync(dest)) renameSync(dest, dest + '.previous')
  renameSync(next, dest)
  // conhost --headless keeps the login entry from opening a console window
  if (!paths.sandbox) execFileSync('reg.exe', ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/f', '/d', `conhost.exe --headless "${process.execPath}" --disable-warning=ExperimentalWarning "${join(dest, 'mr.mjs')}" fed supervise`], {windowsHide: true, stdio: 'ignore'})
  return {installed: VERSION, at_login: !paths.sandbox, ...(await start(paths))}
}

export async function fed(paths, sub, args, flags, {source}) {
  const list = v => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean)
  switch (sub) {
    case 'init': {
      if (loadFed(paths) && !flags.force) fail('E_CONFLICT', 'already initialised: change config/federation.json by hand or pass --force')
      const c = validateConfig({id: String(flags.id ?? ''), cluster: String(flags.cluster ?? ''), voters: list(flags.voters), congress: String(flags.congress ?? ''), port: Number(flags.port ?? 48750), preferred: !!flags.preferred,
        peers: {}, roots: {}, limits: {max_jobs: 1, max_threads: 24, max_class: 'L1', kinds: ['hash_tree', 'verify_tree', 'compress_tree']}})
      saveFed(paths, c)
      return {id: c.id, genesis: genesis(c).slice(0, 12), public_key: publicOf(identity(paths))}
    }
    case 'key': need(paths); return {id: need(paths).id, public_key: publicOf(identity(paths))}
    case 'trust': {
      const c = need(paths), [id, key] = args
      if (!id || id === c.id) fail('E_INVALID', 'name another member')
      c.peers = {...c.peers, [id]: {key: checkPublicKey(key), url: flags.url ? String(flags.url).replace(/\/$/, '') : c.peers?.[id]?.url ?? null}}
      saveFed(paths, validateConfig(c)); return {trusted: id, url: c.peers[id].url, note: 'restart the member to apply (mr fed stop, mr fed start)'}
    }
    case 'root': {
      const c = need(paths), [alias, path] = args
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(alias ?? '') || !isAbsolute(path ?? '') || !['L0', 'L1', 'L2'].includes(flags.class)) fail('E_INVALID', 'usage: mr fed root <alias> <absolute path> --class L0|L1|L2 [--write]')
      c.roots = {...c.roots, [alias]: {path, cls: flags.class, write: !!flags.write}}; saveFed(paths, c); return {root: alias, class: flags.class, write: !!flags.write, note: 'restart the member to apply'}
    }
    case 'tunnel': {
      const c = need(paths), [peer, target] = args, port = Number(flags.port ?? 48751)
      if (!c.peers?.[peer] || !targetRe.test(target ?? '') || !Number.isInteger(port) || (flags.identity && !isAbsolute(String(flags.identity)))) fail('E_INVALID', 'usage: mr fed tunnel <trusted node> <ssh target> [--port 48751] [--identity ABSOLUTE_KEY_PATH]')
      c.tunnels = [...(c.tunnels ?? []).filter(t => t.peer !== peer), {peer, target, port, peer_port: Number(flags['peer-port'] ?? 48750), ...(flags.identity ? {identity: String(flags.identity)} : {})}]
      c.peers[peer].url = 'http://127.0.0.1:' + port
      saveFed(paths, validateConfig(c)); return {tunnel: peer, port, note: 'restart the member to apply'}
    }
    case 'run': return runNode(paths)
    case 'supervise': return supervise(paths)
    case 'start': return start(paths)
    case 'stop': return stop(paths)
    case 'install': return install(paths, source)
    case 'uninstall': { const r = await stop(paths); if (process.platform === 'win32' && !paths.sandbox) try { execFileSync('reg.exe', ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], {windowsHide: true, stdio: 'ignore'}) } catch {} return {...r, login_entry_removed: true, kept: 'configuration, key, ledger and job manifests'} }
    case 'status': return local(paths, {type: 'status'})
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
        const params = {root: flags.root, ...(flags.out ? {out: flags.out} : {}), ...(flags.manifest ? {manifest: flags.manifest} : {}), ...(shards > 1 ? {shard: i, shards} : {})}
        const task = {id: `${args[0]}-${group}-${i}`, kind: args[0], params, cls: flags.class ?? 'L1', priority: Number(flags.priority ?? 3), target: flags.target ?? null, operation: flags.operation ?? null, key: flags.key ? `${flags.key}.${i}` : null}
        out.push(await local(paths, flags.local ? {type: 'local', task} : {type: 'propose', cmd: {op: 'submit', task}}))
      }
      return shards === 1 ? out[0] : out
    }
    case 'member': {
      const s = await local(paths, {type: 'status'}), [what, id] = args, m = structuredClone(s.members)
      m.learners = m.learners.filter(x => x !== id)
      if (what === 'add-learner' && !m.voters.includes(id)) m.learners.push(id)
      else if (what === 'promote' && s.members.learners.includes(id)) m.voters.push(id)
      else if (what === 'remove') m.voters = m.voters.filter(x => x !== id)
      else fail('E_INVALID', 'usage: mr fed member add-learner|promote|remove <node> (promote only a learner)')
      return local(paths, {type: 'propose', cmd: {op: 'members', members: m}})
    }
    default: console.log(HELP)
  }
}
