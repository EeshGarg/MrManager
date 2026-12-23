// Regression: a daemon that cannot bind its port (owned by another program, or an OS-excluded range) must be
// reported promptly with its reason, not after a silent 10 s wait. See docs/KNOWN-ISSUES.md.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:net'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

test('daemon start (fallback disabled) reports an unbindable port immediately with the reason', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-ds-'))
  const sockets = new Set()
  const blocker = createServer(s => sockets.add(s))
  await new Promise((res, rej) => blocker.listen(0, '127.0.0.1', res).on('error', rej))
  const port = blocker.address().port
  try {
    mkdirSync(join(root, 'config'), {recursive: true})
    writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({port, port_fallback: false}))
    const t0 = Date.now()
    const out = await new Promise((res, rej) => {
      import('node:child_process').then(({execFile}) => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'mr.mjs'), 'daemon', 'start'],
        {env: {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}, encoding: 'utf8', timeout: 60000}, (e, stdout) => e && !stdout ? rej(e) : res(stdout)))
    })
    const r = JSON.parse(out)
    assert.equal(r.running, false)
    assert.equal(r.started, false)
    assert.ok(r.exit_code > 0, JSON.stringify(r))
    assert.match(r.note, /daemon exited with code/)
    assert.ok(Date.now() - t0 < 9000, 'must not wait out the 10 s window: ' + (Date.now() - t0) + ' ms')
  } finally {
    for (const s of sockets) s.destroy()   // the daemon's pings connect and wait; close() would otherwise never finish
    await new Promise(r => blocker.close(r))
    rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 200})
  }
})
