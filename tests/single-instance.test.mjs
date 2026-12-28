import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:net'
import {spawn} from 'node:child_process'
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {anotherDaemonAnswers} from '../lib/daemon.mjs'

// A live daemon under heavy load accepts the TCP connection but answers slowly. The single-instance check must not
// mistake it for "no daemon" and let a second daemon start on a fallback port.
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)))

test('slow responder + live recorded daemon PID counts as a running daemon (fail closed)', {timeout: 600000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-single-'))
  const socks = new Set()
  const silent = createServer(s => { socks.add(s); s.on('error', () => {}) })   // accepts, never answers
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], {stdio: 'ignore'})
  try {
    const port = await listen(silent)
    const paths = {discovery: join(dir, 'discovery.json'), daemonFile: join(dir, 'daemon.json')}
    writeFileSync(paths.daemonFile, JSON.stringify({pid: child.pid, port}))
    assert.equal(await anotherDaemonAnswers(paths, [port]), true)
    // Same slow port but the recorded PID is dead: not a daemon (a crashed daemon must not block restart forever).
    child.kill(); await new Promise(r => child.once('exit', r))
    assert.equal(await anotherDaemonAnswers(paths, [port]), false)
  } finally {
    child.kill(); for (const s of socks) s.destroy(); silent.close(); rmSync(dir, {recursive: true, force: true})
  }
})

test('nothing listening is not a daemon', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-single-'))
  try {
    const srv = createServer(); const port = await listen(srv); await new Promise(r => srv.close(r))
    const paths = {discovery: join(dir, 'discovery.json'), daemonFile: join(dir, 'daemon.json')}
    writeFileSync(paths.daemonFile, JSON.stringify({pid: process.pid + 1e6, port}))
    assert.equal(await anotherDaemonAnswers(paths, [port]), false)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})
