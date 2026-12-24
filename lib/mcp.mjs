// stdio MCP server. One process per agent session: it registers itself, sends heartbeats every 60 s
// deterministically (no LLM involvement) and deregisters on exit. Owner operations are never exposed.
import {createInterface} from 'node:readline'
import {randomBytes} from 'node:crypto'
import {resolve} from 'node:path'
import {mcpTools, LIMITS} from './ops.mjs'
import {VERSION} from './paths.mjs'
import {call, registerHere, tokenFor, tryProject, startDaemon, projectSecret} from './client.mjs'
import {readSecret} from './secrets.mjs'

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05']

export async function mcp(paths, {provider = 'claude', root = process.env.MR_PROJECT_ROOT || process.cwd()} = {}) {
  const out = m => process.stdout.write(JSON.stringify(m) + '\n')
  const log = (...a) => process.stderr.write('[mrmanager] ' + a.join(' ') + '\n')
  const session = `mcp-${provider}-${process.pid}-${randomBytes(3).toString('hex')}`
  const project = tryProject(resolve(root))
  let registration = null, beat = null, daemonTried = false
  const tools = mcpTools().map(t => t.name === 'register' ? {...t, description: 'Register this repository and session now (normally automatic)', inputSchema: {type: 'object', properties: {}, additionalProperties: false}} : t)

  async function ensureRegistered() {
    if (!project) return {status: 'UNAVAILABLE', note: 'MCP server was not started inside a Git repository; pass --root'}
    try {
      registration = await registerHere(paths, {root: project.worktree, provider, session, client: 'mcp'})
    } catch (e) {
      if (e.code === 'E_UNAVAILABLE' && !daemonTried) { daemonTried = true; await startDaemon(paths); return ensureRegistered() }
      throw e
    }
    // Heartbeat always runs: while pending it re-registers, so approval takes effect without agent action.
    if (!beat) beat = setInterval(async () => {
      if (['PENDING_APPROVAL', 'KEY_EXISTS'].includes(registration?.status)) { try { await ensureRegistered() } catch {} ; return }
      if (registration?.status === 'DENIED') return
      try { await invoke('heartbeat', {session}) }
      catch (e) { if (['E_NOT_REGISTERED', 'E_AUTH'].includes(e.code)) try { await ensureRegistered() } catch {} }
    }, LIMITS.heartbeatSeconds * 1000)
    return registration
  }
  async function invoke(op, args, idem) {
    const run = () => call(paths, op, args, {token: tokenFor(paths, op, project), idempotencyKey: idem})
    try { return await run() } catch (e) {
      // Another session may have rotated the project key: re-read once from protected storage.
      if (e.code === 'E_AUTH' && project && readSecret(paths, projectSecret(project.id))) return run()
      if (e.code === 'E_NOT_REGISTERED' && op !== 'heartbeat' && project) { await ensureRegistered(); return run() }
      throw e
    }
  }
  ensureRegistered().then(r => log('registered', r.project ?? '', r.status)).catch(e => log('registration deferred:', e.code ?? '', e.message))

  for await (const line of createInterface({input: process.stdin})) {
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { out({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'parse error'}}); continue }
    // Valid JSON that is not a request object (null, number, string, batch array) used to throw outside the try below and kill the server.
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) { out({jsonrpc: '2.0', id: null, error: {code: -32600, message: Array.isArray(msg) ? 'batch requests are not supported' : 'invalid request'}}); continue }
    if (msg.id === undefined || msg.id === null) continue   // notifications
    try {
      let result
      if (msg.method === 'initialize') {
        const want = msg.params?.protocolVersion
        result = {protocolVersion: SUPPORTED.includes(want) ? want : SUPPORTED[0], capabilities: {tools: {}},
          serverInfo: {name: 'mrmanager', version: VERSION},
          instructions: 'Mr. Manager coordinates subscription capacity across projects. Registration and heartbeats are automatic. Use status/allocation before heavy work; join the hourly council with statement, propose and vote; take part in every 15-minute legislative session (legislature_inbox, legislature_agenda, then ballot on every item or acknowledge a session with no business). Allocations are advisory budget points, not provider credits.'}
      } else if (msg.method === 'ping') result = {}
      else if (msg.method === 'tools/list') result = {tools}
      else if (msg.method === 'tools/call') {
        const name = msg.params?.name, raw = msg.params?.arguments ?? {}
        if (typeof raw !== 'object' || Array.isArray(raw)) throw Object.assign(Error('arguments must be an object'), {rpc: -32602})
        const args = {...raw}
        if (!tools.some(t => t.name === name)) throw Object.assign(Error('unknown tool'), {rpc: -32602})
        try {
          let data
          if (name === 'register') data = await ensureRegistered()
          else {
            if (!registration && name !== 'version') await ensureRegistered().catch(() => {})
            const schema = tools.find(t => t.name === name).inputSchema
            if (schema.properties?.pool && !args.pool) args.pool = provider
            if (schema.properties?.session && !args.session) args.session = session
            data = await invoke(name, args, `mcp-${session}-${String(msg.id).replace(/[^\w.:-]/g, '_').slice(0, 40)}`)
          }
          result = {content: [{type: 'text', text: JSON.stringify(data)}], structuredContent: data}
        } catch (e) { result = {isError: true, content: [{type: 'text', text: `${e.code ?? 'E_INTERNAL'}: ${e.message}`}]} }
      } else throw Object.assign(Error('method not found'), {rpc: -32601})
      out({jsonrpc: '2.0', id: msg.id, result})
    } catch (e) { out({jsonrpc: '2.0', id: msg.id, error: {code: e.rpc ?? -32603, message: e.message}}) }
  }
  clearInterval(beat)
  if (registration?.project) try { await invoke('deregister', {session}) } catch {}
}
