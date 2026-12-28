// Testing-dependency manifest: validator, semver ranges, worker capabilities, eligibility, provisioning plan, ops and compliance redaction.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, mkdirSync, writeFileSync, symlinkSync, rmSync, mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sandbox} from './helpers/sandbox.mjs'
import {OPS, mcpTools} from '../lib/ops.mjs'
import {PSEUDO} from '../lib/compartments.mjs'
import {satisfies, validRange, parseVersion, validateManifest, loadManifest, parseCapabilities, eligibility, provisioning_plan, validateInstallers,
  SCHEMA, CAPS_SCHEMA, INSTALLERS_SCHEMA, resolveSource} from '../lib/testdeps.mjs'

const REPO = join(import.meta.dirname, '..')
const base = (over = {}) => ({
  schema: SCHEMA, platforms: {os: ['windows', 'linux'], arch: ['x64']},
  toolchain: [{name: 'node', kind: 'runtime', version: '>=24', mandatory: true}, {name: 'cmake', kind: 'build_tool', version: '^3.20', mandatory: false}],
  env: ['CI'], commands: {test: [{id: 'unit', argv: ['npm', 'test'], cwd: '.', timeout_s: 600}]},
  resources: {peak_memory_mb: 1024, cpus: 2, disk_mb: 100, duration_s: 60}, network: 'none',
  remote_execution: {supported: true, classes: ['portable']}, ...over})
const errsOf = m => validateManifest(m).errors
const caps = (over = {}) => ({schema: CAPS_SCHEMA, os: 'linux', arch: 'x64', cpus: 8, ram_mb: 16384, disk_free_mb: 50000, gpu: {present: false}, tools: [{name: 'node', version: '24.1.0'}], verified_at: 1000, ...over})
const inv = (over = {}) => parseCapabilities(caps(over), {now: 1100}).inventory
const hasErr = (m, re) => assert.ok(errsOf(m).some(e => re.test(e)), 'expected error ' + re + ' in ' + JSON.stringify(errsOf(m)))

test('validator accepts a good manifest and MrManager\'s own manifest validates', () => {
  assert.deepEqual(errsOf(base()), [])
  const own = loadManifest(REPO)
  assert.deepEqual(own.errors, [])
  assert.equal(own.state, 'valid')
  assert.deepEqual(own.warnings, [], 'declared versions agree with package.json')
  assert.equal(JSON.parse(readFileSync(join(REPO, '.mrm', 'testdeps.json'), 'utf8')).schema, SCHEMA)
})

test('validator rejects unknown fields, bad enums and size abuse', () => {
  hasErr({...base(), extra: 1}, /manifest\.extra is not allowed/)
  hasErr(base({schema: 'mrm-testdeps/2'}), /schema must be/)
  hasErr(base({toolchain: [{name: 'x', kind: 'wizard', version: '1', mandatory: true}]}), /kind must be/)
  hasErr(base({toolchain: [{name: 'x', kind: 'runtime', version: 'banana', mandatory: true}]}), /semver range/)
  hasErr(base({toolchain: [{name: 'x', kind: 'runtime', mandatory: true}]}), /version range or a source/)
  hasErr(base({toolchain: [{name: 'x', kind: 'runtime', version: '1', mandatory: true, bonus: 1}]}), /bonus is not allowed/)
  hasErr(base({toolchain: Array.from({length: 65}, (_, i) => ({name: 't' + i, kind: 'runtime', version: '1', mandatory: true}))}), /up to 64/)
  hasErr(base({network: 'everything'}), /network must be/)
  hasErr(base({remote_execution: {supported: true, classes: ['teleport']}}), /unsupported value/)
  hasErr(base({resources: {peak_memory_mb: 0, cpus: 1, disk_mb: 1, duration_s: 1}}), /peak_memory_mb/)
  hasErr(base({commands: {}}), /at least one command/)
  hasErr(base({commands: {deploy: []}}), /commands\.deploy is not allowed/)
  assert.equal(validateManifest(null).ok, false)
})

test('validator refuses env values, secrets and non-name strings', () => {
  for (const bad of ['TOKEN=abc123', 'lower_case', 'API KEY', 'GHP_0123456789abcdefghijkl', 'AKIA' + 'ABCDEFGHIJKLMNOP', 'A'.repeat(49), '0123456789ABCDEF0123456789ABCDEF'])
    hasErr(base({env: ['CI', bad]}), /env\[1\]/)
  assert.deepEqual(errsOf(base({env: ['CI', 'NODE_OPTIONS', 'MY_SERVICE_API_KEY']})), [], 'names of secret variables are fine; values are not')
})

test('validator refuses shell strings and metacharacters in argv', () => {
  const cmd = argv => base({commands: {test: [{id: 'unit', argv, cwd: '.', timeout_s: 5}]}})
  hasErr(cmd('npm test'), /argv must be a list/)
  for (const bad of [['npm', 'test', '&&', 'rm'], ['npm', 'test;ls'], ['echo', 'a|b'], ['cat', '>out'], ['echo', '$(id)'], ['echo', '`id`'], ['echo', '${HOME}'], ['npm', 'a\nb'], ['npm', '']])
    hasErr(cmd(bad), /argv\[\d+\]/)
  hasErr(cmd(['bash', '-c', 'npm test']), /shell interpreter/)
  hasErr(cmd(['C:\\Windows\\System32\\cmd.exe', '/c', 'dir']), /shell interpreter/)
  hasErr(cmd(['pwsh', 'x.ps1']), /shell interpreter/)
  assert.deepEqual(errsOf(cmd(['node', '--test', 'tests/a.test.mjs'])), [])
  for (const cwd of ['..', '../x', '/etc', 'C:\\x', 'a/../..', '\\\\host\\share']) hasErr(base({commands: {test: [{id: 'unit', argv: ['npm'], cwd, timeout_s: 5}]}}), /cwd/)
  hasErr(base({commands: {test: [{id: 'unit', argv: ['npm'], cwd: '.', timeout_s: 0}]}}), /timeout_s/)
  hasErr(base({commands: {test: [{id: 'a', argv: ['npm'], cwd: '.', timeout_s: 1}, {id: 'a', argv: ['npm'], cwd: '.', timeout_s: 1}]}}), /duplicate/)
})

test('local_only needs a reason; os_specific needs an os list', () => {
  hasErr(base({remote_execution: {supported: false, classes: ['local_only']}}), /local_only_reason is required/)
  assert.deepEqual(errsOf(base({remote_execution: {supported: false, classes: ['local_only']}, local_only_reason: 'needs the owner desktop session'})), [])
  hasErr(base({remote_execution: {supported: true, classes: ['os_specific']}}), /os_specific and must name its os list/)
  hasErr(base({remote_execution: {supported: true, classes: ['portable', 'production_sensitive']}}), /cannot mix portable/)
})

test('semver: versions and ranges', () => {
  const yes = [['1.2.3', '1.2.3'], ['1.2.3', '=1.2.3'], ['24.1.0', '>=24'], ['22.13.0', '>=22.13'], ['1.2.9', '^1.2.3'], ['1.9.0', '^1.2.3'], ['0.2.9', '^0.2.3'], ['0.0.3', '^0.0.3'],
    ['1.2.9', '~1.2.3'], ['1.2.0', '1.2.x'], ['1.9.9', '1.x'], ['5.0.0', '*'], ['5.0.0', ''], ['2.0.0', '>1.9.9'], ['1.5.0', '>=1.0.0 <2.0.0'], ['3.0.0', '<2 || >=3'],
    ['1.5.0', '1.2.3 - 2.3.4'], ['2.3.9', '1.2.3 - 2.3'], ['1.2.3', '>= 1.2.3'], ['20.0.0', '<=20'], ['20.9.9', '<=20'], ['v24.0.0', '>=24'], ['1.2.3-beta.1', '1.2.3']]
  for (const [v, r] of yes) assert.ok(satisfies(v, r), `${v} should satisfy "${r}"`)
  const no = [['1.2.2', '^1.2.3'], ['2.0.0', '^1.2.3'], ['0.3.0', '^0.2.3'], ['0.0.4', '^0.0.3'], ['1.3.0', '~1.2.3'], ['1.3.0', '1.2.x'], ['2.0.0', '1.x'], ['23.9.9', '>=24'],
    ['1.9.9', '>1.9.9'], ['2.0.0', '<2'], ['2.0.0', '<2 || <1'], ['2.4.0', '1.2.3 - 2.3'], ['21.0.0', '<=20'], ['0.9.0', '>=1 <2'], ['x', '*'], ['', '*'], ['1.2.3', '>=banana']]
  for (const [v, r] of no) assert.ok(!satisfies(v, r), `${v} should not satisfy "${r}"`)
  assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3])
  assert.equal(parseVersion('1.x'), null)
  for (const r of ['>=24', '^1.2', '1.2.3 - 2', '*', '<2 || >=3']) assert.ok(validRange(r), r)
  for (const r of ['banana', '>*', '1.2.3.4', 'a'.repeat(200), 5]) assert.ok(!validRange(r), String(r))
})

test('parseCapabilities: shape, normalization and unverified capability', () => {
  const ok = parseCapabilities(JSON.stringify(caps({tools: [{name: 'Node', version: 'v24.1.0'}]})), {now: 1100})
  assert.ok(ok.ok && ok.inventory.verified)
  assert.deepEqual(ok.inventory.tools, {node: '24.1.0'})
  assert.equal(parseCapabilities('{nope', {now: 1}).ok, false)
  assert.equal(parseCapabilities(caps({os: 'beos'}), {now: 1100}).ok, false)
  assert.equal(parseCapabilities(caps({tools: [{name: 'node', version: 'latest'}]}), {now: 1100}).ok, false)
  assert.equal(parseCapabilities({...caps(), surprise: 1}, {now: 1100}).ok, false)
  for (const [over, why] of [[{verified_at: undefined}, /no verified_at/], [{verified_at: 99999}, /future/], [{verified_at: 1000}, /stale/]]) {
    const r = parseCapabilities(caps(over), {now: over.verified_at === 1000 ? 1000 + 8 * 86400 : 1100})
    assert.ok(r.ok && !r.inventory.verified && why.test(r.inventory.unverified_reason), JSON.stringify(over))
  }
  assert.ok(parseCapabilities(caps({verified_at: '1970-01-01T00:16:40Z'}), {now: 1100}).inventory.verified, 'ISO timestamps accepted')
})

test('eligibility: portable on a good worker; missing tools reported with need and have', () => {
  const m = base({toolchain: [{name: 'node', kind: 'runtime', version: '>=24', mandatory: true}, {name: 'cmake', kind: 'build_tool', version: '^3.20', mandatory: true}]})
  const r = eligibility(m, 'unit', inv())
  assert.equal(r.eligible, false)
  assert.deepEqual(r.missing, [{name: 'cmake', need: '^3.20', have: null, kind: 'build_tool'}])
  const old = eligibility(m, 'unit', inv({tools: [{name: 'node', version: '22.1.0'}, {name: 'cmake', version: '3.25.0'}]}))
  assert.deepEqual(old.missing.map(x => [x.name, x.need, x.have]), [['node', '>=24', '22.1.0']])
  const good = eligibility(base(), 'unit', inv())
  assert.equal(good.eligible, true)
  assert.deepEqual(good.missing, [])
  assert.deepEqual(good.evidence_scope, {os: 'linux', arch: 'x64', gpu: false, applies_to_other_platforms: false})
  assert.equal(eligibility(base(), 'nope', inv()).eligible, false)
  assert.equal(eligibility({...base(), extra: 1}, 'unit', inv()).eligible, false, 'an invalid manifest is never eligible')
  const small = eligibility(base(), 'unit', inv({ram_mb: 512, cpus: 1}))
  assert.deepEqual(small.missing.map(x => x.name).sort(), ['cpus', 'ram_mb'])
})

test('eligibility: unverified capability is never treated as available', () => {
  const stale = parseCapabilities(caps(), {now: 1000 + 30 * 86400}).inventory
  const r = eligibility(base(), 'unit', stale)
  assert.equal(r.eligible, false)
  assert.ok(r.reasons.some(x => /unverified/.test(x)))
  assert.ok(r.missing.some(x => x.name === 'node' && x.have === null))
  assert.equal(eligibility(base(), 'unit', null).eligible, false)
})

test('eligibility: os_specific matches only the same OS and a remote pass is not cross-platform evidence', () => {
  const m = base({remote_execution: {supported: true, classes: ['portable', 'os_specific']}, commands: {test: [
    {id: 'unit', argv: ['npm', 'test'], cwd: '.', timeout_s: 9, classes: ['portable']},
    {id: 'win_installer', argv: ['node', '--test', 'tests/i.test.mjs'], cwd: '.', timeout_s: 9, classes: ['os_specific'], os: ['windows']}]}})
  assert.equal(eligibility(m, 'win_installer', inv({os: 'windows'})).eligible, true)
  const lin = eligibility(m, 'win_installer', inv({os: 'linux'}))
  assert.equal(lin.eligible, false)
  assert.ok(lin.reasons.some(x => /not evidence/.test(x)))
  assert.equal(lin.evidence_scope.applies_to_other_platforms, false)
  assert.equal(eligibility(m, 'unit', inv({os: 'linux'})).eligible, true)
  assert.equal(eligibility(m, 'unit', inv({os: 'macos'})).eligible, false, 'macos is not in platforms.os')
  const arch = base({remote_execution: {supported: true, classes: ['arch_specific']}, commands: {build: [{id: 'b', argv: ['make'], cwd: '.', timeout_s: 9, arch: ['arm64']}]}})
  assert.equal(eligibility(arch, 'b', inv({arch: 'x64'})).eligible, false)
})

test('eligibility: local_only, production_sensitive and interactive never go remote; gpu and hardware need matching hardware', () => {
  for (const cls of ['local_only', 'production_sensitive', 'interactive']) {
    const m = base({remote_execution: {supported: true, classes: [cls]}, local_only_reason: 'x'})
    const r = eligibility(m, 'unit', inv())
    assert.equal(r.eligible, false, cls)
    assert.ok(r.reasons.some(x => x.includes(cls)), cls)
  }
  const lo = eligibility(base({remote_execution: {supported: false, classes: ['local_only']}, local_only_reason: 'owner desktop only'}), 'unit', inv())
  assert.equal(lo.eligible, false)
  assert.ok(lo.reasons.some(x => /owner desktop only/.test(x)))
  const gpu = base({hardware: {gpu: true, gpu_vram_mb: 8000}, remote_execution: {supported: true, classes: ['gpu']}})
  assert.equal(eligibility(gpu, 'unit', inv()).eligible, false)
  assert.equal(eligibility(gpu, 'unit', inv({gpu: {present: true, vram_mb: 4000}})).eligible, false)
  assert.equal(eligibility(gpu, 'unit', inv({gpu: {present: true, vram_mb: 12000}})).eligible, true)
  const hw = base({hardware: {devices: ['usb-dongle']}, remote_execution: {supported: true, classes: ['hardware']}})
  assert.equal(eligibility(hw, 'unit', inv()).eligible, false)
  assert.equal(eligibility(hw, 'unit', inv({devices: ['usb-dongle']})).eligible, true)
})

test('eligibility reads authoritative source pointers and requires both declared and source ranges', () => {
  const files = {'package.json': '{"engines":{"node":">=26"}}', '.nvmrc': 'v24.2.0\n', 'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.20)', 'pyproject.toml': '[project]\nrequires-python = ">=3.10"\n'}
  const readText = p => { const k = Object.keys(files).find(f => p.endsWith(f)); if (!k) throw Error('nf'); return files[k] }
  assert.deepEqual(resolveSource('/r', 'package.json#engines.node', readText), {range: '>=26', reason: null})
  assert.equal(resolveSource('/r', '.nvmrc', readText).range, '24.2.0')
  assert.equal(resolveSource('/r', 'CMakeLists.txt', readText).range, '>=3.20')
  assert.equal(resolveSource('/r', 'pyproject.toml', readText).range, '>=3.10')
  assert.equal(resolveSource('/r', 'package.json#nope', readText).range, null)
  assert.equal(resolveSource('/r', '../secret.json#a', readText).range, null)
  const m = base({toolchain: [{name: 'node', kind: 'runtime', version: '>=24', mandatory: true, source: 'package.json#engines.node'}]})
  const r = eligibility(m, 'unit', inv(), {root: '/r', readText})
  assert.deepEqual(r.missing.map(x => [x.name, x.need, x.have]), [['node', '>=24 & >=26', '24.1.0']])
  const w = validateManifest(m, {root: '/r', readText})
  assert.ok(w.ok)
  const pointerOnly = base({toolchain: [{name: 'node', kind: 'runtime', mandatory: true, source: 'package.json#engines.node'}]})
  assert.ok(validateManifest(pointerOnly).ok, 'a pointer alone is enough')
  assert.ok(validateManifest(base({toolchain: [{name: 'node', kind: 'runtime', version: '<2', mandatory: true, source: 'package.json#engines.node'}]}), {root: '/r', readText}).warnings.some(x => /disagrees/.test(x)))
  hasErr(base({toolchain: [{name: 'x', kind: 'runtime', mandatory: true, source: '../etc/passwd'}]}), /source must be a relative/)
})

const SHA = 'a'.repeat(64)
const inst = (over = {}) => ({name: 'cmake', version: '3.25.2', os: 'linux', arch: 'x64', method: 'tar', url: 'https://example.invalid/cmake.tar.gz', sha256: SHA, argv: ['--prefix', 'tools/cmake'], approved_at: '2026-12-01T00:00:00Z', ...over})
test('provisioning_plan: steps only from the owner allowlist; everything else needs owner approval; never executes', () => {
  const missing = [{name: 'cmake', need: '^3.20', have: null, kind: 'build_tool'}, {name: 'ninja', need: '*', have: null, kind: 'build_tool'}, {name: 'node', need: '>=24 & >=22', have: '20.0.0', kind: 'runtime'},
    {name: 'ram_mb', need: '>=4096', have: 1024, kind: 'resource'}, {name: 'gpu', need: 'present', have: null, kind: 'hardware'}]
  const list = {schema: INSTALLERS_SCHEMA, installers: [inst(), inst({version: '3.26.0'}), inst({name: 'node', version: '24.0.0'})]}
  const p = provisioning_plan(missing, list, {os: 'linux', arch: 'x64'})
  assert.equal(p.executes, false)
  assert.deepEqual(p.steps.map(s => [s.name, s.version, s.sha256, s.verify_checksum_before_run]), [['cmake', '3.26.0', SHA, true], ['node', '24.0.0', SHA, true]], 'highest satisfying pinned version')
  assert.deepEqual(p.needs_owner_approval.map(x => x.name), ['ninja'])
  assert.deepEqual(p.cannot_provision.map(x => x.name), ['ram_mb', 'gpu'])
  // wrong OS, unsatisfying pin, bad checksum, non-https, unpinned: all refused
  assert.equal(provisioning_plan(missing.slice(0, 1), list, {os: 'windows', arch: 'x64'}).steps.length, 0)
  assert.equal(provisioning_plan([{name: 'cmake', need: '^4', kind: 'build_tool'}], list, {os: 'linux', arch: 'x64'}).steps.length, 0)
  for (const bad of [inst({sha256: 'abc'}), inst({url: 'http://example.invalid/x'}), inst({version: '^3'}), inst({argv: ['a;b']}), inst({method: 'curl_bash'}), inst({extra: 1})]) {
    assert.equal(validateInstallers({schema: INSTALLERS_SCHEMA, installers: [bad]}).ok, false, JSON.stringify(bad))
    const q = provisioning_plan(missing.slice(0, 1), {schema: INSTALLERS_SCHEMA, installers: [bad]})
    assert.equal(q.steps.length, 0)
    assert.equal(q.needs_owner_approval.length, 1)
  }
  assert.equal(provisioning_plan(missing.slice(0, 1), null).steps.length, 0)
  assert.equal(provisioning_plan(missing.slice(0, 1), [inst()], {os: 'linux', arch: 'x64'}).steps.length, 1, 'bare array accepted')
})

test('ops: registered, project/owner scoped, owner op off MCP', () => {
  for (const o of ['testdeps_validate', 'testdeps_status', 'worker_eligibility']) assert.ok(OPS[o], o)
  assert.equal(OPS.testdeps_validate.auth, 'project'); assert.equal(OPS.testdeps_status.auth, 'any'); assert.equal(OPS.worker_eligibility.auth, 'owner')
  const mcp = mcpTools().map(t => t.name)
  assert.ok(mcp.includes('testdeps_validate') && mcp.includes('testdeps_status') && !mcp.includes('worker_eligibility'))
})

const put = (dir, manifest) => { mkdirSync(join(dir, '.mrm'), {recursive: true}); writeFileSync(join(dir, '.mrm', 'testdeps.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest)) }

test('registration without a manifest records non-compliance, is not refused, and surfaces in the briefing; status is redacted for non-owners', async () => {
  const sb = await sandbox({tag: 'mr-td-', disclosure: 'restricted'})
  try {
    const core = sb.core()
    const a = sb.project(core, 'quokkaalpha'), b = sb.project(core, 'zebrabravo'), c = sb.project(core, 'otterdelta')
    for (const p of [a, b, c]) assert.ok(p.key, 'registration succeeded without a manifest')
    const rows = core.db.prepare("SELECT detail FROM audit WHERE op='testdeps.noncompliant'").all()
    assert.equal(rows.length, 3)
    // briefing blockers name the gap, using pseudonyms for hidden projects
    const brief = a.call('briefing').json.blockers.filter(x => /testing dependency manifest/.test(x))
    assert.equal(brief.length, 3)
    assert.ok(brief.every(x => /missing/.test(x)))
    assert.ok(!brief.some(x => /zebrabravo|otterdelta/.test(x)), 'other restricted projects are pseudonyms in a project briefing')
    // one project adopts, another ships an invalid manifest
    put(a.dir, base())
    put(b.dir, '{"schema":"mrm-testdeps/1","oops":true}')
    const v = a.call('testdeps_validate')
    assert.equal(v.state, 'valid'); assert.equal(v.ok, true)
    assert.deepEqual(v.summary.workloads.map(w => w.id), ['unit'])
    const vb = b.call('testdeps_validate')
    assert.equal(vb.state, 'invalid'); assert.ok(vb.errors.some(e => /oops is not allowed/.test(e)))
    assert.equal(c.call('testdeps_validate').state, 'missing')
    // owner: every project with errors
    const own = sb.ownerCall(core, 'testdeps_status')
    assert.equal(own.total, 3); assert.equal(own.compliant, 1)
    assert.ok(own.projects.every(p => Array.isArray(p.errors)))
    assert.ok(own.projects.find(p => p.id === b.id).errors.some(e => /oops/.test(e)))
    // a project: own detail, others state only, restricted ids pseudonymized, no error text of others
    const st = a.call('testdeps_status')
    assert.equal(st.self.compliant, true)
    assert.equal(st.projects.length, 3)
    const others = st.projects.filter(p => p.id !== a.id)
    assert.ok(others.every(p => PSEUDO.test(p.id)), JSON.stringify(others))
    assert.ok(others.every(p => !('errors' in p)))
    assert.ok(!JSON.stringify(st).includes('oops') && !JSON.stringify(st).includes('zebrabravo') && !JSON.stringify(st).includes(b.dir))
    const stb = b.call('testdeps_status')
    assert.equal(stb.self.state, 'invalid')
  } finally { await sb.cleanup?.() }
})

test('worker_eligibility (owner): eligibility, missing tools and an allowlist-only provisioning plan', async () => {
  const sb = await sandbox({tag: 'mr-td2-'})
  try {
    const core = sb.core()
    const a = sb.project(core, 'eligapp')
    put(a.dir, base({toolchain: [{name: 'node', kind: 'runtime', version: '>=24', mandatory: true}, {name: 'cmake', kind: 'build_tool', version: '^3.20', mandatory: true}]}))
    const report = caps({verified_at: sb.T0 + 10})
    const r = sb.ownerCall(core, 'worker_eligibility', {project: a.id, workload: 'unit', report})
    assert.equal(r.eligible, false)
    assert.deepEqual(r.missing.map(x => x.name), ['cmake'])
    assert.deepEqual(r.provisioning.needs_owner_approval.map(x => x.name), ['cmake'])
    assert.equal(r.provisioning.executes, false)
    const ok = sb.ownerCall(core, 'worker_eligibility', {project: a.id, workload: 'unit', report: {...report, tools: [...report.tools, {name: 'cmake', version: '3.22.1'}]}})
    assert.equal(ok.eligible, true)
    assert.equal(a.code('worker_eligibility', {project: a.id, workload: 'unit', report}), 'E_FORBIDDEN')
    assert.throws(() => sb.ownerCall(core, 'worker_eligibility', {project: a.id, workload: 'unit', report: {...report, os: 'beos'}}), e => e.code === 'E_INVALID')
  } finally { await sb.cleanup?.() }
})

test('default manifest reader refuses non-regular files and symlinks, and parse errors leak no file content', () => {
  const root = mkdtempSync(join(tmpdir(), 'mrm-td-'))
  try {
    mkdirSync(join(root, '.mrm'))
    mkdirSync(join(root, '.mrm', 'testdeps.json'))   // a directory (stands in for a FIFO/device): never opened as a file
    const dir = loadManifest(root)
    assert.equal(dir.state, 'missing'); assert.equal(dir.ok, false)
    rmSync(join(root, '.mrm', 'testdeps.json'), {recursive: true})
    writeFileSync(join(root, 'secret.txt'), 'TOPSECRET-VALUE-1234')
    let linked = true
    try { symlinkSync(join(root, 'secret.txt'), join(root, '.mrm', 'testdeps.json')) } catch { linked = false }   // unprivileged Windows cannot symlink
    if (linked) { const r = loadManifest(root); assert.equal(r.state, 'missing'); assert.doesNotMatch(JSON.stringify(r), /TOPSECRET/) ; rmSync(join(root, '.mrm', 'testdeps.json')) }
    writeFileSync(join(root, '.mrm', 'testdeps.json'), 'TOPSECRET-VALUE-1234 {')
    const bad = loadManifest(root)
    assert.equal(bad.state, 'invalid'); assert.doesNotMatch(JSON.stringify(bad), /TOPSECRET|Unexpected|position/)
    assert.deepEqual(bad.errors, ['manifest is not valid JSON'])
    writeFileSync(join(root, '.mrm', 'testdeps.json'), ' '.repeat(70000))
    assert.equal(loadManifest(root).state, 'missing', 'oversize is refused before reading')
  } finally { rmSync(root, {recursive: true, force: true}) }
})
