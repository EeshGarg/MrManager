// Gmail access for the mail worker, through the owner's already configured local Gmail MCP server (stdio). Sign-in tokens are never
// read here. Only three tools can be called, and drafts can only be created or listed: this module cannot send, label or delete.
import {spawn, execFile} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'

const fail = (code, msg) => Object.assign(new Error(msg), {code})
const TOOLS = new Set(['search_gmail_messages', 'get_gmail_message_content', 'draft_gmail_message'])
const DRAFT_ACTIONS = new Set(['create', 'list'])

export function assertAllowed(tool, args = {}) {
  if (!TOOLS.has(tool)) throw fail('E_FORBIDDEN', `the mail worker may not call ${tool}`)
  if (tool === 'draft_gmail_message' && !DRAFT_ACTIONS.has(args.action)) throw fail('E_FORBIDDEN', 'the mail worker may only create or list drafts')
}

// The server entry as the owner configured it for Claude Code (~/.claude.json, user scope).
export function serverSpec(name, {home = homedir()} = {}) {
  let j
  try { j = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) } catch { throw fail('E_CONFIG', 'cannot read the Claude Code configuration') }
  const s = j.mcpServers?.[name]
  if (!s?.command) throw fail('E_CONFIG', `no local MCP server named "${name}" is configured`)
  return {command: s.command, args: s.args ?? [], env: s.env ?? {}}
}

// Ends a process this worker started, including its children. Never called with any other pid.
// taskkill /T can be refused ("Access denied"), for example in a non-interactive SSH logon. The direct child is then
// still ended with TerminateProcess, so a stop or timeout never leaves it running.
export function killTree(child, {taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')} = {}) {
  if (!child?.pid || child.exitCode !== null) return
  if (process.platform !== 'win32') { child.kill('SIGKILL'); return }
  execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true}, err => { if (err && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
}

export async function connect(spec, {timeoutMs = 90000, spawnFn = spawn} = {}) {
  const child = spawnFn(spec.command, spec.args, {env: {...process.env, ...spec.env}, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false})
  const pending = new Map()
  let seq = 0, buf = '', dead = null
  const die = e => { dead ??= e; for (const p of pending.values()) p.reject(dead); pending.clear() }
  child.once('error', e => die(fail('E_GMAIL', 'the Gmail server did not start: ' + (e.code ?? 'error'))))
  child.once('close', () => die(fail('E_GMAIL', 'the Gmail server stopped')))
  child.stdin.on('error', () => {})
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', d => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      let m
      try { m = JSON.parse(line) } catch { continue }
      const p = pending.get(m.id)
      if (!p || m.method) continue
      pending.delete(m.id)
      m.error ? p.reject(fail('E_GMAIL', 'the Gmail server refused the request')) : p.resolve(m.result)
    }
  })
  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (dead) return reject(dead)
    const id = ++seq
    const t = setTimeout(() => { pending.delete(id); reject(fail('E_GMAIL', 'the Gmail server did not answer in time')) }, timeoutMs)
    pending.set(id, {resolve: v => { clearTimeout(t); resolve(v) }, reject: e => { clearTimeout(t); reject(e) }})
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n')
  })
  const close = () => { killTree(child); die(fail('E_GMAIL', 'the Gmail connection is closed')) }
  try {
    await rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'mrmanager-mail', version: '1'}})
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n')
  } catch (e) { close(); throw e }
  return {
    close,
    async call(tool, args) {
      assertAllowed(tool, args)
      const r = await rpc('tools/call', {name: tool, arguments: args})
      const text = (r?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n')
      // Error text can quote mail, so only a fixed message leaves this function.
      if (r?.isError) throw fail('E_GMAIL', /authenti|authoriz/i.test(text) ? 'Gmail needs you to sign in again' : 'the Gmail request failed')
      return text
    },
  }
}

// Search replies without message headers contain only ids and links, so no email text can imitate a result line.
export function parseSearch(text) {
  if (/^No messages found/.test(text)) return []
  if (!/^Found \d+ messages/.test(text)) throw fail('E_GMAIL', 'unexpected search reply from the Gmail server')
  return [...text.matchAll(/^\s*\d+\. Message ID: ([0-9a-f]{8,32})\s*$[\s\S]*?^\s*Thread ID: ([0-9a-f]{8,32})\s*$/gm)].map(m => ({id: m[1], thread: m[2]}))
}

// A repeated header means an email tried to add its own header line (for example through its subject): refuse it.
export function parseMessage(text) {
  const mark = '\n--- BODY ---\n', i = text.indexOf(mark)
  if (i < 0) throw fail('E_MAIL', 'unexpected message format')
  // A second marker may mean the subject closed the header block early to hide the real sender.
  if (text.indexOf(mark, i + 1) >= 0) throw fail('E_MAIL', 'the email imitates the message format')
  const headers = {}
  for (const line of text.slice(0, i).split(/\r\n|\r|\n/)) {
    const m = /^([A-Za-z-]+): ?(.*)$/.exec(line)
    if (!m) continue
    const k = m[1].toLowerCase()
    if (k in headers) throw fail('E_MAIL', 'the email repeats a header')
    headers[k] = m[2].trim()
  }
  if (!headers.from) throw fail('E_MAIL', 'the email has no sender')
  return {headers, body: text.slice(i + 14).replace(/\r\n/g, '\n').trim()}
}

// Exactly one plain address, or null. Anything ambiguous (two addresses, odd characters) is null.
export function addressOf(header) {
  const s = String(header ?? '').trim()
  const m = /^(?:[^<>]*<([^<>\s]+)>|([^<>\s]+))$/.exec(s)
  const a = (m?.[1] ?? m?.[2] ?? '').toLowerCase()
  if (!/^[a-z0-9._%+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(a)) return null
  return a
}
