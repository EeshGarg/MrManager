// Regressions from live Rapid Fire use (0.9.1):
// 1. Invoking the CLI from Git Bash by its full path under a profile with a space broke quoted arguments.
// 2. report/error rejected '<role>.<model>.' event ids, so productivity attribution never worked (5 x E_INVALID).
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {validate} from '../lib/schema.mjs'
import {OPS} from '../lib/ops.mjs'
import {parseConfig} from '../lib/productivity.mjs'

test('event ids with role.model attribution are valid for report and error', () => {
  for (const id of ['development.opus.rel-070', 'testing.haiku.batch_3', 'plain-id', 'a.b']) {
    validate(OPS.report.input, {event: id, tasks: 1, kind: 'verified'})
    validate(OPS.error.input, {event: id, code: 'E1'})
  }
  for (const bad of ['has space', 'semi;colon', 'x'.repeat(65), 'slash/x']) assert.throws(() => validate(OPS.report.input, {event: bad}))
  assert.equal(parseConfig('testing.haiku.batch_3').role, 'testing')
})

// OS-assigned and then released: nothing listens, and no other suite picks the same number.
const freePort = () => new Promise((ok, fail) => { const s = createServer(); s.on('error', fail); s.listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => ok(port)) }) })

const bash = process.platform === 'win32' ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find(existsSync) : '/bin/bash'
test('CLI works from a path containing spaces with quoted multi-word arguments', {skip: !bash && 'bash not found', timeout: 600000}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr space test '))   // deliberate spaces, like "C:\Users\First Last"
  try {
    const env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}
    mkdirSync(join(root, 'config'), {recursive: true})
    writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({port: await freePort(), telemetry: {claude: {reader: null}, codex: {}}}))
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'mr.mjs'), 'install', '--no-start', '--no-autostart'], {env, encoding: 'utf8', timeout: 300000})
    const disc = JSON.parse(readFileSync(join(root, 'state', 'discovery.json'), 'utf8'))
    assert.ok(disc.cli.sh && existsSync(disc.cli.sh), 'discovery publishes the sh shim for bash users')
    // Exactly how an agent in Git Bash calls it: quoted full path + quoted multi-word argument.
    const toPosix = p => process.platform === 'win32' ? p.replace(/\\/g, '/') : p
    const r = spawnSync(bash, ['-c', `"${toPosix(disc.cli.sh)}" propose --shares a=100 --reason "two words (and parens)" --epoch 1`], {env, encoding: 'utf8', timeout: 300000})
    const out = JSON.parse(r.stdout)
        // Any structured CLI error proves argv survived intact (no daemon / not a registered repo here).
    assert.ok(['E_UNAVAILABLE', 'E_NOT_REGISTERED'].includes(out.error.code), r.stdout + r.stderr)
    assert.ok(!/is not recognized/.test(r.stderr), r.stderr)
  } finally { rmSync(root, {recursive: true, force: true, maxRetries: 5}) }
})

test('mr beat / lease-run: the default session id is built without a crash (regression: unquoted cli- prefix)', {timeout: 600000}, () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-beat-'))
  try {
    const env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}
    delete env.MRM_REP_SESSION
    // No program after `--`: the session id is computed first, then the usage error exits 2. Before the fix this was E_INTERNAL "cli is not defined".
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'mr.mjs'), 'lease-run'], {cwd: root, env, encoding: 'utf8', timeout: 300000})
    assert.ok(!/is not defined|E_INTERNAL/.test(r.stdout + r.stderr), r.stdout + r.stderr)
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.match(r.stderr, /usage: mr lease-run/)
  } finally { rmSync(root, {recursive: true, force: true, maxRetries: 5}) }
})
