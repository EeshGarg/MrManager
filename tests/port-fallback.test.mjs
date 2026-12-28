// Port fallback: when the configured port cannot be bound (OS-excluded range -> EACCES, or held by another program
// -> EADDRINUSE), the daemon takes a deterministic alternate on 127.0.0.1 and publishes it; clients follow discovery;
// a second daemon never starts. See docs/KNOWN-ISSUES.md.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:net'
import {readFileSync, writeFileSync} from 'node:fs'
import {execFileSync, spawn} from 'node:child_process'
import {join} from 'node:path'
import {sandbox, REPO} from './helpers/sandbox.mjs'
import {fallbackPorts} from '../lib/daemon.mjs'
import {ping, call, discoveryPort} from '../lib/client.mjs'
import {verify} from '../lib/installer.mjs'

const listenOn = port => new Promise((ok, fail) => {
  const sockets = new Set(), s = createServer(c => { c.on("error", () => {}); sockets.add(c) })
  s.on('error', fail)
  s.listen(port, '127.0.0.1', () => ok({s, port: s.address().port, close: () => { for (const c of sockets) c.destroy(); return new Promise(r => s.close(r)) }}))
})
const readJson = f => JSON.parse(readFileSync(f, 'utf8'))
const sleep = ms => new Promise(r => setTimeout(r, ms))
// For the losing side of a race only: unref'd, so a generous bound does not keep the test process alive after the event arrived.
const bound = ms => new Promise(r => setTimeout(r, ms).unref())

// A port with nine free successors, below the OS-assigned (ephemeral) range: a configured port taken from that range has its
// successors handed out to whatever else asks for a port meanwhile, such as a second copy of this suite.
async function quietPort() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 20000), held = []
    for (let i = 0; i <= 9; i++) { try { held.push(await listenOn(base + i)) } catch { break } }
    for (const b of held) await b.close()
    if (held.length === 10) return base
  }
  throw Error('no free block of ten loopback ports')
}

// sb.stop() talks to the configured port; a fallback daemon is stopped through discovery like any client.
async function stopVia(sb, d) {
  try { await call(sb.paths, 'shutdown', {}, {token: sb.owner}) } catch {}
  await Promise.race([d.exited, bound(60000)])
}

// A second `daemon run` against the same sandbox; resolves with its exit code.
function secondDaemon(sb) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'daemon', 'run'], {env: sb.env, cwd: sb.root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
  let out = ''
  child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d)
  const done = new Promise(r => child.once('exit', code => r(code)))
  return {child, out: () => out, done: Promise.race([done, bound(120000).then(() => { child.kill(); return 'timeout' })])}
}

test('fallbackPorts: configured, +1..+9, then OS-assigned; loopback only; can be disabled', () => {
  assert.deepEqual(fallbackPorts({port: 48740}), [48740, 48741, 48742, 48743, 48744, 48745, 48746, 48747, 48748, 48749, 0])
  assert.deepEqual(fallbackPorts({port: 65534}), [65534, 65535, 0])
  assert.deepEqual(fallbackPorts({port: 48740, port_fallback: false}), [48740])
})

test('blocked configured port: daemon falls back, publishes the live port, clients and verify follow it', async () => {
  const sb = await sandbox({tag: 'mr-pf-', port: await quietPort()})
  const blocker = await listenOn(sb.port)   // a non-MrManager program owns the configured port
  try {
    // Diagnostics for an intermittent worker-only failure (docs/KNOWN-ISSUES.md): confirm the blocker really holds the port first.
    assert.equal(blocker.s.listening, true, 'blocker must be listening before the daemon starts')
    assert.equal(blocker.port, sb.port)
    const d = await sb.startDaemon()
    // The notice follows the ready line; allow the pipe to deliver it (seen on the worker: checked between chunks).
    for (let i = 0; i < 30 && !/fallback port:/.test(d.out()); i++) await sleep(100)
    assert.match(d.out(), /fallback port: configured port \d+ could not be bound/,
      `configured=${sb.port} blocker=${blocker.port} blocker_listening=${blocker.s.listening} daemon_json=${(() => { try { return readFileSync(sb.paths.daemonFile, 'utf8') } catch { return 'missing' } })()} out=${d.out()} err=${d.err?.() ?? ''}`)
    const disc = readJson(sb.paths.discovery), dj = readJson(sb.paths.daemonFile)
    assert.equal(disc.daemon.running, true)
    assert.notEqual(dj.port, sb.port)
    assert.ok(dj.port > sb.port && dj.port <= sb.port + 9, 'first free alternate: ' + dj.port)
    assert.equal(dj.configured_port, sb.port)
    assert.equal(disc.api.endpoint, `http://127.0.0.1:${dj.port}/v1`)
    assert.equal(disc.daemon.port, dj.port)
    assert.equal(disc.daemon.fallback, true)
    assert.equal(disc.daemon.configured_port, sb.port)
    assert.equal(discoveryPort(sb.paths), dj.port)
    // Clients (CLI/MCP/keepers all go through call/ping/discovery) connect although config still says the blocked port.
    assert.equal(readJson(join(sb.root, 'config', 'config.json')).port, sb.port)
    const v = await ping(sb.paths, 60000)
    assert.equal(v?.protocol, '1')
    assert.equal((await call(sb.paths, 'version', {})).version, v.version)
    // The daemon reports the real port (and the Host check accepts it).
    const st = await call(sb.paths, 'status', {}, {token: sb.owner})
    assert.equal(st.daemon.port, dj.port, JSON.stringify(st.daemon))
    assert.equal(st.daemon.fallback_port, true)
    assert.equal(st.daemon.configured_port, sb.port)
    // verify reports the fallback.
    const vr = await verify(sb.paths)
    const chk = vr.checks.find(c => c.check === 'daemon port')
    assert.ok(chk?.ok && /FALLBACK port/.test(chk.detail), JSON.stringify(vr.checks))
    assert.ok(vr.notes?.[0]?.includes('fallback'))
    // Only loopback.
    assert.ok(!/0\.0\.0\.0|::/.test(disc.api.endpoint))

    // A second daemon must refuse (the configured port is still blocked, so only the single-instance check stops it).
    const second = secondDaemon(sb)
    assert.equal(await second.done, 3, second.out())
    assert.match(second.out(), /single instance/)
    assert.equal(readJson(sb.paths.daemonFile).pid, d.child.pid, 'daemon.json untouched by the refused daemon')
    assert.equal(readJson(sb.paths.daemonFile).port, dj.port)

    // Graceful stop restores discovery to not-running and removes daemon.json.
    await stopVia(sb, d)
    assert.equal(readJson(sb.paths.discovery).daemon.running, false)
  } finally { await blocker.close(); await sb.cleanup() }
})

test('configured port held by a live MrManager daemon: a second daemon refuses and does not fall back', async () => {
  const sb = await sandbox({tag: 'mr-pf2-'})
  try {
    const d = await sb.startDaemon()
    const second = secondDaemon(sb)
    assert.equal(await second.done, 3, second.out())
    assert.match(second.out(), /single instance/)
    assert.equal(readJson(sb.paths.daemonFile).port, sb.port)
    assert.equal(discoveryPort(sb.paths), sb.port)
    assert.ok((await ping(sb.paths, 60000)))
    await stopVia(sb, d)
  } finally { await sb.cleanup() }
})

test('every alternate blocked: falls through to an OS-assigned port', async () => {
  // The sandbox port is ephemeral, so +1..+9 can be held only briefly by another process's connection. A port we could not
  // bind ourselves may come free again before the daemon starts (seen on the worker: the daemon got one of them).
  // So this test must hold ALL ten itself; if any is taken, retry with a fresh sandbox port.
  let sb, blockers = [], held = false
  for (let attempt = 0; attempt < 8 && !held; attempt++) {
    sb = await sandbox({tag: 'mr-pf3-'})
    blockers = []
    for (let i = 0; i <= 9; i++) { try { blockers.push(await listenOn(sb.port + i)) } catch { break } }
    held = blockers.length === 10
    if (!held) { for (const b of blockers) await b.close(); await sb.cleanup() }
  }
  assert.ok(held, 'could not hold ten consecutive loopback ports in 8 attempts')
  try {
    const d = await sb.startDaemon()
    const dj = readJson(sb.paths.daemonFile)
    assert.ok(dj.port < sb.port || dj.port > sb.port + 9, 'OS-assigned port expected, got ' + dj.port)
    assert.equal(readJson(sb.paths.discovery).api.endpoint, `http://127.0.0.1:${dj.port}/v1`)
    assert.ok(await ping(sb.paths, 60000))
    await stopVia(sb, d)
  } finally { for (const b of blockers) await b.close(); await sb.cleanup() }
})

test('fallback disabled: unbindable port is a hard failure', async () => {
  const sb = await sandbox({tag: 'mr-pf4-'})
  const blocker = await listenOn(sb.port)
  try {
    const cfgFile = join(sb.root, 'config', 'config.json')
    writeFileSync(cfgFile, JSON.stringify({...readJson(cfgFile), port_fallback: false}))
    const second = secondDaemon(sb)
    assert.notEqual(await second.done, 0, second.out())
    assert.ok(!(await ping(sb.paths, 1000)))
  } finally { await blocker.close(); await sb.cleanup() }
})

// Real EACCES, when this machine has a TCP excluded port range (Windows Hyper-V/WinNAT). Skipped elsewhere.
test('real OS-excluded port range (EACCES): daemon falls back', {skip: process.platform !== 'win32' && 'Windows only'}, async t => {
  let ranges = []
  try {
    const out = execFileSync('netsh', ['interface', 'ipv4', 'show', 'excludedportrange', 'protocol=tcp'], {encoding: 'utf8', timeout: 10000})
    ranges = [...out.matchAll(/^\s*(\d+)\s+(\d+)\s*\*?\s*$/gm)].map(m => [Number(m[1]), Number(m[2])]).filter(([a, b]) => a > 1024 && b < 65500)
  } catch { /* netsh unavailable */ }
  if (!ranges.length) return t.skip('no excluded port range on this machine')
  const [lo] = ranges[0]
  const sb = await sandbox({tag: 'mr-pf5-'})
  try {
    const cfgFile = join(sb.root, 'config', 'config.json')
    writeFileSync(cfgFile, JSON.stringify({...readJson(cfgFile), port: lo}))
    const probe = await listenOn(lo).then(b => { b.close(); return false }, e => e.code === 'EACCES')
    if (!probe) return t.skip('excluded range port is bindable here')
    const d = await sb.startDaemon()
    const dj = readJson(sb.paths.daemonFile)
    assert.notEqual(dj.port, lo)
    assert.equal(dj.configured_port, lo)
    assert.ok(await ping(sb.paths, 60000))
    await stopVia(sb, d)
  } finally { await sb.cleanup() }
})

test('single-instance probe: a daemon of another install on a neighbouring port is not a second instance', async () => {
  const {createServer: httpServer} = await import('node:http')
  const {anotherDaemonAnswers, instanceOf} = await import('../lib/daemon.mjs')
  const paths = {state: join(REPO, 'nonexistent-state-a'), discovery: join(REPO, 'nonexistent-a.json'), daemonFile: join(REPO, 'nonexistent-b.json')}
  const fake = instance => new Promise(ok => {
    const s = httpServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ok: true, protocol: '1', data: {version: '0.0.0', ...(instance === undefined ? {} : {instance})}})) })
    s.listen(0, '127.0.0.1', () => ok({port: s.address().port, close: () => new Promise(c => s.close(c))}))
  })
  assert.match(instanceOf(paths), /^[0-9a-f]{12}$/)
  assert.notEqual(instanceOf(paths), instanceOf({state: join(REPO, 'nonexistent-state-b')}))
  for (const [instance, expected] of [[instanceOf({state: join(REPO, 'nonexistent-state-b')}), false], [instanceOf(paths), true], [undefined, true]]) {
    const f = await fake(instance)
    try { assert.equal(await anotherDaemonAnswers(paths, [f.port]), expected, `instance=${instance}`) } finally { await f.close() }
  }
})
