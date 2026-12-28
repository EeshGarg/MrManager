// Adversarial round 1: HTTP auth/origin/body edges and MCP JSON-RPC edges. Sandbox daemon on an OS-assigned port,
// temp MR_ROOT, never the live daemon. Run alone: node --disable-warning=ExperimentalWarning --test tests/adversarial-http-mcp.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sandbox, raw, REPO} from './helpers/sandbox.mjs'

test('http: auth, origin, host and body edges are refused cleanly', {timeout: 600000}, async () => {
  const sb = await sandbox({tag: 'mr-advh-'})
  try {
    const d = await sb.startDaemon()
    const post = (path, o = {}) => raw(sb.port, {path, headers: {'Content-Type': 'application/json', ...o.headers}, body: o.body ?? '{}', ...o.rest})
    const bearer = t => ({Authorization: 'Bearer ' + t})

    // missing / garbled tokens on an authenticated op
    assert.equal((await post('/v1/projects')).status, 401, 'no token')
    for (const bad of ['x', 'a'.repeat(63), 'a'.repeat(65), sb.owner.toUpperCase(), sb.owner + 'a', sb.owner.slice(0, 63) + 'g'])
      assert.equal((await post('/v1/projects', {headers: bearer(bad)})).status, 401, 'garbled token ' + bad.length)
    assert.equal((await post('/v1/projects', {headers: {Authorization: sb.owner}})).status, 401, 'no Bearer scheme')
    assert.equal((await post('/v1/projects?token=' + sb.owner)).status, 404, 'token in query is not an auth path')
    // enrollment token is not the owner token
    assert.equal((await post('/v1/projects', {headers: bearer(sb.enroll)})).status, 403, 'enroll token on owner op')
    assert.equal((await post('/v1/shutdown', {headers: bearer(sb.enroll)})).status, 403, 'enroll token cannot shut down')
    // origin / host (DNS rebinding, browsers)
    assert.equal((await post('/v1/version', {headers: {Origin: 'http://evil.example'}})).status, 403)
    assert.equal((await post('/v1/version', {headers: {Origin: 'null'}})).status, 403)
    assert.equal((await raw(sb.port, {path: '/v1/version', host: 'evil.example', headers: {'Content-Type': 'application/json'}, body: '{}'})).status, 403)
    assert.equal((await raw(sb.port, {path: '/v1/version', host: `localhost:${sb.port}`, headers: {'Content-Type': 'application/json'}, body: '{}'})).status, 403)
    // body edges: none of these may be a 500
    const owner = bearer(sb.owner)
    for (const body of ['null', '[]', '5', '"s"', 'true', '{', '{"a":1}', '\u0000', '{"__proto__":{"x":1}}', '{"constructor":{"prototype":{}}}']) {
      const r = await post('/v1/approve', {headers: owner, body})
      assert.ok(r.status >= 400 && r.status < 500, `body ${JSON.stringify(body)} -> ${r.status}`)
    }
    assert.equal((await post('/v1/version', {headers: {'Content-Type': 'text/plain'}})).status, 400, 'wrong content type')
    assert.equal((await raw(sb.port, {path: '/v1/version', headers: {}, body: '{}'})).status, 400, 'missing content type')
    // oversized body (bytes and multibyte characters) is a 413, not a hang or 500
    assert.equal((await post('/v1/version', {body: JSON.stringify({x: 'a'.repeat(20000)})})).status, 413)
    // numbers: NaN/Infinity/huge are invalid input, not internal errors
    for (const body of ['{"project":"p","weight":1e999}', '{"project":"p","weight":-1}', '{"project":"p","weight":1.5}', '{"project":"p","weight":9007199254740993}', '{"project":"p","weight":"1"}']) {
      const r = await post('/v1/approve', {headers: owner, body})
      assert.equal(r.status, 400, body)
    }
    // path-ish names never reach the filesystem: labels and ids are pattern bound
    for (const bad of ['../x', '..\\x', 'a/b', 'a\u0000b', 'CON:', 'a b', '\u202e', 'a'.repeat(65), 'é'])
      assert.equal((await post('/v1/approve', {headers: owner, body: JSON.stringify({project: bad})})).status, 400, 'project ' + JSON.stringify(bad))
    // a project op with the enroll token is "register first", never a 500
    assert.equal((await post('/v1/council', {headers: bearer(sb.enroll)})).status, 409)
    // very long and odd URLs
    assert.equal((await post('/v1/' + 'a'.repeat(5000))).status, 404)
    assert.equal((await post('/v1/version/extra')).status, 404)
    assert.equal((await post('/v1/Version')).status, 404)
    // the daemon survived all of it
    assert.equal((await post('/v1/version')).status, 200)
    assert.equal(d.child.exitCode, null)
  } finally { await sb.cleanup() }
})

test('http: a bad-token flood is rate limited without locking out the real owner', {timeout: 600000}, async () => {
  const sb = await sandbox({tag: 'mr-advr-'})
  try {
    await sb.startDaemon()
    // The daemon counts per wall-clock minute, so a flood that straddles a minute boundary (likely on a slow host) is split over
    // two counters. Only a round that started and ended in one minute, or that was limited, decides.
    const minute = () => Math.floor(Date.now() / 60000)
    let limited = 0, decided = false
    for (let round = 0; round < 5 && !decided; round++) {
      const m0 = minute()
      for (let i = 0; i < 140; i++) if ((await sb.api('f'.repeat(64), 'projects')).status === 429) limited++
      decided = limited > 0 || minute() === m0
    }
    assert.ok(limited > 0, 'flood is limited')
    assert.equal((await sb.api(sb.owner, 'projects')).status, 200, 'owner still served')
  } finally { await sb.cleanup() }
})

// ---- MCP JSON-RPC ----
function mcpHarness(env, root) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'mcp', '--root', root], {env, cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true})
  let buf = '', err = ''
  const lines = [], waiters = []
  child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1) } waiters.splice(0).forEach(w => w()) })
  child.stderr.on('data', d => err += d)
  const exited = new Promise(r => child.once('exit', (c, s) => r({code: c, sig: s})))
  const send = s => child.stdin.write((typeof s === 'string' ? s : JSON.stringify(s)) + '\n')
  const next = async (ms = 120000) => {
    const t0 = Date.now()
    while (!lines.length) {
      if (Date.now() - t0 > ms) return undefined
      await Promise.race([new Promise(r => waiters.push(r)), exited, new Promise(r => setTimeout(r, 200))])
      if (child.exitCode !== null) break
    }
    const l = lines.shift()
    return l === undefined ? undefined : JSON.parse(l)
  }
  return {child, send, next, err: () => err, exited, kill: () => child.kill()}
}

test('mcp: malformed and odd JSON-RPC input never kills the server', {timeout: 600000}, async () => {
  const sb = await sandbox({tag: 'mr-advm-'})
  const nongit = mkdtempSync(join(tmpdir(), 'mr-advm-ng-'))
  const m = mcpHarness(sb.env, nongit)
  try {
    m.send({jsonrpc: '2.0', id: 1, method: 'ping'})
    assert.deepEqual((await m.next()).result, {})
    // parse error answers with id null
    m.send('{not json')
    assert.equal((await m.next()).error.code, -32700)
    // a JSON value that is not an object: must be an error response (or ignored), never a crash
    for (const v of ['null', '5', '"x"', 'true']) {
      m.send(v)
      m.send({jsonrpc: '2.0', id: 'after-' + v, method: 'ping'})
      const r = await m.next()
      assert.ok(r, `server answered after ${v} (exit ${JSON.stringify(m.child.exitCode)}; stderr ${m.err().slice(-300)})`)
      if (r.id === null) { assert.ok(r.error); assert.equal((await m.next()).id, 'after-' + v) } else assert.equal(r.id, 'after-' + v)
    }
    // unknown method, missing method, bad tool call shapes
    m.send({jsonrpc: '2.0', id: 2, method: 'no/such'}); assert.equal((await m.next()).error.code, -32601)
    m.send({jsonrpc: '2.0', id: 3}); assert.ok([-32600, -32601].includes((await m.next()).error.code))
    m.send({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'nope', arguments: {}}}); assert.equal((await m.next()).error.code, -32602)
    m.send({jsonrpc: '2.0', id: 5, method: 'tools/call', params: {name: 'status', arguments: [1]}}); assert.equal((await m.next()).error.code, -32602)
    m.send({jsonrpc: '2.0', id: 6, method: 'tools/call', params: null}); assert.ok((await m.next()).error)
    m.send({jsonrpc: '2.0', id: 7, method: 'tools/call', params: {name: {}, arguments: null}}); assert.ok((await m.next()).error)
    m.send({jsonrpc: '2.0', id: 8, method: 'tools/call', params: {name: 'projects', arguments: {}}}); assert.equal((await m.next()).error.code, -32602, 'owner ops are not exposed')
    // odd ids are echoed back verbatim
    for (const id of [0, -1, 1.5, 'a b/../\u0000', {a: 1}]) {
      m.send({jsonrpc: '2.0', id, method: 'ping'})
      assert.deepEqual((await m.next()).id, id)
    }
    // notifications (no id) get no reply
    m.send({jsonrpc: '2.0', method: 'notifications/initialized'})
    m.send({jsonrpc: '2.0', id: 9, method: 'ping'})
    assert.equal((await m.next()).id, 9)
    // JSON-RPC batch (arrays): every request in it must be answered or rejected, not silently dropped
    m.send([{jsonrpc: '2.0', id: 10, method: 'ping'}, {jsonrpc: '2.0', id: 11, method: 'ping'}])
    const b = await m.next(4000)
    assert.ok(b !== undefined, 'a batch request received no reply at all (client would hang)')
    m.send({jsonrpc: '2.0', id: 12, method: 'ping'})
    assert.equal(m.child.exitCode, null, 'server alive at end')
  } finally { m.kill(); await Promise.race([m.exited, new Promise(r => setTimeout(r, 3000))]); rmSync(nongit, {recursive: true, force: true}); await sb.cleanup() }
})
