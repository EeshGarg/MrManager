// Client version awareness and mrm_call forwarding: a long-running MCP server keeps the tool list it started with, so the daemon records
// each session's client version, flags older ones, and forwards any MCP-eligible operation on request. Sandbox only.
// Run alone: node --disable-warning=ExperimentalWarning --test tests/client-version.test.mjs
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {join} from 'node:path'
import {sandbox, REPO} from './helpers/sandbox.mjs'
import {OPS, mcpTools, mcpEligible} from '../lib/ops.mjs'
import {VERSION} from '../lib/paths.mjs'
import {writeSecret} from '../lib/secrets.mjs'
process.env.MR_SECRET_BACKEND = 'file'   // client-side secret store: plain files, sandbox only
import {cmpVersion, staleMarkdown, staleClients, staleServerNote} from '../lib/clientver.mjs'

const reg = (sb, core, name, extra = {}, session = 's-' + name) => {
  const dir = sb.repo(name)
  const r = core.handle(sb.enroll, 'register', {root: dir, worktree: dir, provider: 'claude', session, ...extra})
  return sb.actor(core, r.project, r.key, dir, r)
}
const older = '0.0.1'

test('version compare and stale detection are pure and treat unknown as not-older', () => {
  assert.equal(cmpVersion('0.16.9', '0.16.10'), -1)
  assert.equal(cmpVersion('0.17.0', '0.16.10'), 1)
  assert.equal(cmpVersion('1.0.0-rc1', '1.0.0'), 0)
  assert.equal(cmpVersion('junk', '1.0.0'), null)
  const rows = [{project: 'a', client: 'mcp', version: '0.1.0'}, {project: 'a', client: 'mcp', version: '9.9.9'}, {project: 'b', client: 'mcp', version: null},
    {project: 'c', client: 'cli', version: null}, {project: 'd', client: 'mcp', version: 'junk'}]
  const r = staleClients(rows, '1.0.0')
  assert.deepEqual([r.sessions, r.projects, r.project_ids], [2, 2, ['a', 'b']])
  assert.match(r.action, /restart the AI session to load v1\.0\.0/)
  assert.equal(staleClients([], '1.0.0').action, null)
  assert.match(staleMarkdown(r), /2 live session\(s\) in 2 project\(s\).*restart the AI session to load v1\.0\.0/)
  assert.match(staleMarkdown(staleClients([], '1.0.0')), /None\./)
  assert.match(staleServerNote('1.0.0', '0.9.0'), /MrManager v1\.0\.0 installed; this MCP server is v0\.9\.0.*restart the session.*mrm_call/)
  assert.equal(staleServerNote('1.0.0', '1.0.0'), null)
  assert.equal(staleServerNote('1.0.0', 'junk'), null)
})

test('daemon records client versions; stale clients are listed in health and the hourly report text; old clients still work', async () => {
  const sb = await sandbox({tag: 'mr-cver-', disclosure: 'restricted'})
  try {
    const core = sb.core()
    const old = reg(sb, core, 'oldmcp', {client: 'mcp', client_version: older})
    const cur = reg(sb, core, 'curmcp', {client: 'mcp', client_version: VERSION})
    const legacy = reg(sb, core, 'legacymcp', {client: 'mcp'})            // pre-feature server: no version field at all
    const cli = reg(sb, core, 'plaincli', {client: 'cli'})                // not an MCP server: unknown version is not stale
    assert.equal(cli.call('heartbeat', {session: cli.reg.session}).project, cli.id, 'old-style heartbeat still works')
    assert.equal(old.code('heartbeat', {session: old.reg.session, client_version: 'not a version!'}), 'E_INVALID')

    const owner = sb.ownerCall(core, 'health').stale_clients
    assert.equal(owner.sessions, 2)
    assert.deepEqual(owner.project_ids, [old.id, legacy.id].sort())
    assert.equal(owner.installed, VERSION)
    assert.match(owner.action, new RegExp(`restart the AI session to load v${VERSION.replaceAll('.', '\\.')}`))

    // Non-owner output goes through the compartment viewer: another restricted project is only a pseudonym.
    const seen = JSON.stringify(cur.call('health').stale_clients)
    assert.ok(!seen.includes(old.id) && !seen.includes(legacy.id), 'real ids of other restricted projects are not shown')
    assert.match(seen, /member-[0-9a-f]{12}/)
    assert.deepEqual(old.call('health').stale_clients.project_ids.includes(old.id), true, 'a project sees itself')

    // A heartbeat that carries the current version clears the flag; deregister drops the record.
    old.call('heartbeat', {session: old.reg.session, client_version: VERSION})
    assert.equal(sb.ownerCall(core, 'health').stale_clients.sessions, 1)
    legacy.call('deregister', {session: legacy.reg.session})
    assert.equal(sb.ownerCall(core, 'health').stale_clients.sessions, 0)
    assert.equal(core.db.prepare('SELECT count(*) n FROM session_client WHERE id=?').get(legacy.reg.session).n, 0)
    // Silent sessions are not "live": a stale record that stopped beating drops out of the count.
    old.call('heartbeat', {session: old.reg.session, client_version: older})
    assert.equal(sb.ownerCall(core, 'health').stale_clients.sessions, 1)
    sb.setClock(sb.T0 + 10 + 400)
    assert.equal(sb.ownerCall(core, 'health').stale_clients.sessions, 0)
  } finally { await sb.cleanup() }
})

test('mrm_call forwards MCP-eligible operations only, under the caller\'s own authority', async () => {
  const sb = await sandbox({tag: 'mr-mrmcall-'})
  try {
    const core = sb.core()
    const p = reg(sb, core, 'forwarder', {client: 'mcp', client_version: VERSION})
    assert.ok(mcpTools().some(t => t.name === 'mrm_call'))
    assert.equal(p.call('mrm_call', {op: 'version'}).version, VERSION)
    // The inner operation's schema and auth are enforced by the daemon.
    assert.equal(p.code('mrm_call', {op: 'checkpoint', input: {}}), 'E_INVALID')
    assert.equal(p.code('mrm_call', {op: 'checkpoint', input: {label: 'x', summary: 'y', extra: 1}}), 'E_INVALID')
    p.call('mrm_call', {op: 'checkpoint', input: {label: 'viaforward', summary: 'ok'}})
    assert.ok(JSON.stringify(p.call('checkpoints')).includes('viaforward'), 'the forwarded write really happened for this project')
    // Owner operations, the owner token, recursion, unknown ops and bad shapes are all refused.
    for (const op of Object.keys(OPS).filter(n => OPS[n].auth === 'owner')) assert.equal(p.code('mrm_call', {op, input: {}}), 'E_FORBIDDEN', op)
    assert.equal(p.code('mrm_call', {op: 'mrm_call', input: {op: 'version'}}), 'E_FORBIDDEN')
    assert.equal(p.code('mrm_call', {op: 'no_such_op'}), 'E_UNSUPPORTED')
    assert.equal(p.code('mrm_call', {op: '../x'}), 'E_INVALID')
    assert.equal(p.code('mrm_call', {op: 'version', input: 'x'}), 'E_INVALID')
    assert.equal(codeOf(() => core.handle(sb.owner, 'mrm_call', {op: 'version'})), 'E_FORBIDDEN', 'owner credential is never accepted through the MCP path')
    assert.equal(codeOf(() => core.handle(null, 'mrm_call', {op: 'version'})), 'E_AUTH')
    // An enrollment token cannot reach a project-only operation this way either.
    assert.equal(codeOf(() => core.handle(sb.enroll, 'mrm_call', {op: 'checkpoints'})), 'E_NOT_REGISTERED')
    // Eligibility is one definition: owner ops and ops marked mcp:false are not eligible.
    assert.equal(mcpEligible({auth: 'any'}), true)
    assert.equal(mcpEligible({auth: 'owner'}), false)
    assert.equal(mcpEligible({auth: 'any', mcp: false}), false)
    assert.equal(mcpEligible(undefined), false)
  } finally { await sb.cleanup() }
})

const codeOf = fn => { try { fn(); return null } catch (e) { return e.code ?? 'THROWN:' + e.message } }

test('an MCP server older than the daemon registers its version, notes the upgrade in tools/list and reaches ops through mrm_call', {timeout: 600000}, async () => {
  const sb = await sandbox({tag: 'mr-cvermcp-'})
  let child
  try {
    await sb.startDaemon()
    writeSecret(sb.paths, 'enroll', sb.enroll)   // what the installer provisions for the client
    const root = sb.repo('mcpproj')
    const env = {...sb.env, MR_TEST_MCP_VERSION: '0.0.1', MR_TEST_VERSION_TIMEOUT_MS: '120000'}
    child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'mcp', '--root', root], {env, cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true})
    let buf = ''
    const lines = []
    child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1) } })
    const rpc = async (id, method, params) => {
      child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n')
      for (let i = 0; i < 1800 && child.exitCode === null; i++) {
        const j = lines.findIndex(l => JSON.parse(l).id === id)
        if (j >= 0) return JSON.parse(lines.splice(j, 1)[0])
        await new Promise(r => setTimeout(r, 100))
      }
      throw Error('no reply to ' + method)
    }
    const init = await rpc(1, 'initialize', {protocolVersion: '2025-06-18'})
    assert.ok(init.result, JSON.stringify(init))
    assert.equal(init.result.serverInfo.version, '0.0.1')
    assert.match(init.result.instructions, /restart the session/)
    const list = await rpc(2, 'tools/list', {})
    const forward = list.result.tools.find(t => t.name === 'mrm_call')
    assert.ok(forward, 'mrm_call is a tool')
    assert.match(forward.description, new RegExp(`^MrManager v${VERSION.replaceAll('.', '\\.')} installed; this MCP server is v0\\.0\\.1`))
    assert.ok(!list.result.tools.some(t => t.name === 'projects' || t.name === 'shutdown'), 'owner ops stay off MCP')
    const viaForward = await rpc(3, 'tools/call', {name: 'mrm_call', arguments: {op: 'version'}})
    assert.equal(viaForward.result.isError, undefined, JSON.stringify(viaForward))
    assert.equal(viaForward.result.structuredContent.version, VERSION)
    const refused = await rpc(4, 'tools/call', {name: 'mrm_call', arguments: {op: 'projects'}})
    assert.equal(refused.result.isError, true)
    assert.match(refused.result.content[0].text, /^E_FORBIDDEN/)
    // The registration reached the daemon with the old version, so health reports it as stale.
    const h = (await sb.api(sb.owner, 'health')).data
    assert.equal(h.stale_clients.sessions, 1)
    assert.match(h.stale_clients.action, /restart the AI session/)
  } finally {
    try { child?.kill() } catch {}
    await sb.cleanup()
  }
})
