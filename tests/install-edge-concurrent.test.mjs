// Two `mr upgrade` processes racing on one install: the result must be one coherent, verifiable install (no corruption).
// Sandboxed under a temp MR_ROOT; never touches the live install.
import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {spawn} from 'node:child_process'
import {withEdge, readManifest} from './helpers/install-edge.mjs'
import {verify} from '../lib/installer.mjs'
import {readSecret} from '../lib/secrets.mjs'
import {VERSION} from '../lib/paths.mjs'

const REPO = join(import.meta.dirname, '..')
const run = env => new Promise(ok => {
  const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'upgrade', '--no-start', '--no-autostart'], {env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']})
  let out = '', err = ''
  c.stdout.on('data', d => out += d); c.stderr.on('data', d => err += d)
  c.on('exit', code => ok({code, out, err}))
})

test('two concurrent upgrades leave one coherent install and intact data', {timeout: 120000}, () => withEdge(['race dir'], async e => {
  const p = e.paths
  const seed = await run(e.env)      // establish credentials/config/data so the race only touches the application folder
  assert.equal(seed.code, 0, seed.out + seed.err)
  const secrets = ['owner', 'enroll'].map(n => readSecret(p, n))
  const results = await Promise.all([run(e.env), run(e.env)])
  const wins = results.filter(r => r.code === 0)
  assert.ok(wins.length >= 1, 'at least one upgrade succeeds: ' + results.map(r => r.err.slice(0, 300)).join(' | '))
  // A losing process may report an error, but must not leave a broken install: a final upgrade converges and verifies.
  const fin = await run(e.env)
  assert.equal(fin.code, 0, fin.out + fin.err)
  const m = readManifest(p)
  assert.equal(m.current, VERSION)
  assert.ok(existsSync(join(p.current, 'mr.mjs')) && existsSync(join(p.versions, VERSION, 'mr.mjs')))
  const v = await verify(p)
  const bad = v.checks.filter(c => !c.ok && !/daemon|autostart/.test(c.check))
  assert.deepEqual(bad, [], JSON.stringify(bad))
  assert.deepEqual(['owner', 'enroll'].map(n => readSecret(p, n)), secrets, 'credentials not rewritten')
}))
