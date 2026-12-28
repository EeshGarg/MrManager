import {test} from 'node:test'
import assert from 'node:assert/strict'
import {normalizeCaps, matchRequires, compareVersions, checkAdapter, createMockAdapter, checkArchiveEntries,
  classifyFailure, nextHealth, skewAction, QUARANTINE_AFTER} from '../lib/workerproto.mjs'

const goodCaps = {schema: 1, os: {family: 'linux'}, arch: 'x86_64', cpu: {logical_threads: 8}, ram_mb: {total: 16000, available: 9000},
  disk_mb: {work_free: 40000}, gpu: [], toolchains: {node: '24.1.0', python: '3.12.4', 'bad name': '1', cargo: 'not-a-version'},
  app_control: {executable_run_ok: true}, admin: false, admin_paths: [], hostname: 'should-be-dropped'}

test('normalizeCaps keeps valid claims, drops unknown fields and invalid toolchain entries', () => {
  const c = normalizeCaps(goodCaps)
  assert.equal(c.os_family, 'linux'); assert.equal(c.threads, 8); assert.equal(c.ram_available_mb, 9000)
  assert.deepEqual(c.toolchains, {node: '24.1.0', python: '3.12.4'})
  assert.equal('hostname' in c, false)
  const junk = normalizeCaps({schema: 2, os: {family: 'plan9'}, ram_mb: {available: -5}, cpu: {logical_threads: 1.5}})
  assert.equal(junk.schema, null); assert.equal(junk.os_family, null); assert.equal(junk.ram_available_mb, null); assert.equal(junk.threads, null)
  assert.equal(normalizeCaps(null).executable_run_ok, false)
})

test('compareVersions is numeric, not lexical', () => {
  assert.equal(compareVersions('24.10.0', '24.9.1'), 1)
  assert.equal(compareVersions('3.12', '3.12.0'), 0)
  assert.equal(compareVersions('1.2', 'x'), null)
})

test('matchRequires: met requirements are eligible; unknown capability is unmet, never assumed', () => {
  const c = normalizeCaps(goodCaps)
  assert.deepEqual(matchRequires(c, {os: 'linux', min_ram_mb: 4000, toolchains: {node: '22.13'}}), {eligible: true, unmet: []})
  const r = matchRequires(c, {os: 'windows', min_ram_mb: 12000, min_threads: 16, gpu_vram_mb: 4000, toolchains: {node: '25', cargo: '1.80', rustc: '1'}})
  assert.equal(r.eligible, false)
  assert.deepEqual(r.unmet.sort(), ['gpu', 'os', 'ram', 'threads', 'toolchain:cargo', 'toolchain:node', 'toolchain:rustc'].sort())
  const unknownRam = normalizeCaps({...goodCaps, ram_mb: {}})
  assert.deepEqual(matchRequires(unknownRam, {min_ram_mb: 1}).unmet, ['ram'])
  assert.ok(matchRequires(normalizeCaps({...goodCaps, app_control: {executable_run_ok: false}})).unmet.includes('app_control'))
  assert.ok(matchRequires(normalizeCaps({...goodCaps, admin: true})).unmet.includes('admin_agent'))
  assert.ok(matchRequires(normalizeCaps({...goodCaps, schema: 7})).unmet.includes('caps_schema'))
})

test('mock adapter conforms to the adapter contract and follows its script deterministically', async () => {
  assert.deepEqual(checkAdapter(createMockAdapter()), [])
  assert.deepEqual(checkAdapter({kind: 'ftp', reach() {}}).sort(), ['caps', 'exec', 'get', 'kind', 'lifecycle', 'put'].sort())
  const m = createMockAdapter({
    a: {rtt_ms: 7, caps: goodCaps, exec: [{exit: 1, stderr: 'boom'}, {throw: 'E_TIMEOUT'}], putFails: 1},
    down: {reachable: false},
  })
  assert.deepEqual(await m.reach('a'), {ok: true, rtt_ms: 7})
  assert.deepEqual(await m.reach('down'), {ok: false, rtt_ms: null})
  assert.equal((await m.exec('a', ['agent', 'status'])).exit, 1)
  await assert.rejects(m.exec('a', ['agent', 'status']), e => e.code === 'E_TIMEOUT')
  assert.equal((await m.exec('a', ['agent', 'status'])).exit, 0)   // script exhausted -> default success
  await assert.rejects(m.exec('a', 'agent status'), TypeError)    // never a shell string
  await assert.rejects(m.exec('down', ['x']), e => e.code === 'E_UNREACHABLE')
  await assert.rejects(m.put('a', 'l', 'r', 'h1'), e => e.code === 'E_TRANSFER')
  assert.deepEqual(await m.put('a', 'l', 'r', 'h1'), {ok: true})
  assert.deepEqual(await m.get('a', 'r', 'l', 'h1'), {ok: true, sha256: 'h1'})
  assert.equal((await m.get('a', 'r', 'l', 'other')).ok, false)
  assert.equal((await m.caps('a')).os_family, 'linux')
  assert.deepEqual(await m.lifecycle('a', 'stop'), {ok: false, reason: 'unsupported'})
})

test('checkArchiveEntries rejects traversal, absolute and drive paths, escaping symlinks, special files and caps', () => {
  assert.deepEqual(checkArchiveEntries([{path: 'src/a.mjs', type: 'file', size: 10}, {path: 'src', type: 'dir'},
    {path: 'src/link', type: 'symlink', target: 'a.mjs'}, {path: 'a/b/up', type: 'symlink', target: '../../top.txt'}]), {ok: true, problems: [], strip_mode: []})
  const reasons = es => checkArchiveEntries(es).problems.map(p => p.reason)
  assert.deepEqual(reasons([{path: '../x', type: 'file', size: 1}]), ['unsafe_path'])
  assert.deepEqual(reasons([{path: '/etc/passwd', type: 'file', size: 1}]), ['unsafe_path'])
  assert.deepEqual(reasons([{path: 'C:/Windows/x', type: 'file', size: 1}]), ['unsafe_path'])
  assert.deepEqual(reasons([{path: 'a\\..\\..\\x', type: 'file', size: 1}]), ['unsafe_path'])
  assert.deepEqual(reasons([{path: 'file.txt:stream', type: 'file', size: 1}]), ['unsafe_path'])
  assert.deepEqual(reasons([{path: 'a/l', type: 'symlink', target: '../../x'}]), ['symlink_escapes'])
  assert.deepEqual(reasons([{path: 'l', type: 'symlink', target: '/etc'}]), ['symlink_escapes'])
  assert.deepEqual(reasons([{path: 'dev', type: 'chardev'}]), ['special_file'])
  assert.deepEqual(reasons([{path: 'A.txt', type: 'file', size: 1}, {path: 'a.TXT', type: 'file', size: 1}]), ['duplicate_path'])
  assert.deepEqual(reasons([{path: 'f', type: 'file'}]), ['unknown_size'])
  assert.deepEqual(checkArchiveEntries([{path: 'f', type: 'file', size: 11}], {maxBytes: 10}).problems.map(p => p.reason), ['too_large'])
  assert.deepEqual(checkArchiveEntries([{path: 'a', type: 'dir'}, {path: 'b', type: 'dir'}], {maxFiles: 1}).problems.map(p => p.reason), ['too_many_files'])
  assert.equal(checkArchiveEntries('nope').ok, false)
})

test('classifyFailure separates infrastructure from job failures', () => {
  assert.equal(classifyFailure({exit: 0}), 'ok')
  assert.equal(classifyFailure({exit: 1}), 'job')
  assert.equal(classifyFailure({timed_out: true, exit: null}), 'job_timeout')
  assert.equal(classifyFailure({error_code: 'E_UNREACHABLE'}), 'infra')
  assert.equal(classifyFailure({error_code: 'E_SOMETHING_NEW'}), 'infra_unknown')
  assert.equal(classifyFailure({}), 'infra_unknown')
})

test('nextHealth quarantines on repeated infra failures or host-key change; only the owner clears it', () => {
  let h = {consecutive_infra: 0, state: 'ready'}
  for (let i = 0; i < QUARANTINE_AFTER - 1; i++) h = nextHealth(h, {outcome: 'infra'})
  assert.equal(h.state, 'ready')
  assert.equal(nextHealth(h, {outcome: 'job'}).consecutive_infra, 0)   // a test failure is not an infra failure, and resets the run
  h = nextHealth(h, {outcome: 'infra_unknown'})
  assert.equal(h.state, 'quarantined'); assert.equal(h.reason, 'repeated_infra_failures')
  assert.equal(nextHealth(h, {outcome: 'ok'}).state, 'quarantined')
  assert.deepEqual(nextHealth(h, {ownerClear: true}), {consecutive_infra: 0, state: 'ready'})
  assert.equal(nextHealth(undefined, {outcome: 'ok', host_key_changed: true}).reason, 'host_key_changed')
})

test('skewAction: warn past 2 minutes, drain past 5, and unknown skew drains', () => {
  assert.equal(skewAction(1000), 'ok'); assert.equal(skewAction(-130000), 'warn'); assert.equal(skewAction(400000), 'drain')
  assert.equal(skewAction(null), 'drain'); assert.equal(skewAction(NaN), 'drain')
})

test('admin fails closed: missing admin or any admin path means admin; paths are reported', () => {
  assert.equal(normalizeCaps({...goodCaps, admin: undefined}).admin, true)
  const g = normalizeCaps({...goodCaps, admin: false, admin_paths: ['group_docker', 'group_docker', 'made_up']})
  assert.equal(g.admin, true); assert.deepEqual(g.admin_paths, ['group_docker'])
  assert.equal(normalizeCaps(goodCaps).admin, false)
})

test('app-control failure reason, model class and GPU unknowns', () => {
  const c = normalizeCaps({...goodCaps, app_control: {executable_run_ok: false, reason: 'noexec'}, cpu: {logical_threads: 4, model_class: 'x86-64-v3'}})
  assert.equal(c.app_control_reason, 'noexec'); assert.equal(c.model_class, 'x86-64-v3')
  assert.equal(normalizeCaps({...goodCaps, app_control: {executable_run_ok: false, reason: 'cosmic rays'}}).app_control_reason, null)
  assert.deepEqual(matchRequires(c, {min_model_class: 'x86-64-v2'}).unmet, ['app_control'])
  const ok = normalizeCaps({...goodCaps, cpu: {logical_threads: 4, model_class: 'x86-64-v2'}})
  assert.deepEqual(matchRequires(ok, {min_model_class: 'x86-64-v3'}).unmet, ['model_class'])
  assert.deepEqual(matchRequires(normalizeCaps({...goodCaps, cpu: {model_class: 'armv8'}}), {min_model_class: 'x86-64-v1'}).unmet, ['model_class'])
  assert.deepEqual(matchRequires(normalizeCaps({...goodCaps, gpu: [{vram_mb: null, driver: 'i915'}]}), {gpu_vram_mb: 1}).unmet, ['gpu'])
})

test('privileged jobs need a per-job disposable VM with root inside; host admin still bars the worker', () => {
  const vm = normalizeCaps({...goodCaps, sandbox: {kind: 'vm', per_job: true, root_inside: true}})
  assert.deepEqual(matchRequires(vm, {privileged_in_sandbox: true}), {eligible: true, unmet: []})
  assert.deepEqual(matchRequires(normalizeCaps({...goodCaps, sandbox: {kind: 'vm', per_job: false, root_inside: true}}), {privileged_in_sandbox: true}).unmet, ['sandbox'])
  assert.deepEqual(matchRequires(normalizeCaps({...goodCaps, sandbox: {kind: 'podman-rootless', per_job: true, root_inside: true}}), {privileged_in_sandbox: true}).unmet, ['sandbox'])
  assert.ok(matchRequires(normalizeCaps({...goodCaps, admin_paths: ['euid0'], sandbox: {kind: 'vm', per_job: true, root_inside: true}}), {privileged_in_sandbox: true}).unmet.includes('admin_agent'))
})

test('archives: writing through a symlink, hardlinks and setuid bits', () => {
  const reasons = es => checkArchiveEntries(es).problems.map(p => p.reason)
  // each link alone stays inside the root, but the chain escapes: d/l2 -> '..' (root), then d/l2/l3 -> '..' (outside)
  assert.deepEqual(reasons([{path: 'd', type: 'dir'}, {path: 'd/l2', type: 'symlink', target: '..'}, {path: 'd/l2/l3', type: 'symlink', target: '..'}]), ['path_through_symlink'])
  assert.deepEqual(reasons([{path: 'lnk', type: 'symlink', target: 'sub'}, {path: 'LNK/x', type: 'file', size: 1}]), ['path_through_symlink'])
  assert.deepEqual(reasons([{path: 'a', type: 'file', size: 1}, {path: 'h', type: 'hardlink', target: 'a'}]), [])
  assert.deepEqual(reasons([{path: 'h', type: 'hardlink', target: '../etc/shadow'}]), ['hardlink_escapes'])
  assert.deepEqual(reasons([{path: 'h', type: 'hardlink', target: 'not-in-archive'}]), ['hardlink_escapes'])
  const r = checkArchiveEntries([{path: 'bin/x', type: 'file', size: 1, mode: 0o4755}, {path: 'y', type: 'file', size: 1, mode: 0o644}])
  assert.equal(r.ok, true); assert.deepEqual(r.strip_mode, ['bin/x'])
})