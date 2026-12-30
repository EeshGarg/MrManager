// Consensus for the federation (Raft: leader election with pre-vote, log replication, snapshots, one-at-a-time membership changes).
// The leader IS the single global scheduler. A command counts only once a majority of voters stored it, so a machine cut off from the
// majority can neither schedule nor claim: split-brain is excluded by construction, not by timeouts.
// Consequence (not a bug): with two voters, losing either one stops global scheduling. Automatic failover needs three voters.
import {DatabaseSync} from 'node:sqlite'
import {performance} from 'node:perf_hooks'
import {apply, newState, validMembers} from './fedledger.mjs'

export const TIMING = {heartbeat: 1000, electionMin: 6000, electionSpread: 3000, standbyDelay: 4000, proposeTimeout: 15000, compactAt: 1000, batch: 64}
const mono = () => performance.now()
const err = (code, message) => Object.assign(Error(message ?? code), {code})

export class RaftStore {
  // A commit waits for the disk (synchronous=FULL), and the whole member waits with it: the last one is remembered for loop_lag, a slow one is logged.
  constructor(file, {log = () => {}, slowMs = 500, slowEveryMs = 60000} = {}) {
    this.report = log; this.slowMs = slowMs; this.slowEveryMs = slowEveryMs; this.slowSeen = {}; this.last = null
    this.db = new DatabaseSync(file)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS fed_meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS fed_log(idx INTEGER PRIMARY KEY, term INTEGER NOT NULL, cmd TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS fed_outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, task TEXT, cmd TEXT NOT NULL);`)
  }
  get(k) { const r = this.db.prepare('SELECT v FROM fed_meta WHERE k=?').get(k); return r ? JSON.parse(r.v) : null }
  // The last synchronous step and how long it blocked.
  mark(step, ms) { this.last = {step, ms, at: mono()} }
  // Times one write up to its commit; a write within it is part of it. At most one slow_commit line per operation and interval.
  timed(op, fn) {
    if (this.writing) return fn()
    this.writing = true
    const t0 = mono()
    try { return fn() } finally {
      this.writing = false
      const ms = mono() - t0; this.mark(op, ms)
      if (ms > this.slowMs) {
        const s = this.slowSeen[op] ??= {at: -Infinity, left: 0}
        if (mono() - s.at < this.slowEveryMs) s.left++
        else { this.report('slow_commit', {op, ms: Math.round(ms), suppressed: s.left}); s.at = mono(); s.left = 0 }
      }
    }
  }
  set(k, v) { this.timed(k === 'hard' ? 'persist' : 'set_' + k, () => this.db.prepare('INSERT INTO fed_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v))) }
  tx(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const r = fn(); this.db.exec('COMMIT'); return r } catch (e) { this.db.exec('ROLLBACK'); throw e } }
  log() { return this.db.prepare('SELECT idx,term,cmd FROM fed_log ORDER BY idx').all().map(r => ({idx: r.idx, term: r.term, cmd: JSON.parse(r.cmd)})) }
  // Replaces everything from entries[0].idx on (follower conflict resolution) and appends, atomically.
  append(entries) {
    this.timed('append', () => this.tx(() => {
      this.db.prepare('DELETE FROM fed_log WHERE idx>=?').run(entries[0].idx)
      const ins = this.db.prepare('INSERT INTO fed_log(idx,term,cmd) VALUES(?,?,?)')
      for (const e of entries) ins.run(e.idx, e.term, JSON.stringify(e.cmd))
    }))
  }
  snapshot(snap, {reset = false} = {}) { this.timed('snapshot', () => this.tx(() => { this.set('snap', snap); this.db.prepare(reset ? 'DELETE FROM fed_log' : 'DELETE FROM fed_log WHERE idx<=?').run(...(reset ? [] : [snap.idx])) })) }
  outboxAdd(id, task, cmd) { this.timed('outbox_add', () => this.db.prepare('INSERT OR IGNORE INTO fed_outbox(id,task,cmd) VALUES(?,?,?)').run(id, task, JSON.stringify(cmd))) }
  outbox(limit = 50) { return this.db.prepare('SELECT seq,id,task,cmd FROM fed_outbox ORDER BY seq LIMIT ?').all(limit).map(r => ({...r, cmd: JSON.parse(r.cmd)})) }
  outboxHas(task) { return !!this.db.prepare('SELECT 1 FROM fed_outbox WHERE task=?').get(task) }
  outboxCount() { return this.db.prepare('SELECT count(*) n FROM fed_outbox').get().n }
  outboxDrop(seq) { this.timed('outbox_drop', () => this.db.prepare('DELETE FROM fed_outbox WHERE seq=?').run(seq)) }
  close() { this.db.close() }
}

export class Raft {
  // send(peer, message) -> Promise<reply>. preferred: this node stands for election first when several could.
  constructor({id, voters, store, send, timing = {}, preferred = false, onChange = () => {}, mayVote = () => false}) {
    this.mayVote = mayVote   // peers the owner of this machine approved as voters: a node with an old member list must not lock out a new one
    this.id = id; this.store = store; this.send = send; this.T = {...TIMING, ...timing}; this.preferred = preferred; this.onChange = onChange
    const hard = store.get('hard') ?? {term: 0, votedFor: null}
    this.term = hard.term; this.votedFor = hard.votedFor
    const snap = store.get('snap')
    this.base = snap?.idx ?? 0; this.baseTerm = snap?.term ?? 0
    this.state = snap?.state ?? newState(voters)
    this.log = store.log()
    this.commit = this.base; this.applied = this.base
    this.role = 'follower'; this.leader = null; this.peers = new Map(); this.waiters = new Map()
    this.alerts = new Map()   // voters and learners seen to have lost confirmed entries, until this process restarts
    this.heard = -Infinity; this.stopped = true
  }
  start() { this.stopped = false; this.resetElection(); this.timer = setInterval(() => this.tick(), Math.max(5, this.T.heartbeat / 4)) }
  stop() { this.stopped = true; clearInterval(this.timer); this.failWaiters('E_STOPPED'); this.role = 'follower' }

  get last() { return this.base + this.log.length }
  termAt(i) { return i === this.base ? this.baseTerm : this.log[i - this.base - 1]?.term ?? null }
  members() { for (let i = this.log.length - 1; i >= 0; i--) if (this.log[i].cmd.op === 'members') return this.log[i].cmd.members; return this.state.members }
  others() { const m = this.members(); return [...m.voters, ...m.learners].filter(x => x !== this.id) }
  majority() { return Math.floor(this.members().voters.length / 2) + 1 }
  isVoter() { return this.members().voters.includes(this.id) }
  persist() { this.store.set('hard', {term: this.term, votedFor: this.votedFor}) }
  resetElection() { this.deadline = mono() + this.T.electionMin + Math.random() * this.T.electionSpread + (this.preferred ? 0 : this.T.standbyDelay) }
  leaderNow() { return Math.round(this.clock0 + (mono() - this.mono0)) }

  follow(term, leader = null) {
    const was = this.role
    if (term > this.term) { this.term = term; this.votedFor = null; this.persist() }
    this.role = 'follower'
    if (leader !== this.leader || was !== 'follower') { this.leader = leader; this.onChange() }
    if (was === 'leader') { this.failWaiters('E_LEADER_LOST'); this.resetElection(); this.retrySoon(this.term) }
  }
  failWaiters(code) { for (const w of this.waiters.values()) { clearTimeout(w.timer); w.reject(err(code, 'outcome unknown: retry with the same command id')) } this.waiters.clear() }

  tick() {
    if (this.stopped) return
    if (this.role === 'leader') {
      // Check quorum: a leader that cannot reach a majority stops being the scheduler.
      const fresh = this.members().voters.filter(v => v === this.id || mono() - (this.peers.get(v)?.ack ?? -Infinity) < this.T.electionMin).length
      if (fresh < this.majority()) return this.follow(this.term)
      for (const p of this.others()) { const s = this.peer(p); if (mono() - s.sent >= this.T.heartbeat) this.replicate(p) }
      if (this.commit === this.last && Object.values(this.state.tasks).some(x => x.state === 'claimed' && x.expires <= this.leaderNow())) this.propose({op: 'expire'}).catch(() => {})
    } else if (mono() >= this.deadline && !this.campaigning) {
      if (this.isVoter()) this.campaign()
      else { this.resetElection(); if (this.leader) { this.leader = null; this.onChange() } }   // a learner never stands, but it must not go on naming a scheduler it no longer hears
    }
  }

  async campaign() {
    this.campaigning = true
    try {
      this.resetElection()
      if (this.leader) { this.leader = null; this.onChange() }
      const ask = (type, term) => this.poll({type, term, lastIdx: this.last, lastTerm: this.termAt(this.last)})
      const term = this.term
      if (!await ask('prevote', term + 1)) return this.retrySoon(term)   // pre-vote: an isolated node never disturbs a healthy leader
      if (this.stopped || this.term !== term || this.leader) return
      this.role = 'candidate'; this.term = term + 1; this.votedFor = this.id; this.persist()
      const won = await ask('vote', this.term)
      if (this.stopped || this.role !== 'candidate' || this.term !== term + 1) return
      if (won) this.lead(); else { this.role = 'follower'; this.retrySoon(this.term) }
    } finally { this.campaigning = false }
  }
  // An election that failed (the path to the others is stalled, or the vote split) is tried again soon, not after another whole election time:
  // the scheduler is back a few seconds after the path is. Asking is harmless, because a pre-vote changes nothing on either side.
  retrySoon(term) {
    if (this.stopped || this.term !== term || this.leader || this.role !== 'follower') return
    this.deadline = Math.min(this.deadline, mono() + this.T.heartbeat * (this.preferred ? 1 : 2) + Math.random() * this.T.electionSpread)
  }
  poll(msg) {
    const voters = this.members().voters, need = this.majority()
    return new Promise(done => {
      let yes = voters.includes(this.id) ? 1 : 0, left = voters.filter(v => v !== this.id).length
      if (yes >= need) return done(true)
      if (!left) return done(false)
      const timer = setTimeout(() => done(false), this.T.electionMin)
      const end = v => { clearTimeout(timer); done(v) }
      for (const v of voters) if (v !== this.id) this.send(v, msg).then(r => { if (r?.term > this.term && !r.granted) this.follow(r.term); if (r?.granted) yes++ }, () => {}).then(() => { left--; if (yes >= need) end(true); else if (!left) end(false) })
    })
  }
  lead() {
    this.role = 'leader'; this.leader = this.id; this.peers.clear()
    this.clock0 = this.log.reduce((m, e) => Math.max(m, e.cmd.t ?? 0), this.state.t) + 1; this.mono0 = mono()
    this.onChange()
    this.propose({op: 'lead', node: this.id}).catch(() => {})
  }
  peer(p) { if (!this.peers.has(p)) this.peers.set(p, {next: this.last + 1, match: 0, ack: mono(), sent: -Infinity, open: [], snapping: false, seq: 0, confirmed: 0, voided: 0}); return this.peers.get(p) }

  propose(cmd) {
    if (this.stopped || this.role !== 'leader') return Promise.reject(err('E_NOT_LEADER'))
    if (cmd.op === 'members') {
      const cur = this.members(), pending = this.log.some(e => e.idx > this.commit && e.cmd.op === 'members')
      const diff = validMembers(cmd.members) ? cmd.members.voters.filter(v => !cur.voters.includes(v)).length + cur.voters.filter(v => !cmd.members.voters.includes(v)).length : 99
      if (diff > 1) return Promise.reject(err('E_INVALID', 'change one voter at a time'))
      if (pending || this.termAt(this.commit) !== this.term) return Promise.reject(err('E_BUSY', 'another change is in progress'))
    }
    const entry = {idx: this.last + 1, term: this.term, cmd: {...cmd, t: this.leaderNow()}}
    this.store.append([entry]); this.log.push(entry)
    const p = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(entry.idx); reject(err('E_TIMEOUT', 'outcome unknown: retry with the same command id')) }, this.T.proposeTimeout)
      this.waiters.set(entry.idx, {term: entry.term, resolve, reject, timer})
    })
    for (const o of this.others()) this.replicate(o)
    this.advance()
    return p
  }
  async replicate(p) {
    // One unanswered request must not silence the link: after a whole heartbeat without an answer the next one is sent beside it, so heartbeats
    // and new entries keep flowing. These are ordinary appends (every version handles repeats). An answer still counts from when its request was
    // SENT, so a late one never stretches the quorum window.
    // A follower clears its log to install a snapshot, which would lose entries it confirmed beyond it. So one is sent only when no open request
    // ends beyond it (s.open holds where each one ends), never two at once, and nothing that carries entries starts beside it. Meanwhile a
    // follower that needs one gets empty appends, which keep the role.
    const s = this.peer(p), beside = s.open.length > 0
    if (beside && mono() - s.sent < this.T.heartbeat) return
    const term = this.term, at = mono(); s.sent = at
    // Nor to one that confirmed entries beyond it. Only a stale rejection puts such a follower this far back: carry on from what it confirmed,
    // or its rejections of empty appends would follow one another without a pause.
    if (s.next <= this.base && s.match > this.applied) s.next = s.match + 1
    const compacted = s.next <= this.base, snapshot = compacted && !s.snapping && s.match <= this.applied && s.open.every(x => x <= this.applied)
    let msg, upto
    if (snapshot) { s.snapping = true; upto = this.applied; msg = {type: 'snapshot', term, idx: this.applied, snapTerm: this.termAt(this.applied), state: this.state} }
    else {
      const bare = compacted || s.snapping, entries = bare ? [] : this.log.slice(s.next - this.base - 1, s.next - this.base - 1 + this.T.batch)
      upto = bare ? s.match : s.next - 1 + entries.length
      msg = {type: 'append', term, prevIdx: s.next - 1, prevTerm: this.termAt(s.next - 1), entries, commit: this.commit}
    }
    s.open.push(upto)
    const seq = ++s.seq
    let again = false
    try {
      const r = await this.send(p, msg)
      if (this.stopped || this.role !== 'leader' || this.term !== term) return
      if (r.term > this.term) return this.follow(r.term)
      s.ack = Math.max(s.ack, at)
      // A rejection that says the log ends before what was confirmed means lost entries (a restored or deleted ledger) only if its request was
      // sent after the last confirmation arrived; any other may describe the log as it was before. An older follower sends no 'have': its 'last'
      // is where its log ends only when that is more than one entry short of the request (a term mismatch names prevIdx - 1 or later).
      const have = r.have ?? (r.last < msg.prevIdx - 1 ? r.last : undefined)
      if (!r.ok && seq > s.confirmed && Number.isSafeInteger(have) && have >= 0 && have < s.match) this.lost(p, s, have)
      // s.confirmed: requests sent up to here can no longer report a loss; after one, their late confirmations no longer count either.
      if (r.ok) { if (seq > s.voided) s.match = Math.max(s.match, upto); s.confirmed = s.seq; s.next = s.match + 1; this.advance(); again = s.next <= this.last }
      else { s.next = Math.max(1, Math.min(s.next - 1, (r.last ?? 0) + 1)); again = true }
    } catch {} finally { s.open.splice(s.open.indexOf(upto), 1); if (snapshot) s.snapping = false }
    if (again && !this.stopped && this.role === 'leader') setImmediate(() => this.replicate(p))
  }
  // Such a voter has broken the promise earlier commits rest on: say so loudly, keep saying it, and count only what it still has.
  lost(peer, s, last) {
    const alert = {alert: 'follower_lost_entries', peer, match: s.match, last}
    this.alerts.set(peer, alert)
    this.store.report(alert.alert, {level: 'error', peer, match: s.match, last})
    s.match = last; s.voided = s.confirmed = s.seq
  }
  advance() {
    const voters = this.members().voters
    const m = voters.map(v => v === this.id ? this.last : this.peers.get(v)?.match ?? 0).sort((a, b) => b - a)[this.majority() - 1]
    if (m > this.commit && this.termAt(m) === this.term) { this.commit = m; this.applyAll(); for (const o of this.others()) this.replicate(o) }   // only entries of the own term commit by counting
  }
  applyAll() {
    while (this.applied < this.commit) {
      const e = this.log[this.applied - this.base], r = apply(this.state, e.cmd, e.idx)
      this.applied = e.idx
      const w = this.waiters.get(e.idx)
      if (w) { this.waiters.delete(e.idx); clearTimeout(w.timer); if (w.term === e.term) w.resolve(r); else w.reject(err('E_LEADER_LOST')) }
    }
    if (this.applied - this.base >= this.T.compactAt) {
      const term = this.termAt(this.applied)
      this.store.snapshot({idx: this.applied, term, state: this.state})
      this.log = this.log.slice(this.applied - this.base); this.base = this.applied; this.baseTerm = term
    }
    if (this.role === 'leader' && !this.members().voters.includes(this.id)) this.follow(this.term)   // removed from the voters
    this.onChange()
  }

  // Incoming consensus messages; `from` is authenticated by the transport.
  accepts(id) { return this.members().voters.includes(id) || this.state.members.voters.includes(id) || this.mayVote(id) === true }
  receive(from, m) {
    if (this.stopped) throw err('E_STOPPED')
    if (!this.accepts(from)) throw err('E_FORBIDDEN', 'only voters take part in elections and replication')
    const upToDate = () => m.lastTerm > this.termAt(this.last) || (m.lastTerm === this.termAt(this.last) && m.lastIdx >= this.last)
    const leaderAlive = this.role === 'leader' || (this.leader && this.leader !== from && mono() - this.heard < this.T.electionMin)
    if (m.type === 'prevote') return {term: this.term, granted: !leaderAlive && m.term > this.term && upToDate()}
    if (m.type === 'vote') {
      if (leaderAlive || m.term < this.term) return {term: this.term, granted: false}
      if (m.term > this.term) this.follow(m.term)
      const granted = (this.votedFor === null || this.votedFor === from) && upToDate()
      if (granted) { this.votedFor = from; this.persist(); this.resetElection() }   // durable before the reply
      return {term: this.term, granted}
    }
    if (m.type !== 'append' && m.type !== 'snapshot') throw err('E_UNSUPPORTED')
    if (m.term < this.term) return {term: this.term, ok: false, last: this.last}
    this.follow(m.term, from); this.heard = mono(); this.resetElection()
    if (m.type === 'snapshot') {
      if (m.idx > this.commit) {
        this.store.snapshot({idx: m.idx, term: m.snapTerm, state: m.state}, {reset: true})
        this.state = m.state; this.log = []; this.base = this.applied = this.commit = m.idx; this.baseTerm = m.snapTerm
        this.onChange()
      }
      return {term: this.term, ok: true}
    }
    if (m.prevIdx > this.last) return {term: this.term, ok: false, last: this.last, have: this.last}
    let entries = m.entries, prev = m.prevIdx
    if (prev < this.base) { const skip = this.base - prev; entries = entries.slice(skip); prev = this.base }   // already covered by our snapshot
    else if (this.termAt(prev) !== m.prevTerm) return {term: this.term, ok: false, last: Math.max(this.commit, prev - 1), have: this.last}
    let i = 0
    while (i < entries.length && this.termAt(entries[i].idx) === entries[i].term) i++
    if (i < entries.length) {
      if (entries[i].idx <= this.commit) throw err('E_INTERNAL', 'refusing to overwrite a committed entry')
      const add = entries.slice(i)
      this.store.append(add)
      this.log = [...this.log.slice(0, add[0].idx - this.base - 1), ...add]
    }
    const commit = Math.min(m.commit, m.prevIdx + m.entries.length)
    if (commit > this.commit) { this.commit = commit; this.applyAll() }
    return {term: this.term, ok: true}
  }
}
