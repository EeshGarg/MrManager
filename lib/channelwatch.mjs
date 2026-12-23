// Deterministic channel watcher for the daemon (call poll() about once a minute). No LLM, no execution.
// Keeps headers and titles only, never bodies. Everything it reports is informational, never an instruction.
import {statSync} from 'node:fs'
import {read, readNew, sanitize} from './channel.mjs'

const WINDOW = 16 * 1024          // bytes read per item
const ADDR_WINDOW = 2 * 1024      // bytes scanned for an alias in requests/ and responses/
const BASE_BACKOFF = 60 * 1000
const MAX_BACKOFF = 30 * 60 * 1000
const HEADER_KEYS = ['id', 'from', 'to', 'kind', 'classification', 'in_reply_to']
const ADDRESSED_SUBS = ['requests', 'responses']
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const clip = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) || null : null

// Header lines come only from the front matter (or the lines before the first blank line), never the body.
function mdHeader(text) {
  const lines = text.split(/\r?\n/).slice(0, 40)
  const fm = lines[0]?.trim() === '---'
  const out = {}
  for (let i = fm ? 1 : 0; i < lines.length; i++) {
    const line = lines[i]
    if (fm && line.trim() === '---') break
    if (!fm && line.trim() === '') break
    const m = /^([a-z_]+):\s*(.*)$/.exec(line)
    if (m && HEADER_KEYS.includes(m[1]) && !(m[1] in out)) out[m[1]] = m[2]
  }
  return out
}

// Top-level keys of a JSON message. A file that does not parse (for example, cut at 16 KB) yields no header.
function jsonHeader(text) {
  let j
  try { j = JSON.parse(text) } catch { return {} }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return {}
  const out = {}
  for (const k of HEADER_KEYS) if (typeof j[k] === 'string') out[k] = j[k]
  if (typeof j.subject === 'string') out.title = j.subject
  else if (typeof j.title === 'string') out.title = j.title
  return out
}

export function createWatcher({dir, cursorFile, self = 'mrmanager', aliases = ['mrmanager', 'mr manager', 'mr. manager', 'mrm'], maxItems = 200} = {}) {
  if (!dir || !cursorFile) throw new Error('dir and cursorFile are required')
  const names = [...new Set([self, ...aliases].map(a => String(a).trim().toLowerCase()).filter(Boolean))]
  const aliasRe = new RegExp(`(?<![a-z0-9])(?:${names.map(esc).join('|')})(?![a-z0-9])`, 'i')
  const cap = Math.max(1, Math.floor(maxItems))
  const ring = []
  const st = {last_poll: null, errors: 0, fails: 0, last_error: null, backoff_until: null}

  const isAddressed = (sub, h, text) => {
    if (h.to && h.to.split(',').some(t => names.includes(t.trim().toLowerCase()))) return true
    return ADDRESSED_SUBS.includes(sub) && aliasRe.test(text.slice(0, ADDR_WINDOW))
  }

  function ingest(it) {
    const text = read(dir, it.sub, it.name, WINDOW).text
    const json = it.name.endsWith('.json')
    const h = json ? jsonHeader(text) : mdHeader(text)
    const heading = json ? h.title : /^#\s+(.+)$/m.exec(text)?.[1]
    const s = sanitize(text)
    return {
      sub: it.sub,
      name: it.name,
      from: clip(h.from, 80) ?? it.from,
      to: clip(h.to, 200),
      kind: clip(h.kind, 80),
      classification: clip(h.classification, 16),
      in_reply_to: clip(h.in_reply_to, 80),
      utc: it.utc,
      addressed: isAddressed(it.sub, h, text),
      title: clip(heading, 120),
      size: it.size,
      truncated: it.size > WINDOW,   // bytes past the 16 KB window were not scanned
      flagged: !s.ok,
      ...(s.ok ? {} : {problems: s.problems}),
    }
  }

  // Never throws. On a failed scan, waits 1, 2, 4 ... minutes (capped at 30) before the next attempt.
  function poll(now = Date.now()) {
    const t = new Date(now).getTime()
    st.last_poll = new Date(t).toISOString()
    if (st.backoff_until !== null && t < Date.parse(st.backoff_until)) return {ok: false, skipped: true, added: 0}
    let fresh
    try {
      if (!statSync(dir).isDirectory()) throw Object.assign(new Error('not a directory'), {code: 'ENOTDIR'})
      fresh = readNew(dir, cursorFile, {exclude_from: self})
    } catch (e) {
      st.errors++
      st.fails++
      st.last_error = e.code || 'error'   // code only: messages can contain profile paths
      const delay = Math.min(MAX_BACKOFF, BASE_BACKOFF * 2 ** (st.fails - 1))
      st.backoff_until = new Date(t + delay).toISOString()
      return {ok: false, added: 0, error: st.last_error}
    }
    st.fails = 0
    st.last_error = null
    st.backoff_until = null
    for (const it of fresh) {
      try { ring.push(ingest(it)) } catch { st.errors++ }
    }
    if (ring.length > cap) ring.splice(0, ring.length - cap)
    return {ok: true, added: fresh.length}
  }

  // Newest first. Returns copies, so callers cannot change the ring.
  function list({limit = 50, addressed_only = false} = {}) {
    const n = Math.max(0, Math.floor(limit))
    const out = []
    for (let i = ring.length - 1; i >= 0 && out.length < n; i--) {
      if (addressed_only && !ring[i].addressed) continue
      out.push({...ring[i]})
    }
    return out
  }

  // Counts cover the ring buffer; errors is cumulative.
  function stats() {
    return {
      last_poll: st.last_poll,
      items: ring.length,
      addressed: ring.filter(e => e.addressed).length,
      flagged: ring.filter(e => e.flagged).length,
      errors: st.errors,
      backoff_until: st.backoff_until,
    }
  }

  return {poll, list, stats}
}
