// Mail worker: finds new labelled mail without AI, has one locked-down Claude run draft each reply, saves it as a Gmail draft.
// Opt-in, off by default, separate from the daemon, and it cannot send. The owner's controls are in control.json, which a running
// tick re-reads, so a brake works in the middle of a run. See docs/MAIL.md.
import {createHash, randomBytes} from 'node:crypto'
import {appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs'
import {isAbsolute, join} from 'node:path'
import {writeJsonAtomic} from './config.mjs'
import {addressOf, parseMessage, parseSearch} from './mailgmail.mjs'

const fail = (code, msg) => Object.assign(new Error(msg), {code})
export const DEFAULT_LIMIT = 20, PER_TICK = 3, MAX_ATTEMPTS = 2, CLAUDE_TRIP = 3, GMAIL_TRIP = 12, MAX_READ_ERRORS = 4
const DAY = 86400000, LOCK_MAX_AGE = 600000, LOCK_BEAT = 30000, NOTE_DAYS = 30, ENTRY_DAYS = 60
const PENDING = new Set(['new', 'retry'])
export const refOf = id => 'mail-' + createHash('sha256').update(id).digest('hex').slice(0, 8)
const dayOf = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

export function mailFiles(dataDir) {
  const dir = join(dataDir, 'mail')
  return {dir, config: join(dir, 'config.json'), control: join(dir, 'control.json'), state: join(dir, 'state.json'), lock: join(dir, 'worker.lock'), log: join(dir, 'mail.log'), notes: join(dir, 'notes')}
}

export function loadMailConfig(files) {
  let c
  try { c = JSON.parse(readFileSync(files.config, 'utf8')) } catch (e) {
    throw fail('E_CONFIG', e.code === 'ENOENT' ? `the mail worker is not set up: create ${files.config} (docs/MAIL.md)` : 'the mail configuration is not valid JSON')
  }
  const need = (ok, m) => { if (!ok) throw fail('E_CONFIG', 'mail configuration: ' + m) }
  need(addressOf(c.account) === c.account, 'account must be one lower-case email address')
  need(typeof c.server === 'string' && c.server, 'server is missing')
  need(c.lanes && typeof c.lanes === 'object' && Object.keys(c.lanes).length, 'lanes are missing')
  for (const [n, l] of Object.entries(c.lanes)) {
    need(/^[a-z0-9-]{1,32}$/.test(n), 'lane names use a-z, 0-9 and -')
    need(typeof l.label === 'string' && /^[^"\\\r\n]{1,100}$/.test(l.label), n + '.label')
    need(isAbsolute(l.project_root ?? ''), n + '.project_root must be a full path')
    need(typeof l.instructions === 'string' && l.instructions, n + '.instructions')
    need(l.kind === 'direct' || (l.kind === 'note' && addressOf(l.note_from) && typeof l.note_subject === 'string' && l.note_subject), n + '.kind')
  }
  return c
}

// ---- controls ----
export const defaultControl = () => ({enabled: false, paused_until: 0, stop_at: 0, limit: DEFAULT_LIMIT, lanes_off: [], tripped: null})
// Only a missing file means defaults. An unreadable one means off.
export function readControl(files) {
  let c
  try { c = JSON.parse(readFileSync(files.control, 'utf8')) } catch (e) {
    return e.code === 'ENOENT' ? defaultControl() : {...defaultControl(), tripped: {reason: 'the control file is unreadable', at: 0}, unreadable: true}
  }
  const d = defaultControl()
  return {enabled: c?.enabled === true, paused_until: Number(c?.paused_until) || 0, stop_at: Number(c?.stop_at) || 0, limit: Number.isInteger(c?.limit) && c.limit >= 0 && c.limit <= 100 ? c.limit : d.limit,
    lanes_off: Array.isArray(c?.lanes_off) ? c.lanes_off : [], tripped: c?.tripped ?? null}
}
// Why nothing may start or be saved right now, or null.
export function blockedBy(control, lane, now) {
  if (!control.enabled) return control.tripped ? 'tripped' : 'off'
  if (control.paused_until > now) return 'paused'
  if (lane && control.lanes_off.includes(lane)) return 'lane_off'
  return null
}
export function parseDuration(s) {
  const m = /^(\d{1,3})(m|h|d)$/.exec(String(s ?? ''))
  if (!m || !Number(m[1])) throw fail('E_INVALID', 'give a time such as 30m, 2h or 1d')
  return Number(m[1]) * {m: 60000, h: 3600000, d: DAY}[m[2]]
}

// Serialises writers of control.json (the owner's commands and the automatic brake), so neither undoes the other. A brake must never be
// refused because of a leftover lock, so after two seconds the write goes ahead.
function withControlLock(files, fn) {
  mkdirSync(files.dir, {recursive: true})
  const lock = files.control + '.lock'
  let held = false
  for (let i = 0; i < 100 && !held; i++) {
    try { writeFileSync(lock, '', {flag: 'wx'}); held = true } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20) }
  }
  try { return fn() } finally { rmSync(lock, {force: true}) }
}
export const applyControl = (files, cfg, cmd, args = [], now = Date.now()) => withControlLock(files, () => change(files, cfg, cmd, args, now))
function change(files, cfg, cmd, args, now) {
  const c = readControl(files)
  delete c.unreadable
  const save = () => { mkdirSync(files.dir, {recursive: true}); writeJsonAtomic(files.control, c); log(files, now, {event: 'control', action: cmd, ...(args[0] !== undefined ? {value: String(args[0]).slice(0, 40)} : {})}); return c }
  if (cmd === 'on') { Object.assign(c, {enabled: true, paused_until: 0, tripped: null}); resetFailures(files); return save() }
  if (cmd === 'off') { c.enabled = false; return save() }
  if (cmd === 'stop') { c.enabled = false; c.stop_at = now; return save() }
  if (cmd === 'pause') { c.paused_until = now + parseDuration(args[0]); return save() }
  if (cmd === 'resume') { c.paused_until = 0; return save() }
  if (cmd === 'limit') {
    const n = Number(args[0])
    if (!/^\d{1,3}$/.test(String(args[0])) || n > 100) throw fail('E_INVALID', 'the daily limit is a number from 0 to 100')
    c.limit = n; return save()
  }
  if (cmd === 'lane') {
    const [n, v] = args
    if (!Object.hasOwn(cfg.lanes, n)) throw fail('E_INVALID', 'lanes: ' + Object.keys(cfg.lanes).join(', '))
    if (v !== 'on' && v !== 'off') throw fail('E_INVALID', 'use: mr mail lane NAME on|off')
    c.lanes_off = c.lanes_off.filter(x => x !== n).concat(v === 'off' ? [n] : []); return save()
  }
  throw fail('E_INVALID', 'unknown mail command')
}
// A failure count left at the limit would trip again at once. Skipped if a tick is running (it owns the state file).
function resetFailures(files) {
  try { withLock(files, () => { const s = readState(files); s.claude_failures = 0; s.gmail_failures = 0; saveState(files, s) }) } catch {}
}

// ---- state, lock, log ----
const emptyState = () => ({mail: {}, day: '', runs: 0, limit_told: '', claude_failures: 0, gmail_failures: 0, last_tick: 0, last_error: null, outbox: []})
export function readState(files) {
  try { return {...emptyState(), ...JSON.parse(readFileSync(files.state, 'utf8'))} } catch (e) {
    if (e.code === 'ENOENT') return emptyState()
    throw fail('E_STATE', 'the mail state file is unreadable; nothing was done, so no email is answered twice')
  }
}
const saveState = (files, s) => { mkdirSync(files.dir, {recursive: true}); writeJsonAtomic(files.state, s) }
export function log(files, now, rec) {
  mkdirSync(files.dir, {recursive: true})
  try { if (statSync(files.log).size > 2e6) { rmSync(files.log + '.1', {force: true}); writeFileSync(files.log + '.1', readFileSync(files.log)); writeFileSync(files.log, '') } } catch {}
  appendFileSync(files.log, JSON.stringify({at: new Date(now).toISOString(), ...rec}) + '\n')
}
const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
function acquire(files) {
  mkdirSync(files.dir, {recursive: true})
  const token = randomBytes(8).toString('hex')
  for (let i = 0; i < 2; i++) {
    try { writeFileSync(files.lock, JSON.stringify({pid: process.pid, token}), {flag: 'wx'}); return token } catch (e) { if (e.code !== 'EEXIST') throw e }
    let stale = false
    try { const age = Date.now() - statSync(files.lock).mtimeMs; let l = null; try { l = JSON.parse(readFileSync(files.lock, 'utf8')) } catch {} stale = age > LOCK_MAX_AGE || (l ? !alive(l.pid) : age > 5000) } catch { continue }
    if (!stale) break
    rmSync(files.lock, {force: true})
  }
  throw fail('E_BUSY', 'the mail worker is busy with an email; use "mr mail stop" to end it, or try again shortly')
}
const release = (files, token) => { try { if (JSON.parse(readFileSync(files.lock, 'utf8')).token === token) rmSync(files.lock, {force: true}) } catch {} }
export function withLock(files, fn) {
  const token = acquire(files)
  let r
  const mine = () => { try { return JSON.parse(readFileSync(files.lock, 'utf8')).token === token } catch { return false } }
  try { r = fn(mine) } catch (e) { release(files, token); throw e }
  if (typeof r?.then === 'function') {
    const beat = setInterval(() => { if (mine()) try { const t = new Date(); utimesSync(files.lock, t, t) } catch {} }, LOCK_BEAT)
    beat.unref()
    return r.finally(() => { clearInterval(beat); release(files, token) })
  }
  release(files, token); return r
}

// retry / skip one email
export function setMail(files, ref, action, now = Date.now()) {
  return withLock(files, () => {
    const s = readState(files), e = Object.values(s.mail).find(m => m.ref === ref)
    if (!e) throw fail('E_NOT_FOUND', 'no such email: ' + ref)
    if (action === 'retry' && e.draft_saved) throw fail('E_CONFLICT', 'this email already has a draft in Gmail; delete it there and answer by hand, or edit it')
    if (action === 'retry') Object.assign(e, {status: 'retry', attempts: 0, read_errors: 0, error: null})
    else Object.assign(e, {status: 'skipped', error: null})
    saveState(files, s); log(files, now, {event: action, ref, lane: e.lane})
    return e
  })
}

// ---- one email ----
const SECRET = /sk-[A-Za-z0-9_-]{20}|eyJ[A-Za-z0-9_-]{10,}\.eyJ|sk_(live|test)_|rk_live_|whsec_|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20}|github_pat_|sk-ant-|xox[abp]-|AIza[0-9A-Za-z_-]{30}|-----BEGIN [A-Z ]*PRIVATE KEY/
const NO_REPLY = /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounces?)([.+_-]|@)/

async function loadMail(gmail, cfg, lane, entry) {
  const get = async id => parseMessage(await gmail.call('get_gmail_message_content', {user_google_email: cfg.account, message_id: id}))
  let msg = await get(entry.id), thread = entry.thread, context = null, unverified = false
  if (lane.kind === 'note') {
    // A note from the company's own bot points at the customer's message. Both the Message-ID and the sender must agree.
    if (addressOf(msg.headers.from) !== lane.note_from || !msg.headers.subject?.startsWith(lane.note_subject)) throw fail('E_MAIL', 'not a genuine support note')
    const orig = /^<[^<>\s"]{3,300}>$/.exec(msg.headers['in-reply-to'] ?? '')?.[0]
    if (!orig) throw fail('E_MAIL', 'the support note does not point to an email')
    const found = parseSearch(await gmail.call('search_gmail_messages', {user_google_email: cfg.account, query: 'rfc822msgid:' + orig.slice(1, -1), page_size: 5}))
    if (found.length !== 1) throw fail('E_MAIL', 'the customer\'s original email was not found')
    const named = [...msg.body.matchAll(/^Sender: (\S+) \((.*)$/gm)]
    context = msg.body; msg = await get(found[0].id); thread = found[0].thread
    if (msg.headers['message-id'] !== orig || named.length !== 1 || addressOf(named[0][1]) !== addressOf(msg.headers.from)) throw fail('E_MAIL', 'the support note and the email do not match')
    unverified = !named[0][2].startsWith('verified')
  }
  const to = addressOf(msg.headers.from)
  if (!to) throw fail('E_MAIL', 'the sender address is unclear')
  return {to, thread, message_id: msg.headers['message-id'], from: msg.headers.from, subject: msg.headers.subject ?? '', date: msg.headers.date ?? '', body: msg.body, context, unverified,
    can_reply: to !== cfg.account && !NO_REPLY.test(to)}
}

function writeNote(files, e, mail, r) {
  mkdirSync(files.notes, {recursive: true})
  writeFileSync(join(files.notes, e.ref + '.json'), JSON.stringify({ref: e.ref, lane: e.lane, from: mail.from, subject: mail.subject, sender_unverified: mail.unverified, ...r}, null, 2) + '\n')
}

// ---- one check ----
// deps: {connect() -> gmail, runClaude({cfg, lane, mail, shouldStop}), notify(lane, info) -> id|null, unnotify(lane, id), now(), freeMem()}
export async function tick({files, cfg, deps, dry = false}) {
  const now = deps.now ?? Date.now, started = now()
  const b = dry ? null : blockedBy(readControl(files), null, started)
  if (b) return {ran: false, reason: b}
  if (deps.freeMem && deps.freeMem() < 1024 ** 3) { log(files, started, {event: 'waiting', reason: 'low_memory'}); return {ran: false, reason: 'low_memory'} }
  return withLock(files, mine => locked({files, cfg, deps, dry, now, started, mine}))
}

async function locked({files, cfg, deps, dry, now, started, mine}) {
  // If another check took over (this one was frozen, for example by sleep), stop at once: no draft and no state write.
  const own = () => { if (!mine()) throw fail('E_LOST', 'another check took over') }
  const s = readState(files), save = () => { own(); saveState(files, s) }, out = {ran: true, dry, found: 0, drafted: 0, no_reply: 0, failed: 0, results: []}
  // Notices wait in the state file until Mr. Manager accepts them, so a stopped daemon loses none.
  const tell = async (lane, info) => { s.outbox.push({lane, info}); await flush() }
  const flush = async () => {
    const keep = []
    for (const [i, n] of s.outbox.entries()) {
      const e = n.info.ref && Object.values(s.mail).find(m => m.ref === n.info.ref), lane = cfg.lanes[n.lane]
      if (!lane || (n.info.type === 'draft' && e?.status !== 'drafted')) continue
      try { const id = await deps.notify?.(lane, n.info) ?? null; if (n.info.type === 'draft') e.notice = id } catch (x) {
        keep.push(n); log(files, now(), {event: 'notice_waiting', type: n.info.type})
        if (x.code === 'E_UNAVAILABLE') { keep.push(...s.outbox.slice(i + 1)); break }
      }
    }
    s.outbox = keep.slice(-200)
  }
  const trip = async (lane, reason) => {
    withControlLock(files, () => writeJsonAtomic(files.control, {...readControl(files), enabled: false, tripped: {reason, at: now()}}))
    log(files, now(), {event: 'brake', reason}); out.tripped = reason
    await tell(lane, {type: 'brake', reason})
  }
  const first = Object.keys(cfg.lanes)[0]
  // Left over from a crash: a run that was thinking can start again; one that was saving might have a draft already, so a person decides.
  if (!dry) for (const e of Object.values(s.mail)) {
    if (e.status === 'thinking') e.status = 'retry'
    if (e.status === 'saving') { e.status = 'failed'; e.error = 'interrupted while saving; check Gmail for a draft'; await tell(e.lane, {type: 'failed', ref: e.ref}) }
  }
  if (!dry) await flush()
  s.last_tick = started
  if (s.day !== dayOf(started)) { s.day = dayOf(started); s.runs = 0 }
  save()

  let gmail
  try {
    gmail = await deps.connect()
    for (const [name, lane] of Object.entries(cfg.lanes)) {
      if (blockedBy({...readControl(files), ...(dry ? {enabled: true, paused_until: 0} : {})}, name, now())) continue
      const q = `label:"${lane.label}" newer_than:14d -in:trash -in:spam -in:drafts -from:${cfg.account}` + (lane.kind === 'note' ? ` from:${lane.note_from}` : '')
      for (let token, page = 0; page < 4; page++) {
        const text = await gmail.call('search_gmail_messages', {user_google_email: cfg.account, query: q, page_size: 50, ...(token ? {page_token: token} : {})})
        for (const m of parseSearch(text)) if (!s.mail[m.id]) { s.mail[m.id] = {...m, ref: refOf(m.id), lane: name, status: 'new', attempts: 0, at: started}; out.found++ }
        token = /page_token='([^']+)'/.exec(text)?.[1]
        if (!token) break
      }
    }
    if (!dry) await settleDrafts({gmail, cfg, s, deps, files, now})
    s.gmail_failures = 0; s.last_error = null
  } catch (e) {
    gmail?.close()
    s.gmail_failures++; s.last_error = String(e.message).slice(0, 200)
    save(); log(files, now(), {event: 'gmail_failed', code: e.code ?? 'E_INTERNAL', in_a_row: s.gmail_failures})
    if (!dry && s.gmail_failures >= GMAIL_TRIP) { await trip(first, `Gmail failed ${GMAIL_TRIP} times in a row (${s.last_error})`); save() }
    return {...out, error: s.last_error}
  }
  if (!dry) save()

  let outages = 0
  try {
    // Lanes that are off must not use up the places of the others. Search lists newest first, so equal arrival times are answered oldest first.
    const queue = Object.values(s.mail).filter(e => PENDING.has(e.status) && cfg.lanes[e.lane] && !readControl(files).lanes_off.includes(e.lane)).reverse().sort((a, b) => a.at - b.at).slice(0, dry ? 1 : PER_TICK)
    for (const e of queue) {
      const lane = cfg.lanes[e.lane]
      const halted = () => { const c = readControl(files); return c.stop_at >= started || (dry ? null : blockedBy(c, e.lane, now())) }
      if (halted()) continue
      if (s.runs >= readControl(files).limit) {
        out.limit_reached = true
        if (!dry && s.limit_told !== s.day) { s.limit_told = s.day; log(files, now(), {event: 'limit_reached', limit: readControl(files).limit}); await tell(e.lane, {type: 'limit'}); save() }
        break
      }
      const prior = {status: e.status, attempts: e.attempts}
      try {
        const mail = {...await loadMail(gmail, cfg, lane, e), now: now()}
        s.runs++; e.status = 'thinking'
        if (dry) { own(); const keep = structuredClone(s); keep.mail = readState(files).mail; saveState(files, keep) } else save()
        const r = await deps.runClaude({cfg, lane, mail, shouldStop: () => readControl(files).stop_at >= started})
        s.claude_failures = 0
        const reply = r.needs_reply && mail.can_reply
        if (dry) { out.results.push({ref: e.ref, lane: e.lane, ...(mail.can_reply ? {to: mail.to} : {}), ...r}); continue }
        if (halted()) throw fail('E_STOPPED', 'stopped by the owner')
        Object.assign(e, {category: r.category, urgency: r.urgency, done_at: now()})
        writeNote(files, e, mail, r)
        if (SECRET.test(r.draft)) { Object.assign(e, {status: 'failed', attempts: MAX_ATTEMPTS, error: 'the draft looked like it contained a key, so it was not saved'}); out.failed++; await tell(e.lane, {type: 'failed', ref: e.ref}) }
        else if (!reply) { e.status = 'no_reply'; out.no_reply++; if (r.urgency === 'high' || ['opportunity', 'deadline'].includes(r.category)) await tell(e.lane, {type: 'read', ref: e.ref, category: r.category, urgency: r.urgency}) }
        else {
          e.status = 'saving'; save()
          const text = await gmail.call('draft_gmail_message', {user_google_email: cfg.account, action: 'create', to: mail.to, thread_id: mail.thread, ...(mail.message_id ? {in_reply_to: mail.message_id} : {}),
            body: r.draft, body_format: 'plain', include_signature: false, ...(lane.reply_from ? {from_email: lane.reply_from} : {})})
          Object.assign(e, {status: 'drafted', draft_saved: true, draft_id: /Draft ID:\s*([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? null}); save()
          out.drafted++
          await tell(e.lane, {type: 'draft', ref: e.ref, category: r.category, urgency: r.urgency, unverified: mail.unverified})
        }
        if (r.category === 'bug') await tell(e.lane, {type: 'bug', ref: e.ref})
        out.results.push({ref: e.ref, lane: e.lane, status: e.status, category: r.category, urgency: r.urgency})
        log(files, now(), {event: e.status, ref: e.ref, lane: e.lane, category: r.category, urgency: r.urgency})
      } catch (x) {
        if (x.code === 'E_LOST') throw x
        if (x.code === 'E_STOPPED') { Object.assign(e, prior); out.stopped = true; if (!dry) save(); log(files, now(), {event: 'stopped', ref: e.ref, lane: e.lane}); break }
        const saving = e.status === 'saving'
        if (x.code === 'E_CLAUDE' || x.code === 'E_CONFIG') s.claude_failures++
        // A Gmail outage or a missing Claude is not this email's fault, so it does not use up its attempts.
        const counts = x.code !== 'E_GMAIL' && x.code !== 'E_CONFIG'
        e.attempts = prior.attempts + (counts ? 1 : 0)
        // One email Gmail cannot return (deleted meanwhile, for example) must not hold up the rest for ever.
        if (x.code === 'E_GMAIL') { e.read_errors = (e.read_errors ?? 0) + 1; outages++ }
        e.status = saving || e.attempts >= MAX_ATTEMPTS || e.read_errors >= MAX_READ_ERRORS ? 'failed' : 'retry'
        e.error = saving ? 'could not confirm that the draft was saved; check Gmail' : String(x.message).slice(0, 200)
        out.failed++; out.results.push({ref: e.ref, lane: e.lane, status: e.status, error: e.error})
        if (dry) break
        save(); log(files, now(), {event: 'failed', ref: e.ref, lane: e.lane, code: x.code ?? 'E_INTERNAL', final: e.status === 'failed'})
        if (e.status === 'failed') await tell(e.lane, {type: 'failed', ref: e.ref})
        if (s.claude_failures >= CLAUDE_TRIP) { await trip(e.lane, `Claude failed ${CLAUDE_TRIP} times in a row (${String(x.message).slice(0, 120)})`); break }
        if (outages >= 2) break
      }
    }
  } finally {
    gmail.close()
    if (!dry && mine()) { prune(files, s, now()); save() }
  }
  return out
}

// The owner sent or deleted the draft: withdraw its notice so the decision list only shows drafts that still wait.
async function settleDrafts({gmail, cfg, s, deps, files, now}) {
  const waiting = Object.values(s.mail).filter(e => e.status === 'drafted' && e.draft_id)
  if (!waiting.length) return
  let all = ''
  for (let token, page = 0; page < 10; page++) {
    const text = await gmail.call('draft_gmail_message', {user_google_email: cfg.account, action: 'list', page_size: 100, ...(token ? {page_token: token} : {})})
    if (!/draft/i.test(text)) return
    all += text; token = /page_token='([^']+)'/.exec(text)?.[1]
    if (!token) break
    if (page === 9) return   // more drafts than were read: absence proves nothing
  }
  for (const e of waiting) if (!all.includes(e.draft_id)) {
    e.status = 'handled'
    if (e.notice != null) try { await deps.unnotify?.(cfg.lanes[e.lane], e.notice) } catch {}
    log(files, now(), {event: 'handled', ref: e.ref, lane: e.lane})
  }
}

function prune(files, s, t) {
  for (const [id, e] of Object.entries(s.mail)) if (t - e.at > ENTRY_DAYS * DAY && !PENDING.has(e.status) && e.status !== 'drafted') delete s.mail[id]
  if (!existsSync(files.notes)) return
  for (const f of readdirSync(files.notes)) if (/^mail-[0-9a-f]{8}\.json$/.test(f)) try { if (Date.now() - statSync(join(files.notes, f)).mtimeMs > NOTE_DAYS * DAY) rmSync(join(files.notes, f)) } catch {}
}

export function status(files, cfg, now = Date.now()) {
  const c = readControl(files), s = readState(files), b = blockedBy(c, null, now), all = Object.values(s.mail)
  const by = st => all.filter(e => e.status === st)
  return {
    state: b ?? 'on', ...(c.tripped ? {stopped_itself_because: c.tripped.reason} : {}), ...(b === 'paused' ? {paused_until: new Date(c.paused_until).toLocaleString()} : {}),
    busy: existsSync(files.lock), lanes: Object.fromEntries(Object.keys(cfg.lanes).map(n => [n, c.lanes_off.includes(n) ? 'off' : 'on'])),
    claude_runs_today: s.day === dayOf(now) ? s.runs : 0, daily_limit: c.limit, last_check: s.last_tick ? new Date(s.last_tick).toLocaleString() : 'never', ...(s.last_error ? {last_error: s.last_error} : {}),
    ...(s.outbox.length ? {notices_not_delivered_yet: s.outbox.length} : {}),
    waiting: all.filter(e => PENDING.has(e.status)).map(e => ({ref: e.ref, lane: e.lane, ...(e.error ? {error: e.error} : {})})),
    drafts_ready: by('drafted').map(e => ({ref: e.ref, lane: e.lane, category: e.category, urgency: e.urgency})),
    needs_you: by('failed').map(e => ({ref: e.ref, lane: e.lane, error: e.error})),
  }
}
export function showNote(files, ref) {
  if (!/^mail-[0-9a-f]{8}$/.test(String(ref))) throw fail('E_INVALID', 'give a reference such as mail-1a2b3c4d')
  try { return JSON.parse(readFileSync(join(files.notes, ref + '.json'), 'utf8')) } catch { throw fail('E_NOT_FOUND', 'no note for ' + ref) }
}
export const tailLog = (files, n = 20) => { try { return readFileSync(files.log, 'utf8').trim().split('\n').slice(-n) } catch { return [] } }
