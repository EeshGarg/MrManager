// Client version awareness (pure, zero deps). A long-running MCP server keeps the tool list and code it started with, so the daemon
// records the version each live session reports and flags sessions older than the installed version: the fix is to restart the AI session.
export const CLIENT_VERSION = {type: 'string', maxLength: 32, pattern: '^[0-9][0-9A-Za-z.+-]{0,31}$'}

// Numeric major.minor.patch (a pre-release suffix is ignored). Returns null when either side is not a version: unknown is never "older".
export function parseVersion(v) {
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(String(v ?? ''))
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
export function cmpVersion(a, b) {
  const x = parseVersion(a), y = parseVersion(b)
  if (!x || !y) return null
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
  return 0
}

// rows: [{project, client, version}] for live AI sessions. A session is stale when it reports a version below `installed`, or is an MCP
// session that reports none (every MCP server that reports a version is newer than every one that does not). Counts and project ids only.
export function staleClients(rows, installed) {
  const stale = rows.filter(r => r.version ? cmpVersion(r.version, installed) === -1 : r.client === 'mcp')
  const projects = [...new Set(stale.map(r => r.project))].sort()
  return {installed, sessions: stale.length, projects: projects.length, project_ids: projects,
    action: stale.length ? `stale client: restart the AI session to load v${installed}` : null}
}
export function staleMarkdown(r) {
  const L = ['## Stale clients']
  if (!r.sessions) L.push('None.')
  else L.push(`- ${r.sessions} live session(s) in ${r.projects} project(s) run a client older than v${r.installed}: restart the AI session to load v${r.installed}`, `- projects: ${r.project_ids.join(', ')}`)
  return L.join('\n') + '\n'
}

// Note shown by an MCP server whose own version is older than the daemon's; null when current, newer, or unknown.
export function staleServerNote(daemonVersion, own) {
  return cmpVersion(own, daemonVersion) === -1
    ? `MrManager v${daemonVersion} installed; this MCP server is v${own} - restart the session to load new tools; meanwhile use mrm_call`
    : null
}
