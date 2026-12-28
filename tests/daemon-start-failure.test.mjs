// Regression: a daemon that cannot bind its port (owned by another program, or an OS-excluded range) must be
// reported promptly with its reason, not after a silent 10 s wait. See docs/KNOWN-ISSUES.md.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:net'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hashToken, newToken} from '../lib/secrets.mjs'

test('daemon start (fallback disabled) reports an unbindable port immediately with the reason', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-ds-'))
  const sockets = new Set()
  const blocker = createServer(s => sockets.add(s))
  await new Promise((res, rej) => blocker.listen(0, '127.0.0.1', res).on('error', rej))
  const port = blocker.address().port
  try {
    mkdirSync(join(root, 'config'), {recursive: true})
    writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({port, port_fallback: false}))
    // The daemon needs credential hashes to get as far as binding; without them it exits first and the port is never tried.
    writeFileSync(join(root, 'config', 'auth.json'), JSON.stringify({owner: hashToken(newToken()), enroll: hashToken(newToken())}))
    const out = await new Promise((res, rej) => {
      import('node:child_process').then(({execFile}) => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'mr.mjs'), 'daemon', 'start'],
        {env: {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}, encoding: 'utf8', timeout: 300000}, (e, stdout) => e && !stdout ? rej(e) : res(stdout)))
    })
    const r = JSON.parse(out)
    assert.equal(r.running, false)
    assert.equal(r.started, false)
    assert.ok(r.exit_code > 0, JSON.stringify(r))
    assert.match(r.note, /daemon exited with code/)
    // "Immediately" is counted from the daemon's failure (its last log line, written as it exits), not from when this test started
    // two Node processes: process startup on a loaded host is not the start window being tested.
    const late = Date.now() - statSync(join(root, 'state', 'logs', 'daemon.log')).mtimeMs
    assert.ok(late < 9000, 'must not wait out the start window: reported ' + late + ' ms after the daemon failed')
    assert.ok(r.note.includes('127.0.0.1:' + port), 'the reason names the port this test holds: ' + r.note)
  } finally {
    for (const s of sockets) s.destroy()   // the daemon's pings connect and wait; close() would otherwise never finish
    await new Promise(r => blocker.close(r))
    rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 200})
  }
})
