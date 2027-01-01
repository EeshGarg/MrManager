// One federation member: signed peer transport, consensus, local executor, durable outbox and reports. See docs/FEDERATION.md.
// Listens on loopback only; machines are joined by SSH port forwards (encryption, host authentication) and every request AND reply is
// additionally signed with the sending node's own Ed25519 key. No secret is ever shared between machines.
import {createServer, request} from 'node:http'
import {createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify} from 'node:crypto'
import {execFile} from 'node:child_process'
import {existsSync, mkdirSync, readFileSync, readdirSync} from 'node:fs'
import {join} from 'node:path'
import {performance} from 'node:perf_hooks'
import os from 'node:os'
import {promisify} from 'node:util'
import {Raft, RaftStore} from './fedraft.mjs'
import {CLASSES, PEER_COMMANDS, pick} from './fedledger.mjs'
import * as jobs from './fedjobs.mjs'
import {writeJsonAtomic} from './config.mjs'
import {readSecret, writeSecret} from './secrets.mjs'
import {availabilityC} from './mrlan.mjs'
import * as files from './fedfiles.mjs'
import * as msg from './fedmsg.mjs'
import * as rep from './fedreport.mjs'
import {VERSION} from './paths.mjs'
import {LOCK, readBuild, versionWarning} from './fedsync.mjs'
import {OPS} from './ops.mjs'

const exec = promisify(execFile), mono = () => performance.now(), GiB = 1024
const err = (code, message) => Object.assign(Error(message ?? code), {code})
const sha = s => createHash('sha256').update(s).digest('hex')
const BUILD = readBuild(join(import.meta.dirname, '..'))   // read once at the start: the files may be replaced while this process still runs the old ones
const MAX_BODY = 32 * 2 ** 20, SKEW_MS = 300000
const RAFT_TYPES = ['prevote', 'vote', 'append', 'snapshot']
const idRe = /^[a-z0-9][a-z0-9-]{0,31}$/
export const configFile = paths => join(paths.config, 'federation.json')
export const loadFed = paths => { const f = configFile(paths); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null }
export const saveFed = (paths, c) => { mkdirSync(paths.config, {recursive: true}); writeJsonAtomic(configFile(paths), c) }

export function makeIdentity() {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  return {priv: privateKey.export({type: 'pkcs8', format: 'der'}).toString('base64'), pub: publicKey.export({type: 'spki', format: 'der'}).toString('base64')}
}
// Only `init` may create the key. Anywhere else a missing or damaged key file is an error: a silent new identity would be refused by every peer.
export function identity(paths, {create = false, machine = false} = {}) {
  let priv = readSecret(paths, 'federation-key')
  if (!priv && !create) throw err('E_NO_IDENTITY', 'the member key file is missing or damaged. Restore it from a backup. A new key (mr fed init --force) must be trusted again by every member')
  if (!priv) { priv = makeIdentity().priv; writeSecret(paths, 'federation-key', priv, {machine}) }
  return priv
}
const privOf = b64 => createPrivateKey({key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs8'})
export const publicOf = priv => createPublicKey(privOf(priv)).export({type: 'spki', format: 'der'}).toString('base64')
const pubOf = b64 => createPublicKey({key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki'})
export function checkPublicKey(b64) { try { if (pubOf(b64).asymmetricKeyType === 'ed25519') return b64 } catch {} throw err('E_INVALID', 'not an Ed25519 public key') }

// Everything all members must agree on from the start. A node with a different genesis is refused, so two clusters can never mix.
export const genesis = c => sha(JSON.stringify({v: 1, cluster: c.cluster, voters: [...c.voters].sort(), congress: c.congress}))
export function validateConfig(c) {
  if (!idRe.test(c?.id ?? '') || !idRe.test(c.cluster ?? '')) throw err('E_INVALID', 'id and cluster are required')
  if (!Array.isArray(c.voters) || !c.voters.length || !c.voters.every(v => idRe.test(v)) || new Set(c.voters).size !== c.voters.length) throw err('E_INVALID', 'voters')
  if (!c.voters.includes(c.congress)) throw err('E_INVALID', 'congress must name the one voter that hosts CONGRESS')
  for (const [id, p] of Object.entries(c.peers ?? {})) {
    checkPublicKey(p.key)
    const u = p.url ? new URL(p.url) : null
    if (!idRe.test(id) || (u && (u.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(u.hostname)))) throw err('E_INVALID', 'peer urls must be loopback (an SSH forward)')
  }
  return c
}

const canon = (kind, g, from, to, ts, nonce, body) => Buffer.from(['mrfed1', kind, g, from, to, ts, nonce, sha(body)].join('\n'))

export function signedCall({priv, from, to, peerKey, url, gen, message, timeout = 5000, onDate}) {
  const body = JSON.stringify(message), ts = String(Date.now()), nonce = randomUUID()   // serialized now: the state may change while the request waits
  const sig = sign(null, canon('req', gen, from, to, ts, nonce, body), privOf(priv)).toString('base64')
  return new Promise((ok, fail) => {
    const q = request(url + '/fed/v1', {method: 'POST', agent: false, timeout, headers: {'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-fed-from': from, 'x-fed-to': to, 'x-fed-ts': ts, 'x-fed-nonce': nonce, 'x-fed-genesis': gen, 'x-fed-sig': sig}}, res => {
      onDate?.(res.headers.date)   // every version sends one, also with a refusal; never signed and not checked yet: only a hint
      const parts = []; let n = 0
      res.on('data', d => { n += d.length; if (n > MAX_BODY) q.destroy(err('E_TOO_LARGE')); else parts.push(d) })
      res.on('error', fail)
      res.on('end', () => {
        try {
          const text = Buffer.concat(parts).toString('utf8'), s = Buffer.from(String(res.headers['x-fed-sig'] ?? ''), 'base64')
          if (!verify(null, canon('res', gen, to, from, ts, nonce, text), pubOf(peerKey), s)) return fail(err('E_UNAUTHENTICATED', 'the reply is not signed by the expected node'))
          const o = JSON.parse(text)
          if (o.error) fail(err(o.error.code, o.error.message)); else ok(o.result)
        } catch (e) { fail(e) }
      })
    })
    q.on('timeout', () => q.destroy(err('E_TIMEOUT'))); q.on('error', fail); q.end(body)
  })
}

// All logical processors. Windows splits more than 64 into processor groups and Node reports only its own group, although the threads of one
// process are scheduled across all groups (measured on Windows 11: 96 threads kept about 79 of 96 busy next to other load).
export async function logicalCpus() {
  const seen = os.availableParallelism()
  if (process.platform !== 'win32') return seen
  try { const {stdout} = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors'], {windowsHide: true, timeout: 20000}); return Math.max(seen, Number(stdout.trim()) || 0) } catch { return seen }
}
const cpuTimes = () => os.cpus().reduce((a, c) => { const t = Object.values(c.times).reduce((x, y) => x + y, 0); return {idle: a.idle + c.times.idle, total: a.total + t} }, {idle: 0, total: 0})

async function gpus() {
  try { const {stdout} = await exec('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], {windowsHide: true, timeout: 10000}); return stdout.trim().split('\n').slice(0, 8).map(l => { const [name, mem] = l.split(','); return {name: name.trim(), mem_mib: Number(mem)} }) } catch { return null }
}
// Repositories under the owner's roots whose origin is on the owner's allow-list. Others are only counted, never named.
export async function discoverRepos({roots = [], allow = []}) {
  const found = []; let unregistered = 0
  const git = (dir, ...a) => exec('git', ['-C', dir, ...a], {windowsHide: true, timeout: 15000}).then(r => r.stdout.trim(), () => null)
  for (const r of roots) for (const e of existsSync(r) ? readdirSync(r, {withFileTypes: true}) : []) {
    const dir = join(r, e.name)
    if (!e.isDirectory() || !existsSync(join(dir, '.git'))) continue
    const url = await git(dir, 'remote', 'get-url', 'origin'), slug = url?.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1]
    if (!slug || !allow.some(a => a.toLowerCase() === slug.toLowerCase())) { unregistered++; continue }
    const st = await git(dir, 'status', '--porcelain', '--untracked-files=no')
    found.push({repo: slug.replace('/', '.'), branch: await git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), head: await git(dir, 'rev-parse', 'HEAD'), dirty: st === null ? null : st !== ''})
  }
  return {found, unregistered}
}

export class FedNode {
  // opts (tests): timing, pollMs, minuteMs, now, free, memTotal, runJob
  constructor({cfg, priv, dir, opts = {}}) {
    this.cfg = validateConfig(cfg); this.priv = priv; this.pub = publicOf(priv); this.dir = dir; this.opts = opts; this.gen = genesis(cfg)
    this.now = opts.now ?? (() => Date.now())
    mkdirSync(dir, {recursive: true})
    this.store = new RaftStore(join(dir, 'federation.sqlite'), {log: (event, detail) => this.log(event, detail), slowMs: opts.slowCommitMs, slowEveryMs: opts.slowEveryMs})
    const g = this.store.get('genesis')
    if (g && g !== this.gen) { this.store.close(); throw err('E_CONFLICT', 'this data directory belongs to another cluster definition') }
    this.tally = {...rep.newTally(this.now()), ...this.store.get('tally')}   // counters for the hourly report; before the first write, which logs when it is slow
    if (!g) this.store.set('genesis', this.gen)
    this.raft = new Raft({id: cfg.id, voters: cfg.voters, store: this.store, timing: opts.timing, preferred: cfg.preferred === true, send: (p, m) => this.call(p, {type: 'raft', m}), onChange: () => this.changed(), mayVote: p => this.cfg.peers?.[p]?.voter === true})
    this.born = Date.now(); this.restUntil = 0; this.sized = null
    this.nonces = new Map(); this.contact = {}; this.running = new Map(); this.local = []; this.lastRole = null; this.timers = []; this.refused = 0; this.escalated = new Set(); this.slowSeen = {}; this.usualAge = {}
    this.build = opts.build ?? BUILD; this.heldUntil = 0
    this.sends = []; this.marks = []; this.heard = {}; this.noteReports()
    this.logical = opts.logical ?? os.availableParallelism(); this.load = opts.load ?? null; this.cpuAt = cpuTimes(); this.listings = new Map()
    this.begun = {at: mono(), wall: this.now()}; this.callError = {}; this.sshExit = {}; this.reported = {}   // per peer: why the link is down, and when that was last logged
  }
  log(event, detail = {}) { rep.count(this.tally, new Date(this.now()).toISOString(), event, detail); (this.opts.log ?? (o => console.log(JSON.stringify(o))))({at: new Date(this.now()).toISOString(), node: this.cfg.id, event, ...detail}) }
  // When the scheduler last heard each member, as far as this member can prove it: a report that follows one of its own in the ledger came after that one was
  // sent. Only the order counts, so neither another machine's clock nor a ledger copy that is still catching up can make a report look newer than it is.
  noteReports() {
    const {nodes} = this.raft.state, me = nodes[this.cfg.id]
    if (me?.sent && me.seen !== this.marks.at(-1)?.seen) this.marks = [...this.marks.slice(-19), {seen: me.seen, sent: me.sent, at: this.sends.find(x => x.sent === me.sent)?.at ?? -Infinity}]   // -Infinity: sent before this start
    for (const [id, n] of Object.entries(nodes)) if (id !== this.cfg.id && n.seen !== this.heard[id]?.seen) this.heard[id] = {seen: n.seen, mark: this.marks.findLast(x => x.seen < n.seen) ?? this.heard[id]?.mark}
  }
  // Null when this member's own last contact is newer, or when nothing is proved.
  reportedAfter(id) { const m = this.heard[id]?.mark, c = this.contact[id]; return m && !(c && c.at >= m.at) ? m.sent : null }
  // Whether that member's record in the ledger is one of its last few: a member that is linked here may still not reach the scheduler.
  reportsNow(id) { return mono() - (this.heard[id]?.mark?.at ?? -Infinity) < 3 * (this.opts.minuteMs ?? 60000) }
  changed() {
    if (!this.raft?.state || !this.heard) return
    this.noteReports()
    const s = this.raft.role + '|' + this.raft.leader
    if (s !== this.lastRole) { this.lastRole = s; const before = this.lastLeader ?? null; this.lastLeader = this.raft.leader; this.log('scheduler', {role: this.raft.role, scheduler: this.raft.leader, before, term: this.raft.term}) }
  }

  // ---- transport ----
  async call(to, message, timeout, onDate) {
    const p = this.cfg.peers?.[to]
    if (!p?.url) throw err('E_UNREACHABLE', 'peer is not configured')
    const t0 = mono(), took = outcome => this.slow(to, 'out', message, mono() - t0, {outcome})
    const r = await signedCall({priv: this.priv, from: this.cfg.id, to, peerKey: p.key, url: p.url, gen: this.gen, message, timeout: timeout ?? this.opts.rpcTimeout, onDate})
      .catch(e => { took(e.code ?? 'error'); const m = String(e.message || e.code); this.callError[to] = (e.code && !m.includes(e.code) ? e.code + ': ' + m : m).slice(0, 300); throw e })
    took('ok'); this.seen(to); return r
  }
  // Consensus messages and pings should take milliseconds; others may wait for a commit or move files and are not judged. 'out': the round trip
  // of our request. 'in': how old the peer's request was when we got to it (network, or this member too busy to read it), beyond
  // what is usual for this peer: the two clocks may differ by seconds. The usual age follows a changed clock by 10 ms a request.
  // At most one line per peer and direction a minute, with the number left out in between.
  slow(peer, way, message, ms, more = {}) {
    if (!['raft', 'ping'].includes(message?.type)) return
    if (way === 'in') { const usual = this.usualAge[peer] = Math.min(ms, (this.usualAge[peer] ?? ms) + 10); ms -= usual }
    if (!(ms > (this.opts.slowMs ?? 2000))) return
    const last = this.slowSeen[way + peer] ??= {at: -Infinity, left: 0}
    if (mono() - last.at < (this.opts.slowEveryMs ?? 60000)) { last.left++; return }
    this.log('slow_request', {peer, way, type: RAFT_TYPES.includes(message.m?.type) ? message.m.type : message.type, ms: Math.round(ms), ...more, suppressed: last.left})
    last.at = mono(); last.left = 0
  }
  seen(id) {
    const c = this.contact[id], t = mono(), gap = this.opts.lostMs ?? 15000
    if (!c || t - c.at > gap) this.log(c ? 'peer_reconnected' : 'peer_connected', {peer: id})
    this.contact[id] = {at: t, wall: this.now(), since: c && t - c.at <= gap ? c.since : this.now()}
    delete this.callError[id]; delete this.sshExit[id]; delete this.reported[id]
  }
  // Contact is remembered since this member started, so 'never_connected' and its 'since' also count from that start.
  link(id) {
    const c = this.contact[id], p = this.cfg.peers?.[id], last_contact = c ? new Date(c.wall).toISOString() : null
    if (c && mono() - c.at < (this.opts.lostMs ?? 15000)) return {connected: true, last_contact, since: new Date(c.since).toISOString()}
    const ssh = this.sshExit[id], why = !p ? 'not trusted on this machine' : !p.url ? 'no url configured for this peer' : [ssh && 'last ssh exit: ' + ssh, this.callError[id]].filter(Boolean).join('; ')
    return {connected: false, last_contact, down: {state: c ? 'down' : 'never_connected', since: new Date((c ?? this.begun).wall).toISOString(), reason: why || null}}
  }
  // How far each peer's clock is from this one (positive: ahead). `ms` only from a peer that proved who it is: the time inside its signed reply, or for an older
  // version, which sends none, the Date header of that reply (right to about a second). What any other answer claims is `unsigned_ms`.
  async clocks() {
    const ask = async id => {
      const sent = Date.now(); let header = NaN
      const r = await this.call(id, {type: 'ping'}, 5000, d => { header = Date.parse(d ?? '') + 500 }).catch(() => null), middle = (sent + Date.now()) / 2
      const ahead = at => Number.isFinite(at) ? Math.round(at - middle) : null
      return [id, r ? {ms: ahead(r.now ?? header)} : {ms: null, unsigned_ms: ahead(header)}]
    }
    return Object.fromEntries(await Promise.all(Object.keys(this.cfg.peers ?? {}).map(ask)))
  }
  // One line per outage, repeated hourly while it lasts, or after 5 minutes when the reason has changed.
  checkLinks() {
    const t = mono(), gap = this.opts.lostMs ?? 15000
    if (!(t - this.checked < gap / 2)) this.fresh = t   // just started, or this machine slept: the peers get time to answer before any is called down
    this.checked = t
    if (t - this.fresh < gap) return
    for (const id of Object.keys(this.cfg.peers ?? {})) {
      const {down} = this.link(id)
      const r = this.reported[id]
      if (!down || (r && t - r.at < (down.reason === r.reason ? 3600000 : 300000))) continue
      this.reported[id] = {at: t, reason: down.reason}; this.log('peer_down', {peer: id, ...down})
    }
  }
  authenticate(h, body) {
    const from = String(h['x-fed-from'] ?? ''), ts = String(h['x-fed-ts'] ?? ''), nonce = String(h['x-fed-nonce'] ?? '')
    const key = from === this.cfg.id ? this.pub : Object.hasOwn(this.cfg.peers ?? {}, from) ? this.cfg.peers[from].key : null
    if (!key || h['x-fed-to'] !== this.cfg.id || !/^[0-9a-f-]{36}$/.test(nonce)) throw err('E_UNAUTHENTICATED')
    if (!verify(null, canon('req', String(h['x-fed-genesis']), from, this.cfg.id, ts, nonce, body), pubOf(key), Buffer.from(String(h['x-fed-sig'] ?? ''), 'base64'))) throw err('E_UNAUTHENTICATED')
    if (h['x-fed-genesis'] !== this.gen) throw err('E_CONFLICT', 'different cluster definition')
    if (!(Math.abs(Date.now() - Number(ts)) <= SKEW_MS)) throw err('E_UNAUTHENTICATED', 'clock differs by more than 5 minutes')
    if (this.nonces.has(nonce)) throw err('E_UNAUTHENTICATED', 'replayed request')
    this.nonces.set(nonce, Date.now())
    if (this.nonces.size > 20000) for (const [n, t] of this.nonces) if (Date.now() - t > 2 * SKEW_MS) this.nonces.delete(n)
    return {from, ts, nonce}
  }
  listen() {
    this.server = createServer((q, s) => {
      const parts = []; let n = 0
      q.on('data', d => { n += d.length; if (n > MAX_BODY) q.destroy(); else parts.push(d) })
      q.on('error', () => {})
      q.on('end', async () => {
        const body = Buffer.concat(parts).toString('utf8')
        let a
        try { if (q.method !== 'POST' || q.url !== '/fed/v1') throw err('E_UNSUPPORTED'); a = this.authenticate(q.headers, body) }
        catch (e) { this.refused++; s.writeHead(401).end(); return }
        let out
        try { const m = JSON.parse(body); if (a.from !== this.cfg.id) { this.seen(a.from); this.slow(a.from, 'in', m, Date.now() - Number(a.ts)) } out = {result: await this.dispatch(a.from, m, Number(a.ts)) ?? null} } catch (e) { out = {error: {code: e.code ?? 'E_INTERNAL', message: String(e.message).slice(0, 300)}} }
        const text = JSON.stringify(out)
        s.writeHead(200, {'content-type': 'application/json', 'x-fed-sig': sign(null, canon('res', this.gen, this.cfg.id, a.from, a.ts, a.nonce, text), privOf(this.priv)).toString('base64')}).end(text)
      })
    })
    return new Promise((ok, fail) => { this.server.once('error', fail); this.server.listen(this.cfg.port ?? 48750, '127.0.0.1', () => { this.port = this.server.address().port; ok(this.port) }) })
  }
  async dispatch(from, m, ts = Date.now()) {
    const self = from === this.cfg.id   // signed with this node's own key: the local owner CLI
    if (m.type === 'raft') return this.raft.receive(from, m.m)
    if (m.type === 'propose') {
      if (!self && (!PEER_COMMANDS.includes(m.cmd?.op) || m.cmd.node !== from)) throw err('E_FORBIDDEN', 'a node may only act for itself')
      return self ? this.proposeSoon({...m.cmd, node: this.cfg.id}) : this.admit(m.cmd) ?? this.raft.propose(m.cmd)   // forwarded once, never relayed again
    }
    if (m.type === 'ping') return {id: this.cfg.id, version: VERSION, now: Date.now(), ...this.build}
    if (m.type === 'files' || m.type === 'chunk' || m.type === 'filehash') return files.serve(this, from, m)
    if (m.type === 'accepts') return {ok: this.raft.accepts(m.node)}
    if (m.type === 'daemon') {
      if (ts < this.born) throw err('E_BUSY', 'this member just restarted: send the request again')   // seen requests are forgotten at a restart, so an older one could be a replay
      return this.serveDaemon(from, m)
    }
    if (!self) throw err('E_FORBIDDEN')
    if (m.type === 'status') return this.status()
    if (m.type === 'clocks') return this.clocks()
    if (m.type === 'tasks') return Object.values(this.raft.state.tasks).slice(-200)
    if (m.type === 'reports') return this.raft.state.reports[m.name] ?? []
    if (m.type === 'records') return Object.values(this.raft.state.records).filter(r => !m.kind || r.type === m.kind)
    if (m.type === 'tell') return this.tell(m.record)
    if (m.type === 'inbox') return this.inbox(m)
    if (m.type === 'ack') return this.ack(m.key, m.note)
    if (m.type === 'hold') return this.hold(m.ms)
    if (m.type === 'local') return this.submitLocal(m.task)
    if (m.type === 'promotable') return this.promotable(m.node)
    if (m.type === 'daemon_call') return this.cfg.congress === this.cfg.id ? this.serveDaemon(from, m) : this.call(this.cfg.congress, {type: 'daemon', op: m.op, input: m.input, project: m.project}, 60000)
      // Passed on unchanged, this code would tell the caller that its own member is not running.
      .catch(e => { throw e.code === 'ECONNREFUSED' ? err('E_UNREACHABLE', `the CONGRESS host '${this.cfg.congress}' cannot be reached: its link is down`) : e })
    throw err('E_UNSUPPORTED')
  }

  // ---- commands ----
  // The leader's checks before a command enters the log. They are not ledger rules, so members of different versions still apply the log alike.
  admit(c) {
    const st = this.raft.state, r = c?.record, x = c?.op === 'record' ? st.records[r?.type + '/' + r?.key] : null
    if (x && r.type === 'directive' && x.node !== c.node) return {ok: false, code: 'E_FORBIDDEN', detail: 'only the machine that published a directive or message may change it'}
    const grows = c?.op === 'submit' ? !st.tasks[c.task?.id] : c?.op === 'record' ? !x : c?.op === 'report'
    if (!grows) return null
    if (!this.sized || mono() - this.sized.at > (this.opts.sizeMs ?? 30000)) this.sized = {at: mono(), n: Buffer.byteLength(JSON.stringify(st))}
    return this.sized.n > (this.opts.maxState ?? 24 * 2 ** 20) ? {ok: false, code: 'E_LIMIT', detail: 'the shared ledger is full'} : null   // a snapshot must fit into one request (MAX_BODY)
  }
  // Before a promotion every voter must be reachable and accept the new voter: otherwise one that misses the change could later refuse it for good.
  async promotable(id) {
    const refused = []
    for (const v of this.raft.members().voters) {
      let ok
      try { ok = v === this.cfg.id ? this.raft.accepts(id) : (await this.call(v, {type: 'accepts', node: id})).ok } catch (e) { ok = e.code === 'E_UNSUPPORTED' || e.code === 'E_FORBIDDEN' }   // an older version accepts every trusted peer
      if (!ok) refused.push(v)
    }
    return {ok: !refused.length, refused}
  }
  async propose(cmd) {
    const c = {id: randomUUID(), node: this.cfg.id, ...cmd}
    if (this.raft.role === 'leader') return this.admit(c) ?? this.raft.propose(c)
    if (!this.raft.leader) throw err('E_NO_QUORUM', 'no global scheduler: a majority of voters is not connected')
    return this.call(this.raft.leader, {type: 'propose', cmd: c}, this.opts.proposeTimeout ?? 20000)
  }
  // Owner commands wait out a short scheduler change (one machine restarting). Same command id every time, so it is applied once.
  async proposeSoon(cmd) {
    const c = {id: randomUUID(), ...cmd}, until = mono() + (this.opts.patience ?? 15000)
    for (;;) try { return await this.propose(c) } catch (e) {
      if (!['E_NOT_LEADER', 'E_LEADER_LOST', 'E_NO_QUORUM'].includes(e.code) || this.stopping || mono() > until) throw e
      await new Promise(r => setTimeout(r, 250))
    }
  }
  // Results and reports go through a durable outbox, so they survive disconnection and restarts and are applied exactly once.
  later(cmd, task = null) { const c = {id: randomUUID(), node: this.cfg.id, ...cmd}; this.store.outboxAdd(c.id, task, c) }
  async flush() {
    if (this.flushing || !this.raft.leader) return
    this.flushing = true
    try {
      for (const r of this.store.outbox()) {
        const x = await this.propose(r.cmd)
        if (x?.ok === false) this.log('reconcile_refused', {op: r.cmd.op, code: x.code})
        this.store.outboxDrop(r.seq)
      }
    } catch {} finally { this.flushing = false }
  }

  // ---- messages ---- (lib/fedmsg.mjs)
  // Without a scheduler the message waits in the outbox. The command id stays the same, so it is applied once however often it is sent.
  async tell(record) {
    const cmd = {id: randomUUID(), node: this.cfg.id, op: 'record', record: {...record, rev: 0}}
    try { return await this.proposeSoon(cmd) } catch (e) {
      if (!['E_NO_QUORUM', 'E_NOT_LEADER', 'E_LEADER_LOST', 'E_TIMEOUT', 'E_UNREACHABLE', 'ECONNREFUSED', 'ECONNRESET'].includes(e.code)) throw e
      this.later(cmd); return {ok: true, queued: true}
    }
  }
  // Read state is local (a list in this member's store); the receipt tells the sender. A reminder (higher n) makes an unanswered message unread again.
  inbox({mark = false, unread = false} = {}) {
    const st = this.raft.state, me = this.cfg.id, read = this.store.get('read') ?? {}, all = Object.values(st.records).filter(r => msg.isMessage(r) && (['all', me].includes(r.body?.to) || r.node === me))
    const answered = new Set(all.filter(r => r.node === me && r.body?.re).map(r => r.body.re))
    const fresh = r => r.node !== me && !(read[r.key] >= (r.body?.n ?? 0)) && !(r.key in read && (answered.has(r.key) || msg.receipt(st, r.key, me)?.state === 'answered'))
    const out = all.filter(r => !unread || fresh(r)).map(r => ({key: r.key, from: r.node, ...r.body, ...(r.node === me ? {} : {unread: fresh(r)})}))
    if (mark) {
      const now = all.filter(fresh)
      for (const r of now) { if (r.body?.receipt === true && !(r.key in read)) this.later({op: 'record', record: msg.receiptRecord(me, r.key, 'read')}); read[r.key] = r.body?.n ?? 0 }
      if (now.length) this.store.set('read', read)
    }
    return out
  }
  ack(key, note) {
    if (!msg.addressed(this.raft.state, this.cfg.id).some(r => r.key === key)) throw err('E_NOT_FOUND', 'no such message to this member')
    this.store.set('read', {...this.store.get('read'), [key]: this.raft.state.records['directive/' + key].body.n ?? 0})
    this.later({op: 'record', record: msg.receiptRecord(this.cfg.id, key, 'answered', note ? String(note).slice(0, 500) : null)})
    return {ok: true, key}
  }
  async mail() {
    if (this.mailing || !this.raft.leader) return
    this.mailing = true
    try {
      const st = this.raft.state, me = this.cfg.id
      for (const record of msg.undelivered(st, me)) await this.propose({op: 'record', record})
      const {remind, escalate} = msg.chase(st, me, this.opts.messages)
      for (const record of remind) { const x = await this.propose({op: 'record', record}); if (x?.ok) this.log('message_reminder', {key: record.key, n: record.body.n}) }
      for (const w of escalate) if (!this.escalated.has(w.key + w.to)) { this.escalated.add(w.key + w.to); this.log('message_unanswered', {key: w.key, to: w.to, state: w.state}) }
    } catch (e) { if (!['E_NO_QUORUM', 'E_NOT_LEADER', 'E_TIMEOUT', 'E_LEADER_LOST', 'E_UNREACHABLE', 'ECONNREFUSED', 'ECONNRESET'].includes(e.code)) throw e } finally { this.mailing = false }
  }
  // For the owner: who does not answer, and whether the machine is away or only its reader is silent.
  unanswered(peers) {
    const st = this.raft.state
    return msg.chase(st, this.cfg.id, this.opts.messages).escalate.map(w => ({key: w.key, to: w.to, state: w.state, minutes: Math.round((st.t - w.since) / 60000), reminders: w.reminders,
      cause: !peers[w.to]?.connected ? 'the machine is not connected' : !w.receipts ? 'connected; its version sends no receipts, and nobody has answered' : w.state === 'read' ? 'read there, not answered' : w.state === 'delivered' ? 'the machine has it; nobody there has read it' : 'connected, not confirmed yet'}))
  }

  // The governing daemon (CONGRESS, work queue, compute queue, approved shared knowledge) runs on one machine. Other members reach it through
  // that machine's member, only for projects its owner listed for them (`daemon_allow`), with that project's own rights: never owner operations.
  async serveDaemon(from, m) {
    if (this.cfg.congress !== this.cfg.id || !this.opts.daemon) throw err('E_UNAVAILABLE', 'CONGRESS is not hosted here')
    const grant = (this.cfg.daemon_allow?.[from] ?? []).find(g => g.project === m.project)
    if (!grant && from !== this.cfg.id) throw err('E_FORBIDDEN', 'the owner of the CONGRESS host has not allowed this project for this machine')
    if (typeof m.op !== 'string' || (m.input !== undefined && (typeof m.input !== 'object' || m.input === null || Array.isArray(m.input)))) throw err('E_INVALID')
    const t0 = mono(), answer = this.opts.daemon({op: m.op, input: m.input ?? {}, project: m.project, root: grant?.root ?? null})
    this.store.mark('daemon_bridge ' + (Object.hasOwn(OPS, m.op) ? m.op : 'unknown'), mono() - t0)   // the part that ran before its first wait
    return answer
  }

  // ---- resources ----
  sampleLoad() {
    if (this.opts.load != null) return
    const n = cpuTimes(), d = n.total - this.cpuAt.total
    if (d > 0) { this.load = 1 - (n.idle - this.cpuAt.idle) / d; this.cpuAt = n }
  }
  capacity() {
    const L = this.cfg.limits ?? {}, total = this.opts.memTotal ?? Math.floor(os.totalmem() / 2 ** 20), free = this.opts.free?.() ?? Math.floor(os.freemem() / 2 ** 20)
    const reserve = Math.max(2 * GiB, L.reserve_mib ?? 0), inUse = total - free, up = pct => Math.max(0, Math.min(Math.floor(total * pct / 100) - inUse, free - reserve))
    const ceiling = Math.max(1, Math.floor(this.logical * 0.9))   // all programs together: the machine stays usable and consensus keeps its CPU
    const cap = Math.max(1, Math.min(L.max_threads ?? Infinity, ceiling))
    const used = [...this.running.values()].reduce((n, r) => n + r.cpus, 0), others = this.load == null ? 0 : Math.max(0, Math.round(this.load * this.logical) - used)
    return {mem_total: total, mem_free: free, reserve_mib: reserve, mem_mib: up(L.mem_preferred_pct ?? 70), mem_hard_mib: up(L.mem_max_pct ?? 90),
      cpus: Math.max(0, Math.min(cap - used, ceiling - used - others)), cap, cpu_logical: this.logical, cpu_load: this.load == null ? null : Math.round(this.load * 100) / 100}
  }
  window() {
    const sch = this.cfg.schedule ?? {always: true}   // 24/7 unless the owner sets a window
    return availabilityC({schedule: {[this.cfg.id]: sch}}, this.cfg.id, Math.floor(this.now() / 1000))
  }
  // Preferred memory use is 70%. Only priority 0-1 work may go up to the 90% ceiling.
  offer() {
    if (mono() < this.restUntil || mono() < this.heldUntil) return null
    const o = this.offerAt('mem_mib'), h = this.offerAt('mem_hard_mib'), st = this.raft.state
    const urgent = h && pick(st, this.cfg.id, h)
    return urgent && urgent.priority <= 1 && !(o && pick(st, this.cfg.id, o)?.id === urgent.id) ? h : o
  }
  offerAt(field) {
    const c = this.capacity(), w = this.window(), slots = (this.cfg.limits?.max_jobs ?? 1) - this.running.size
    if (!w.available || (w.minutes_left != null && w.minutes_left <= 5) || slots <= 0 || c.cpus < 1 || c[field] <= 0) return null
    return {kinds: this.cfg.limits?.kinds ?? [], max_class: this.cfg.limits?.max_class ?? 'L1', mem_mib: c[field], cpus: c.cpus}
  }
  async advertise() {
    const c = this.capacity(), w = this.window()
    this.hw ??= {cpu_model: os.cpus()[0]?.model?.trim() ?? null, gpus: await gpus(), platform: process.platform, arch: process.arch}
    const sent = new Date(this.now()).toISOString(); this.sends = [...this.sends.slice(-19), {sent, at: mono()}]
    await this.propose({op: 'node', info: {...this.hw, sent, version: VERSION, commit: this.build.commit, dirty: this.build.dirty, receipts: 1, started: new Date(this.begun.wall).toISOString(), cpu_logical: c.cpu_logical, cpu_visible: c.cpu_logical, cpu_cap: c.cap, cpu_load: c.cpu_load, mem_total_mib: c.mem_total, mem_free_mib: c.mem_free, reserve_mib: c.reserve_mib,
      kinds: this.cfg.limits?.kinds ?? [], max_class: this.cfg.limits?.max_class ?? 'L1', available: w.available, running: this.running.size}})
  }

  // ---- executor ----
  // Before an update: start no new work for `ms`, let a claim that is under way end, then say whether anything runs or waits here.
  async hold(ms) {
    this.heldUntil = mono() + Math.max(0, Math.min(3600000, Number(ms) || 0))
    while (ms && this.working) await new Promise(r => setTimeout(r, 20))
    return {ok: true, busy: this.running.size + this.local.length > 0}
  }
  async work() {
    if (this.working || this.stopping) return
    this.working = true
    try {
      await this.flush()
      const mine = Object.values(this.raft.state.tasks).filter(x => x.state === 'claimed' && x.node === this.cfg.id && x.kind !== LOCK && !this.running.has(x.id) && !this.store.outboxHas(x.id))
      if (this.raft.leader) for (const x of mine) if ((await this.propose({op: 'release', task: x.id, fence: x.fence}))?.ok) this.log('orphan_released', {task: x.id})   // left over from a restart; refused if it has just ended
      const offer = this.offer()
      if (!offer) return
      if (this.local.length) { const x = this.local.shift(); this.execute(x, null).catch(() => {}); return }
      if (!this.raft.leader || !pick(this.raft.state, this.cfg.id, offer)) return
      const ttl = this.opts.ttl ?? 60000, t0 = mono()
      const r = await this.propose({op: 'claim', offer, ttl})
      if (r?.task) this.execute(r.task, {ttl, deadline: t0 + ttl}).catch(e => this.log('executor_error', {message: String(e.message).slice(0, 200)}))
    } catch (e) { if (!['E_NO_QUORUM', 'E_NOT_LEADER', 'E_TIMEOUT', 'E_LEADER_LOST', 'E_UNREACHABLE', 'ECONNREFUSED', 'ECONNRESET'].includes(e.code)) this.log('work_error', {code: e.code ?? null, message: String(e.message).slice(0, 200)}) } finally { this.working = false }
  }
  // Runs one task. With a lease, the deadline is measured on THIS machine from before the claim was sent, and the work is stopped a tenth of
  // the lease before it: the check below runs only now and then, and stopping a job takes time. So the work has ended before the
  // scheduler gives the task to someone else: the work is aborted first.
  async execute(task, lease) {
    const ac = new AbortController(), cpus = Math.max(1, Math.min(this.capacity().cpus, Math.max(task.need?.cpus ?? 1, this.cfg.limits?.max_threads ?? this.logical)))
    const row = {cpus, progress: null, operation: task.operation ?? null, started: this.now(), local: !lease}
    this.running.set(task.id, row); this.log('task_started', {task: task.id, kind: task.kind, local: !lease})
    let why = null, renewing = false, nextRenew = mono() + (lease?.ttl ?? 0) / 3
    const margin = (lease?.ttl ?? 0) / 10
    const guard = setInterval(() => {
      if (lease && mono() >= lease.deadline - margin) { why = 'lease_lost'; return ac.abort() }
      if (!this.window().available) { why = 'window_closed'; return ac.abort() }
      const c = this.capacity()
      if (c.mem_free < 2 * GiB || c.mem_total - c.mem_free > c.mem_total * (this.cfg.limits?.mem_max_pct ?? 90) / 100) { why = 'memory_floor'; return ac.abort() }
      if (lease && !renewing && mono() >= nextRenew) {
        renewing = true
        const sent = mono()
        this.propose({op: 'renew', task: task.id, fence: task.fence, progress: row.progress}).then(r => { if (r?.ok) { lease.deadline = sent + lease.ttl; nextRenew = sent + lease.ttl / 3 } else { why = 'fenced'; ac.abort() } }, () => { nextRenew = mono() + lease.ttl / 12 }).finally(() => { renewing = false })
      }
    }, Math.min(1000, (lease?.ttl ?? 4000) / 20))
    let out
    try {
      const run = this.opts.runJob ?? ((t, o) => { const p = jobs.plan(t, this.cfg); return p.kind === 'fetch_tree' ? files.fetchTree(this, p, o) : jobs.run(p, o) })
      out = await run(task, {id: task.id, dir: join(this.dir, 'jobs'), threads: cpus, signal: ac.signal, onProgress: p => { row.progress = p }})
    } catch (e) { out = {success: false, result: {error: e.code ?? 'E_INTERNAL', ...(why ? {why} : {})}} } finally { clearInterval(guard) }
    if (this.stopping) return   // released as an orphan on the next start (or by lease expiry)
    if (row.progress) row.last = row.progress
    if (why === 'memory_floor') this.restUntil = mono() + (this.opts.restMs ?? 300000)   // a returned task does not use up an attempt: pause instead of taking it straight back
    if (lease) {
      if (why === 'window_closed' || why === 'memory_floor') this.later({op: 'release', task: task.id, fence: task.fence}, task.id)
      else if (why !== 'lease_lost' && why !== 'fenced') this.later({op: 'finish', task: task.id, fence: task.fence, success: out.success, result: out.result}, task.id)
    } else this.later({op: 'record', record: {type: 'local_run', key: task.id, cls: task.cls, body: {kind: task.kind, success: out.success, result: out.result, why}}})
    if (row.operation) this.operationReport(row.operation, {state: why ?? (out.success ? 'done' : 'failed'), task: task.id, ...out.result})
    this.running.delete(task.id); this.log('task_ended', {task: task.id, success: out.success, why, ...(out.success ? {} : {code: out.result?.error})})
    await this.flush()
    return out
  }
  // Safe local work: pinned to this machine by construction, so it can never be duplicated elsewhere and needs no quorum.
  submitLocal(t) {
    const task = {...t, id: t?.id ?? 'local-' + randomUUID(), cls: t?.cls ?? 'L1'}
    if (!CLASSES.includes(task.cls)) throw err('E_CLASSIFIED')
    if (!this.opts.runJob) jobs.plan(task, this.cfg)
    if (this.running.has(task.id) || this.local.some(x => x.id === task.id)) return {ok: true, id: task.id, duplicate: true}
    if (this.local.length >= 100) throw err('E_LIMIT')
    this.local.push(task)
    return {ok: true, id: task.id}
  }

  // ---- reports ----
  operationReport(name, body) { this.later({op: 'report', report: {scope: 'operation', name, slot: Math.floor(this.now() / (this.opts.minuteMs ?? 60000)), body}}) }
  minute() {
    for (const [id, r] of this.running) if (r.operation) this.operationReport(r.operation, {state: 'running', task: id, ...(r.progress ?? {})})
    this.store.set('tally', this.tally); this.advertise().catch(() => {})
  }
  // Written once per hour, never two at a time (start). What happens afterwards, also before a restart in the same hour, belongs to the next report (lib/fedreport.mjs).
  async hourly(slot = Math.floor(this.now() / 3600000)) {
    if (!rep.due(this.tally, slot)) return
    const r = this.cfg.repos ? await discoverRepos(this.cfg.repos) : {found: [], unregistered: 0}
    const disks = await rep.disks(this.dir, this.cfg.roots), net = await (this.opts.net ?? rep.netTotals)()
    if (this.stopping) return
    for (const x of r.found) this.later({op: 'record', record: {type: 'repo', key: this.cfg.id + ':' + x.repo, cls: 'L1', body: x}})
    const st = this.raft.state, m = this.raft.members(), now = this.now(), queued = Object.values(st.tasks).filter(x => x.state === 'queued')
    const base = {repos: r.found.length, unregistered: r.unregistered, running: this.running.size, scheduler: this.raft.leader, unanswered: msg.chase(st, this.cfg.id, this.opts.messages).escalate.length}
    const body = rep.build(base, this.tally, {now, version: VERSION, capacity: this.capacity(), disks, net, peers: [...m.voters, ...m.learners].filter(x => x !== this.cfg.id).map(x => this.link(x).connected),
      active: [...this.running].map(([task, x]) => ({task, operation: x.operation})), pending: {queued: queued.length, for_this_member: queued.filter(x => x.target === this.cfg.id).length, local: this.local.length, outbox: this.store.outboxCount()}})
    this.later({op: 'report', report: {scope: 'portfolio', name: 'hourly', slot, body}})
    this.tally = rep.nextTally(this.tally, now, slot, net); this.store.set('tally', this.tally)
  }

  status() {
    const st = this.raft.state, m = this.raft.members(), count = {}, w = this.window()
    for (const x of Object.values(st.tasks)) count[x.state] = (count[x.state] ?? 0) + 1
    const peers = Object.fromEntries([...new Set([...m.voters, ...m.learners, ...Object.keys(this.cfg.peers ?? {})])].filter(x => x !== this.cfg.id).map(x => [x, {trusted: !!this.cfg.peers?.[x], ...this.link(x), reported_after: this.reportedAfter(x), reports_now: this.reportsNow(x)}]))

    const up = m.voters.filter(v => v === this.cfg.id || peers[v]?.connected).length
    return {id: this.cfg.id, version: VERSION, pid: process.pid, started: new Date(this.begun.wall).toISOString(), ...this.build, version_warning: versionWarning(st), cluster: this.cfg.cluster, genesis: this.gen.slice(0, 12), alerts: [...this.raft.alerts.values()], role: this.raft.role, scheduler: this.raft.leader, term: this.raft.term, scheduling: !!this.raft.leader,
      quorum: {need: this.raft.majority(), voters_connected: up, automatic_failover: m.voters.length >= 3}, members: m, congress: this.cfg.congress, peers, unanswered: this.unanswered(peers), tasks: count, outbox: this.store.outboxCount(), refused_requests: this.refused,
      capacity: this.capacity(), window: {available: w.available, reason: w.reason}, running: [...this.running].map(([id, r]) => ({id, local: r.local, operation: r.operation, progress: r.progress})), nodes: st.nodes, log: {commit: this.raft.commit, last: this.raft.last}}
  }

  async start() {
    await this.listen(); this.raft.start()
    if (!this.opts.logical) logicalCpus().then(n => { this.logical = n })
    const every = (ms, fn) => this.timers.push(setInterval(() => { Promise.resolve().then(fn).catch(e => this.log('timer_error', {message: String(e.message).slice(0, 200)})) }, ms))
    let sampled = mono(), failed = null, advertised = null, reporting = false
    every(this.opts.pollMs ?? 3000, () => { this.sampleLoad(); const c = this.capacity(), t = mono(); rep.sample(this.tally, {cpu: this.load, ram: 1 - c.mem_free / c.mem_total, ms: t - sampled, now: this.now()}); sampled = t; return this.work() })
    every(this.opts.minuteMs ?? 60000, () => this.minute())
    every(this.opts.pollMs ?? 3000, () => this.mail())
    every(this.opts.pollMs ?? 3000, () => this.checkLinks())
    // A blocked event loop (synchronous disk or child process work, a starved or suspended process) stops answers and timers alike: record it.
    // Its absence in a log next to unanswered requests points at the path between the machines instead.
    const lagEvery = this.opts.lagEveryMs ?? 500
    // Lags of 5 s and more are always logged, shorter ones once a minute: a busy machine must not fill the log.
    let beat = mono(), lagAt = -Infinity, lagLeft = 0
    every(lagEvery, () => {
      const ms = mono() - beat - lagEvery; beat = mono()
      if (!(ms > (this.opts.lagMs ?? 1000))) return
      if (ms < (this.opts.lagAlwaysMs ?? 5000) && mono() - lagAt < (this.opts.slowEveryMs ?? 60000)) { lagLeft++; return }
      const s = this.store.last   // the last synchronous step before the lag: a long one, just ended, is the likely cause
      this.log('loop_lag', {ms: Math.round(ms), ...(s && {last_step: s.step, last_step_ms: Math.round(s.ms), last_step_ago_ms: Math.round(mono() - s.at)}), suppressed: lagLeft})
      lagAt = mono(); lagLeft = 0
    })
    every(this.opts.pollMs ?? 3000, async () => {
      if (this.raft.leader && advertised !== this.raft.leader) { advertised = this.raft.leader; await this.advertise() }
      const h = Math.floor(this.now() / 3600000); if (h !== failed && !reporting && rep.due(this.tally, h)) { reporting = true; this.hourly(h).catch(e => { failed = h; this.log('timer_error', {code: e.code, message: String(e.message).slice(0, 200)}) }).finally(() => { reporting = false }) }   // not awaited: a slow disk must not delay the probes below
      // Peer discovery and reconnection: probe trusted peers we have not heard from (consensus traffic covers the rest).
      for (const p of Object.keys(this.cfg.peers ?? {})) if (this.cfg.peers[p].url && mono() - (this.contact[p]?.at ?? -Infinity) > (this.opts.lostMs ?? 15000) / 2) this.call(p, {type: 'ping'}).catch(() => {})
    })
    this.log('started', {port: this.port, version: VERSION, commit: this.build.commit})
    return this
  }
  async stop() {
    this.stopping = true
    for (const t of this.timers) clearInterval(t)
    this.raft.stop()
    await new Promise(r => { this.server ? this.server.close(r) : r(); this.server?.closeAllConnections() })
    this.store.set('tally', this.tally); this.store.close()
  }
}
