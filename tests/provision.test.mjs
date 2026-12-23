// Provisioning executor: pinned step lists, confirm token, dry-run purity, SHA-256 gate, zip safety, owner-only ops. No real network.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {deflateRawSync, crc32} from 'node:zlib'
import {sandbox} from './helpers/sandbox.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import {INSTALLERS_SCHEMA, validateInstallers} from '../lib/testdeps.mjs'
import {buildStepList, executeSteps, confirmToken, unzip} from '../lib/provision.mjs'

const sha = b => createHash('sha256').update(b).digest('hex')
// Tiny zip writer (deflate or stored) for fixtures.
function makeZip(files, {deflate = true, mode = null} = {}) {
  const locals = [], cds = []
  let off = 0
  for (const [name, content, ext] of files) {
    const data = Buffer.from(content), c = deflate ? deflateRawSync(data) : data, n = Buffer.from(name)
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8); lh.writeUInt32LE(crc32(data), 14)
    lh.writeUInt32LE(c.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26)
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(deflate ? 8 : 0, 10); cd.writeUInt32LE(crc32(data), 16)
    cd.writeUInt32LE(c.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE(ext ?? 0, 38); cd.writeUInt32LE(off, 42)
    locals.push(lh, n, c); cds.push(cd, n); off += 30 + n.length + c.length
  }
  const cdBuf = Buffer.concat(cds), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16)
  return Buffer.concat([...locals, cdBuf, end])
}
const ZIP = makeZip([['bin/', ''], ['bin/tool.cmd', 'echo tool 1.2.3'], ['README.txt', 'hello']])
const URL_OK = 'https://downloads.example.invalid/tool-1.2.3.zip'
const entry = (over = {}) => ({name: 'tool', version: '1.2.3', os: 'windows', arch: 'x64', method: 'zip', url: URL_OK, sha256: sha(ZIP), argv: [],
  approved_at: '2026-12-01T00:00:00Z', verify: {exe: 'bin/tool.cmd', args: ['--version']}, ...over})
const mkEnv = () => { const d = mkdtempSync(join(tmpdir(), 'mr-prov-')); return {dir: d, env: {LOCALAPPDATA: d, SystemRoot: 'C:/x', TEMP: d, TMP: d}} }
const build = (e, env, planStep) => buildStepList(e, {env, platform: 'win32', planStep: planStep === undefined ? {...e, verify: undefined} : planStep})
const resp = (buf, status = 200) => new Response(buf, {status, headers: {'content-length': String(buf.length)}})
const trap = name => new Proxy({}, {get: (_, k) => { throw new Error(`${name}.${String(k)} must not be touched`) }})

test('buildStepList rejects anything not fully pinned', () => {
  const {env, dir} = mkEnv()
  try {
    const ok = build(entry(), env)
    assert.equal(ok.ok, true, ok.errors.join())
    assert.deepEqual(ok.list.steps.map(s => s.op), ['download', 'verify_sha256', 'extract_zip', 'verify_version', 'remove_staging'])
    assert.ok(ok.list.target.startsWith(join(dir, 'Programs')), 'per-user target under Programs')
    const {sha256, ...noSha} = entry()
    for (const [label, e] of [['missing sha', noSha], ['short sha', entry({sha256: 'abc'})], ['upper sha', entry({sha256: sha(ZIP).toUpperCase()})],
      ['http url', entry({url: 'http://downloads.example.invalid/tool.zip'})], ['url with port', entry({url: 'https://downloads.example.invalid:8443/tool.zip'})],
      ['url credentials', entry({url: 'https://u:p@downloads.example.invalid/tool.zip'})], ['no verify', entry({verify: undefined})],
      ['verify escape', entry({verify: {exe: '../evil.exe'}})], ['free-form zip argv', entry({argv: ['--evil']})],
      ['msi', entry({method: 'msi', argv: []})], ['exe free-form argv', entry({method: 'exe', argv: ['/S', '/D=C:\\Windows']})],
      ['exe shell argv', entry({method: 'exe', argv: ['inno;calc']})], ['non-windows', entry({os: 'linux'})], ['range version', entry({version: '^1.2'})]]) {
      assert.equal(build(e, env, null).ok, false, label)
    }
    assert.equal(buildStepList(entry(), {env, platform: 'linux', planStep: null}).ok, false, 'local windows only')
    assert.equal(buildStepList(entry(), {env: {}, platform: 'win32', planStep: null}).ok, false, 'needs LOCALAPPDATA')
    // validateInstallers still accepts older entries without verify, and rejects a malformed verify.
    assert.equal(validateInstallers({schema: INSTALLERS_SCHEMA, installers: [entry({verify: undefined})]}).ok, true)
    assert.equal(validateInstallers({schema: INSTALLERS_SCHEMA, installers: [entry({verify: {exe: '/abs'}})]}).ok, false)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('host mismatch between plan step and allowlist entry is rejected', () => {
  const {env, dir} = mkEnv()
  try {
    const e = entry()
    assert.equal(build(e, env, {...e, url: 'https://evil.example.invalid/tool-1.2.3.zip'}).ok, false)
    assert.equal(build(e, env, {...e, url: 'http://downloads.example.invalid/tool-1.2.3.zip'}).ok, false)
    assert.equal(build(e, env, {...e, sha256: '0'.repeat(64)}).ok, false)
    assert.match(build(e, env, {...e, url: 'https://evil.example.invalid/x.zip'}).errors[0], /host/)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('known installer types get a fixed per-user argv; the entry never supplies flags', () => {
  const {env, dir} = mkEnv()
  try {
    for (const kind of ['inno', 'nsis']) {
      const b = build(entry({method: 'exe', argv: [kind], url: 'https://downloads.example.invalid/tool.exe'}), env)
      assert.equal(b.ok, true, b.errors.join())
      const s = b.list.steps.find(x => x.op === 'run_installer')
      assert.equal(s.elevated, false)
      assert.ok(s.argv.some(a => a.includes(b.list.target)), 'directory is pinned to the per-user target')
      if (kind === 'inno') assert.ok(s.argv.includes('/CURRENTUSER'))
    }
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('wrong, missing or malformed confirm token is refused before any I/O', async () => {
  const {env, dir} = mkEnv()
  try {
    const {list, confirm} = build(entry(), env)
    for (const bad of [null, undefined, '', 'x', '0'.repeat(64), confirm.toUpperCase(), confirmToken({...list, target: list.target + 'x'})]) {
      await assert.rejects(executeSteps(list, {confirm: bad, dryRun: false, fetch: trap('fetch'), fs: trap('fs'), spawn: trap('spawn'), env}), e => e.code === 'E_FORBIDDEN')
    }
    // Changing one step changes the token: the owner approved exactly this list.
    const tampered = {...list, steps: list.steps.map(s => s.op === 'download' ? {...s, url: 'https://evil.example.invalid/x.zip'} : s)}
    await assert.rejects(executeSteps(tampered, {confirm, dryRun: false, fetch: trap('fetch'), fs: trap('fs'), spawn: trap('spawn'), env}), e => e.code === 'E_FORBIDDEN')
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('dry run (the default) never touches network, filesystem or processes', async () => {
  const {env, dir} = mkEnv()
  try {
    const {list, confirm} = build(entry(), env)
    const audits = []
    const r = await executeSteps(list, {fetch: trap('fetch'), fs: trap('fs'), spawn: trap('spawn'), audit: (op, d) => audits.push(op), env})
    assert.equal(r.dry_run, true); assert.equal(r.executed, false); assert.equal(r.confirm, confirm); assert.deepEqual(r.results, [])
    // A confirm token does not turn a dry run into a real one; only dryRun:false does.
    const r2 = await executeSteps(list, {confirm, dryRun: true, fetch: trap('fetch'), fs: trap('fs'), spawn: trap('spawn'), env})
    assert.equal(r2.executed, false)
    assert.deepEqual(audits, ['provision.dry_run'])
    assert.deepEqual(readdirSync(dir), [], 'nothing created')
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('sha256 mismatch aborts before extract or run, and removes the download', async () => {
  const {env, dir} = mkEnv()
  try {
    const {list, confirm} = build(entry(), env)
    const evil = makeZip([['bin/tool.cmd', 'evil']])
    let spawned = 0
    const audits = []
    const r = await executeSteps(list, {confirm, dryRun: false, fetch: async () => resp(evil), spawn: () => { spawned++; return {status: 0, stdout: ''} }, audit: (op, d) => audits.push([op, d.op, d.status]), env})
    assert.equal(r.ok, false); assert.match(r.error.message, /sha256 mismatch/)
    assert.equal(spawned, 0)
    assert.equal(existsSync(list.target), false); assert.equal(existsSync(list.target + '.partial'), false)
    assert.equal(existsSync(list.steps[0].dest), false, 'bad download deleted')
    assert.ok(!audits.some(a => a[1] === 'extract_zip'), 'extract never attempted')
    assert.ok(audits.some(a => a[1] === 'verify_sha256' && a[2] === 'failed'))
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('redirects, HTTP errors and oversized downloads are refused', async () => {
  const {env, dir} = mkEnv()
  try {
    const {list, confirm} = build(entry(), env)
    for (const f of [async () => new Response('', {status: 302, headers: {location: 'https://evil.example.invalid/'}}), async () => new Response('no', {status: 404}),
      async () => new Response(Buffer.alloc(8), {status: 200, headers: {'content-length': String(1e12)}})]) {
      const r = await executeSteps(list, {confirm, dryRun: false, fetch: f, spawn: trap('spawn'), env})
      assert.equal(r.ok, false)
      assert.equal(existsSync(list.target), false)
    }
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('successful path: fake fetch serves a zip, hash verified, extracted per-user, version checked, every step audited', async () => {
  const {env, dir} = mkEnv()
  try {
    const {list, confirm} = build(entry(), env)
    const seen = []
    const audits = []
    const r = await executeSteps(list, {confirm, dryRun: false, env,
      fetch: async (url, init) => { seen.push([url, init.redirect]); return resp(ZIP) },
      spawn: (cmd, args) => { seen.push([cmd, args]); return {status: 0, stdout: 'tool version 1.2.3'} },
      audit: (op, d) => audits.push([op, d.op, d.status])})
    assert.equal(r.ok, true, JSON.stringify(r.error))
    assert.equal(seen[0][0], URL_OK); assert.equal(seen[0][1], 'manual')
    assert.equal(readFileSync(join(list.target, 'bin', 'tool.cmd'), 'utf8'), 'echo tool 1.2.3')
    assert.equal(readFileSync(join(list.target, 'README.txt'), 'utf8'), 'hello')
    assert.equal(existsSync(list.steps[0].dest), false, 'staging file removed')
    assert.equal(existsSync(list.target + '.partial'), false)
    assert.deepEqual(seen[1], [join(list.target, 'bin/tool.cmd'), ['--version']], 'only the pinned version-check argv is run')
    assert.deepEqual(audits.filter(a => a[0] === 'provision.step' && a[2] === 'ok').map(a => a[1]), ['download', 'verify_sha256', 'extract_zip', 'verify_version', 'remove_staging'])
    assert.equal(audits[0][0], 'provision.start'); assert.equal(audits.at(-1)[0], 'provision.done')
    // Re-running refuses to overwrite.
    await assert.rejects(executeSteps(list, {confirm, dryRun: false, fetch: trap('fetch'), spawn: trap('spawn'), env}), e => e.code === 'E_CONFLICT')
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('failed version check is reported and the installed tree is left for the owner to inspect', async () => {
  const {env, dir} = mkEnv()
  try {
    const {list, confirm} = build(entry(), env)
    const r = await executeSteps(list, {confirm, dryRun: false, env, fetch: async () => resp(ZIP), spawn: () => ({status: 0, stdout: 'tool version 9.9.9'})})
    assert.equal(r.ok, false); assert.match(r.error.message, /version check/)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('installer kind runs only the fixed argv on the verified download', async () => {
  const {env, dir} = mkEnv()
  try {
    const blob = Buffer.from('MZ-fake-installer')
    const e = entry({method: 'exe', argv: ['inno'], url: 'https://downloads.example.invalid/tool.exe', sha256: sha(blob)})
    const {list, confirm} = build(e, env)
    const calls = []
    const r = await executeSteps(list, {confirm, dryRun: false, env, fetch: async () => resp(blob), spawn: (cmd, args, o) => { calls.push([cmd, args, o.env]); return {status: 0, stdout: '1.2.3'} }})
    assert.equal(r.ok, true, JSON.stringify(r.error))
    assert.equal(calls[0][0], list.steps[0].dest); assert.deepEqual(calls[0][1], list.steps.find(s => s.op === 'run_installer').argv)
    assert.deepEqual(Object.keys(calls[0][2]).sort(), ['LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP'], 'minimal environment')
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('unzip refuses traversal, absolute and ADS names, symlinks, bad CRC, duplicates and oversize; writes nothing on failure', () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-zip-'))
  try {
    const fs = {mkdirSync, writeFileSync}
    for (const [label, z] of [['traversal', makeZip([['../x.txt', 'x']])], ['nested traversal', makeZip([['a/../../x.txt', 'x']])], ['absolute', makeZip([['/x.txt', 'x']])],
      ['drive', makeZip([['C:x.txt', 'x']])], ['backslash', makeZip([['a\\b.txt', 'x']])], ['ads', makeZip([['a.txt:evil', 'x']])],
      ['symlink', makeZip([['link', 'target', 0xA1FF0000]])], ['duplicate', makeZip([['A.txt', '1'], ['a.TXT', '2']])]]) {
      const out = join(d, label.replace(/\W/g, '_'))
      assert.throws(() => unzip(z, out, fs), e => e.code === 'E_INVALID', label)
      assert.equal(existsSync(out), false, label + ': nothing written')
    }
    const corrupt = Buffer.from(makeZip([['a.txt', 'hello world']], {deflate: false})); corrupt[corrupt.indexOf('hello')] ^= 1
    assert.throws(() => unzip(corrupt, join(d, 'c'), fs), /CRC/)
    assert.throws(() => unzip(makeZip([['a.txt', 'x'.repeat(100)]]), join(d, 'big'), fs, {maxBytes: 10}), /size limit/)
    assert.throws(() => unzip(Buffer.from('not a zip'), join(d, 'n'), fs), /central directory/)
    assert.equal(unzip(ZIP, join(d, 'good'), fs), 2)
  } finally { rmSync(d, {recursive: true, force: true}) }
})

test('ops: owner-only, never on MCP; dry run by default; real run needs the exact confirm token; audited', async () => {
  assert.equal(OPS.provision_plan_steps.auth, 'owner'); assert.equal(OPS.provision_execute.auth, 'owner')
  const names = mcpTools().map(t => t.name)
  assert.ok(!names.includes('provision_plan_steps') && !names.includes('provision_execute'))
  const sb = await sandbox({tag: 'mr-prov-'})
  try {
    const fetched = []
    const core = sb.core({provision: {env: sb.env, platform: 'win32', arch: 'x64', fetch: async u => { fetched.push(u); return resp(ZIP) }, spawn: () => ({status: 0, stdout: 'v1.2.3'})}})
    const a = sb.project(core, 'provapp')
    // No allowlist yet.
    assert.throws(() => sb.ownerCall(core, 'provision_plan_steps', {name: 'tool'}), e => e.code === 'E_NOT_FOUND')
    writeFileSync(join(sb.paths.config, 'installers.json'), JSON.stringify({schema: INSTALLERS_SCHEMA, installers: [entry()]}))
    const plan = sb.ownerCall(core, 'provision_plan_steps', {name: 'tool', need: '^1.0'})
    assert.equal(plan.executes, false); assert.equal(plan.steps.length, 5); assert.match(plan.confirm, /^[a-f0-9]{64}$/)
    assert.throws(() => sb.ownerCall(core, 'provision_plan_steps', {name: 'unlisted'}), e => e.code === 'E_NOT_FOUND')
    // Non-owner callers are refused.
    assert.equal(a.code('provision_plan_steps', {name: 'tool'}), 'E_FORBIDDEN'); assert.equal(a.code('provision_execute', {name: 'tool'}), 'E_FORBIDDEN')
    // Dry run by default.
    const dry = await sb.ownerCall(core, 'provision_execute', {name: 'tool', need: '^1.0'})
    assert.equal(dry.dry_run, true); assert.equal(dry.confirm, plan.confirm); assert.deepEqual(fetched, [])
    assert.equal(existsSync(plan.target), false)
    // Wrong token refused; right token runs.
    await assert.rejects(Promise.resolve().then(() => sb.ownerCall(core, 'provision_execute', {name: 'tool', need: '^1.0', dryRun: false, confirm: '0'.repeat(64)})), e => e.code === 'E_FORBIDDEN')
    await assert.rejects(Promise.resolve().then(() => sb.ownerCall(core, 'provision_execute', {name: 'tool', need: '^1.0', dryRun: false})), e => e.code === 'E_FORBIDDEN')
    assert.deepEqual(fetched, [])
    const run = await sb.ownerCall(core, 'provision_execute', {name: 'tool', need: '^1.0', dryRun: false, confirm: plan.confirm})
    assert.equal(run.ok, true); assert.deepEqual(fetched, [URL_OK])
    assert.equal(readFileSync(join(plan.target, 'README.txt'), 'utf8'), 'hello')
    const ops = core.db.prepare("SELECT op FROM audit WHERE op LIKE 'provision.%' ORDER BY rowid").all().map(r => r.op)
    assert.ok(ops.includes('provision.dry_run') && ops.includes('provision.refused') && ops.includes('provision.start') && ops.includes('provision.done'))
    assert.equal(ops.filter(o => o === 'provision.step').length, 10, 'start+ok for each of five steps')
  } finally { await sb.cleanup?.() }
})
