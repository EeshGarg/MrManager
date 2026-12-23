// Project-level MCP config for a repository (`mr mcp-config`). Points at the stable `current` install path so
// upgrades never break it. Contains no tokens: the MCP server registers itself and reads secrets from protected storage.
import {existsSync, readFileSync, writeFileSync, renameSync, unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {discoverProject, within} from './identity.mjs'
import {coded} from './schema.mjs'

export function serverEntry(paths, provider, node = process.execPath) {
  return {command: node, args: [join(paths.current, 'mr.mjs'), 'mcp', '--provider', provider, '--root', '.']}
}

export function codexToml(entry) {
  return `[mcp_servers.mrmanager]\ncommand = ${JSON.stringify(entry.command)}\nargs = ${JSON.stringify(entry.args)}\n`
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// Merge entry into existing .mcp.json text (or null). Returns {doc, changed, replaced}; throws on malformed / conflict.
export function mergeMcpJson(text, entry, {force = false} = {}) {
  let doc = {}
  if (text !== null && text.trim() !== '') {
    try { doc = JSON.parse(text) } catch { throw coded('E_MALFORMED', '.mcp.json is not valid JSON; fix or remove it first') }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw coded('E_MALFORMED', '.mcp.json must contain a JSON object')
    if (doc.mcpServers !== undefined && (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)))
      throw coded('E_MALFORMED', '.mcp.json "mcpServers" must be an object')
  }
  const servers = doc.mcpServers ?? {}
  const old = servers.mrmanager
  if (old !== undefined && same(old, entry)) return {doc, changed: false, replaced: false}
  if (old !== undefined && !force) throw coded('E_CONFLICT', 'a different "mrmanager" entry already exists in .mcp.json; use --force to replace it')
  return {doc: {...doc, mcpServers: {...servers, mrmanager: entry}}, changed: true, replaced: old !== undefined}
}

export function mcpConfig(paths, cfg, {root = '.', provider = 'claude', write = false, force = false, node} = {}) {
  if (!['claude', 'codex'].includes(provider)) throw coded('E_INVALID', 'provider must be claude or codex')
  const entry = serverEntry(paths, provider, node)
  const out = provider === 'claude'
    ? {provider, file: '.mcp.json', snippet: {mcpServers: {mrmanager: entry}}}
    : {provider, file: 'config.toml (Codex)', snippet: codexToml(entry)}
  if (!write) return {...out, written: false}
  if (provider !== 'claude') throw coded('E_INVALID', '--write is supported only for the Claude Code .mcp.json; paste the Codex snippet into its config manually')
  const id = discoverProject(root)   // throws E_NOT_GIT outside a repository
  if (!(cfg.approval?.auto_approve_under ?? []).some(r => within(id.root, r)))
    throw coded('E_FORBIDDEN', 'repository is not under an approved root: ' + id.root)
  const file = join(id.worktree, '.mcp.json')
  const m = mergeMcpJson(existsSync(file) ? readFileSync(file, 'utf8') : null, entry, {force})
  if (m.changed) {
    const tmp = file + '.tmp'
    try { writeFileSync(tmp, JSON.stringify(m.doc, null, 2) + '\n'); renameSync(tmp, file) } catch (e) { try { unlinkSync(tmp) } catch {} ; throw e }
  }
  return {...out, file, written: m.changed, unchanged: !m.changed, replaced: m.replaced}
}
