// Linux-native support. Pure-logic tests run on every platform; tests that need a real Linux host are skipped elsewhere.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, readFileSync, existsSync, statSync, readdirSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {xdgDirs, posixLayout} from '../lib/xdg.mjs'
import {resolvePaths} from '../lib/paths.mjs'
import {parseMeminfo, parsePowerSupplies, readMeminfo, readPowerSupplies} from '../lib/linuxprobe.mjs'
import {hardwareSampler} from '../lib/hardware.mjs'
import {backend, writeSecret, readSecret, removeSecret, hasSecret, _setSecretTool} from '../lib/secrets.mjs'
import * as P from '../lib/posixinstall.mjs'

const fwd = p => String(p).replace(/\\/g, '/')
const linux = process.platform === 'linux'
const tmp = () => mkdtempSync(join(tmpdir(), 'mr-linux-'))

// ---------------------------------------------------------------- XDG paths (pure)
test('xdgDirs: standard fallbacks under the home directory', () => {
  const x = xdgDirs({env: {}, home: '/home/u', platform: 'linux'})
  assert.deepEqual(x, {dataHome: '/home/u/.local/share', stateHome: '/home/u/.local/state', configHome: '/home/u/.config', cacheHome: '/home/u/.cache', binHome: '/home/u/.local/bin'})
})
test('xdgDirs: absolute overrides honoured; empty and relative values ignored per the XDG spec', () => {
  const x = xdgDirs({env: {XDG_DATA_HOME: '/d', XDG_STATE_HOME: '/s', XDG_CONFIG_HOME: 'rel/c', XDG_CACHE_HOME: ''}, home: '/home/u', platform: 'linux'})
  assert.equal(x.dataHome, '/d'); assert.equal(x.stateHome, '/s')
  assert.equal(x.configHome, '/home/u/.config'); assert.equal(x.cacheHome, '/home/u/.cache')
})
test('xdgDirs: no home is an error, not a path under the current directory', () => {
  assert.throws(() => xdgDirs({env: {}, home: '', platform: 'linux'}), /home directory/)
})
test('resolvePaths on linux uses XDG for app, config, state, cache and data (no Desktop folder)', () => {
  const r = resolvePaths({XDG_DATA_HOME: '/x/data', XDG_CONFIG_HOME: '/x/cfg', XDG_STATE_HOME: '/x/state', XDG_CACHE_HOME: '/x/cache'}, {platform: 'linux', home: '/home/u'})
  assert.equal(fwd(r.app), '/x/data/mrmanager/app'); assert.equal(fwd(r.config), '/x/cfg/mrmanager')
  assert.equal(fwd(r.state), '/x/state/mrmanager'); assert.equal(fwd(r.cache), '/x/cache/mrmanager')
  assert.equal(fwd(r.data), '/x/data/mrmanager/data'); assert.equal(fwd(r.credentials), '/x/cfg/mrmanager/credentials')
  assert.equal(fwd(r.discovery), '/x/state/mrmanager/discovery.json'); assert.equal(r.sandbox, false)
})
test('resolvePaths on linux with no XDG variables falls back to ~/.local, ~/.config, ~/.cache', () => {
  const r = resolvePaths({}, {platform: 'linux', home: '/home/u'})
  assert.equal(fwd(r.app), '/home/u/.local/share/mrmanager/app'); assert.equal(fwd(r.state), '/home/u/.local/state/mrmanager')
  assert.equal(fwd(r.cache), '/home/u/.cache/mrmanager'); assert.equal(fwd(r.config), '/home/u/.config/mrmanager')
})
test('resolvePaths on windows is unchanged (LOCALAPPDATA / APPDATA, Cache under state)', {skip: process.platform !== 'win32' && 'Windows only (uses the Desktop known folder)'}, () => {
  const r = resolvePaths({LOCALAPPDATA: 'C:\\L', APPDATA: 'C:\\R', MR_ROOT: ''}, {platform: 'win32'})
  assert.equal(r.app, 'C:\\L\\Programs\\MrManager'); assert.equal(r.config, 'C:\\R\\MrManager')
  assert.equal(r.state, 'C:\\L\\MrManager'); assert.equal(r.cache, 'C:\\L\\MrManager\\Cache')
})
test('posixLayout exposes the user bin and systemd user directories', () => {
  const l = posixLayout({env: {XDG_CONFIG_HOME: '/c'}, home: '/home/u', platform: 'linux'})
  assert.equal(l.binHome, '/home/u/.local/bin'); assert.equal(l.systemdUser, '/c/systemd/user')
})

// ---------------------------------------------------------------- /proc/meminfo and sysfs (fixtures)
const MEMINFO = `MemTotal:       16384000 kB
MemFree:         1024000 kB
MemAvailable:    8192000 kB
Buffers:          102400 kB
Cached:          2048000 kB
HugePages_Total:       0
Hugepagesize:       2048 kB
`
test('parseMeminfo reads MemTotal and MemAvailable in bytes', () => {
  assert.deepEqual(parseMeminfo(MEMINFO), {total: 16384000 * 1024, available: 8192000 * 1024, free: 1024000 * 1024})
})
test('parseMeminfo without MemAvailable (old kernel) approximates MemFree + Buffers + Cached', () => {
  const m = parseMeminfo('MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 150 kB\n')
  assert.equal(m.available, 300 * 1024)
})
test('parseMeminfo clamps available to total and rejects garbage', () => {
  assert.equal(parseMeminfo('MemTotal: 100 kB\nMemAvailable: 900 kB\n').available, 100 * 1024)
  assert.equal(parseMeminfo(''), null); assert.equal(parseMeminfo('nonsense'), null); assert.equal(parseMeminfo(null), null)
  assert.equal(parseMeminfo('MemTotal: 0 kB\n'), null)
})
test('readMeminfo returns null when /proc is unreadable', () => {
  assert.equal(readMeminfo({read: () => { throw new Error('ENOENT') }}), null)
})
test('parsePowerSupplies: no battery is AC; discharging is battery; charging and full are AC', () => {
  assert.deepEqual(parsePowerSupplies([]), {on_battery: false, power_source: 'ac', battery_pct: null})
  assert.deepEqual(parsePowerSupplies([{type: 'Mains', online: '1'}]), {on_battery: false, power_source: 'ac', battery_pct: null})
  assert.deepEqual(parsePowerSupplies([{type: 'Battery', status: 'Discharging', capacity: '42'}]), {on_battery: true, power_source: 'battery', battery_pct: 42})
  assert.equal(parsePowerSupplies([{type: 'Battery', status: 'Charging', capacity: '80'}]).on_battery, false)
  assert.equal(parsePowerSupplies([{type: 'Battery', status: 'Full', capacity: '100'}]).power_source, 'ac')
})
test('parsePowerSupplies: unknown status falls back to mains, else unknown; bad capacity is null', () => {
  assert.equal(parsePowerSupplies([{type: 'Battery', status: 'Unknown', capacity: '50'}, {type: 'Mains', online: '1'}]).power_source, 'ac')
  assert.deepEqual(parsePowerSupplies([{type: 'Battery', status: 'Unknown', capacity: 'x'}]), {on_battery: null, power_source: 'unknown', battery_pct: null})
})
test('readPowerSupplies reads sysfs through an injected fs and tolerates a missing directory', () => {
  const files = {'BAT0/type': 'Battery\n', 'BAT0/status': 'Discharging\n', 'BAT0/capacity': '7\n'}
  const s = readPowerSupplies({dir: '/sys', ls: () => ['BAT0'], read: f => { const k = f.replace('/sys/', ''); if (k in files) return files[k]; throw new Error('ENOENT') }})
  assert.deepEqual(s, [{type: 'Battery', status: 'Discharging', capacity: '7', online: undefined}])
  assert.deepEqual(readPowerSupplies({ls: () => { throw new Error('ENOENT') }}), [])
})
test('hardwareSampler on linux uses MemAvailable and sysfs power, with no child process', () => {
  const h = hardwareSampler({platform: 'linux', cpus: () => [{times: {user: 0, nice: 0, sys: 0, idle: 10, irq: 0}}], totalmem: () => 1, freemem: () => 0,
    meminfo: () => ({total: 1000, available: 250, free: 10}), supplies: () => [{type: 'Battery', status: 'Discharging', capacity: '30'}],
    run: async () => { throw new Error('PowerShell must not run on linux') }})
  const s = h.sample(0)
  assert.equal(s.mem_total_bytes, 1000); assert.equal(s.mem_free_bytes, 250); assert.equal(s.mem_free_ratio, 0.25)
  assert.equal(s.on_battery, true); assert.equal(s.battery_pct, 30); assert.deepEqual(s.errors, [])
})
test('hardwareSampler on linux falls back to node:os memory when /proc/meminfo is unavailable', () => {
  const h = hardwareSampler({platform: 'linux', cpus: () => [], totalmem: () => 800, freemem: () => 200, meminfo: () => null, supplies: () => []})
  const s = h.sample(0); assert.equal(s.mem_free_bytes, 200); assert.equal(s.power_source, 'ac')
})

// ---------------------------------------------------------------- secrets: OS credential store, never plaintext
function fakeTool() {
  const store = new Map(), calls = []
  const f = (args, input) => {
    calls.push({args, input})
    const key = args.slice(args.indexOf('service')).join('|')
    if (args[0] === 'store') { store.set(key, input); return {status: 0, stdout: ''} }
    if (args[0] === 'lookup') return store.has(key) ? {status: 0, stdout: store.get(key) + '\n'} : {status: 1, stdout: ''}
    if (args[0] === 'clear') { store.delete(key); return {status: 0, stdout: ''} }
    return {status: 0, stdout: ''}
  }
  return {f, store, calls}
}
const lp = (extra = {}) => ({credentials: join(tmp(), 'cred'), sandbox: false, ...extra})
const LIN = {platform: 'linux', env: {}}

test('backend(): windows keeps dpapi and the sandbox-only file backend; linux uses secret-tool', () => {
  assert.equal(backend({sandbox: false}, {platform: 'win32', env: {}}), 'dpapi')
  assert.equal(backend({sandbox: true}, {platform: 'win32', env: {MR_SECRET_BACKEND: 'file'}}), 'file')
  assert.throws(() => backend({sandbox: false}, {platform: 'win32', env: {MR_SECRET_BACKEND: 'file'}}), /only allowed in sandboxes/)
  assert.equal(backend({sandbox: false}, LIN), 'secret-tool')
  assert.equal(backend({sandbox: true}, LIN), 'file')
})
test('backend(): the file backend is refused outside sandboxes on linux, even when requested; other platforms refuse', () => {
  assert.throws(() => backend({sandbox: false}, {platform: 'linux', env: {MR_SECRET_BACKEND: 'file'}}), /only allowed in sandboxes/)
  assert.throws(() => backend({sandbox: false}, {platform: 'freebsd', env: {}}), e => e.code === 'E_NO_CREDENTIAL_STORE')
})
test('linux secret-tool: the secret goes over stdin, never argv, and no secret is written to disk', t => {
  const ft = fakeTool(); _setSecretTool(ft.f); t.after(() => _setSecretTool(null))
  const paths = lp(), S = 'f'.repeat(64)
  writeSecret(paths, 'owner', S, LIN)
  const store = ft.calls.find(c => c.args[0] === 'store')
  assert.equal(store.input, S); assert.ok(!store.args.join(' ').includes(S), 'secret not in argv')
  const onDisk = readFileSync(join(paths.credentials, 'owner.secret'), 'utf8')
  assert.ok(!onDisk.includes(S), 'no plaintext on disk'); assert.equal(JSON.parse(onDisk).backend, 'secret-tool')
  assert.equal(readSecret(paths, 'owner'), S); assert.equal(hasSecret(paths, 'owner'), true)
  removeSecret(paths, 'owner'); assert.equal(hasSecret(paths, 'owner'), false); assert.equal(ft.store.size, 0)
})
test('linux without secret-tool: the write is refused with E_NO_CREDENTIAL_STORE and nothing is stored', t => {
  _setSecretTool(() => ({status: null, stdout: '', error: Object.assign(new Error('spawn secret-tool ENOENT'), {code: 'ENOENT'})})); t.after(() => _setSecretTool(null))
  const paths = lp()
  assert.throws(() => writeSecret(paths, 'owner', 'sekrit', LIN), e => e.code === 'E_NO_CREDENTIAL_STORE' && /never stored in plaintext/.test(e.message) && !e.message.includes('sekrit'))
  assert.equal(existsSync(paths.credentials), false, 'no credentials directory or file created')
})
test('linux with secret-tool present but no keyring or session: the write is refused, not downgraded', t => {
  _setSecretTool((args) => args[0] === 'store' ? {status: 1, stdout: ''} : {status: 0, stdout: ''}); t.after(() => _setSecretTool(null))
  const paths = lp()
  assert.throws(() => writeSecret(paths, 'owner', 'sekrit', LIN), e => e.code === 'E_NO_CREDENTIAL_STORE')
  assert.equal(existsSync(join(paths.credentials, 'owner.secret')), false)
})
test('linux read: a locked or empty keyring raises E_NO_CREDENTIAL_STORE rather than returning a blank secret', t => {
  const ft = fakeTool(); _setSecretTool(ft.f); t.after(() => _setSecretTool(null))
  const paths = lp(); writeSecret(paths, 'owner', 'abc', LIN)
  ft.store.clear()
  assert.throws(() => readSecret(paths, 'owner'), e => e.code === 'E_NO_CREDENTIAL_STORE')
})

// ---------------------------------------------------------------- POSIX install artefacts
test('systemd unit quotes paths with spaces, escapes % and $, and is wanted by default.target', () => {
  const u = P.daemonUnit({node: '/opt/my node/bin/node', entry: '/home/u/.local/share/mrmanager/app/current/mr.mjs'})
  assert.match(u, /ExecStart="\/opt\/my node\/bin\/node" --disable-warning=ExperimentalWarning "\/home\/u\/\.local\/share\/mrmanager\/app\/current\/mr\.mjs" daemon run\n/)
  assert.match(u, /\[Install\]\nWantedBy=default\.target/)
  assert.match(P.keeperUnit({node: '/n', entry: '/e', root: '/w/100%$x'}), /keeper run --root "\/w\/100%%\$\$x"/)
})
test('keeperUnitName is stable, distinguishes roots differing only by case, and is a safe file name', () => {
  const a = P.keeperUnitName('/work/Demo'), b = P.keeperUnitName('/work/demo')
  assert.equal(a, P.keeperUnitName('/work/Demo/')); assert.notEqual(a, b)
  assert.match(a, /^mrmanager-keeper-Demo-[0-9a-f]{8}\.service$/)
})
test('shim text single-quotes the node and entry paths', () => {
  assert.equal(P.shimText("/o'dd/node", '/a b/mr.mjs'), `#!/bin/sh\nexec '/o'\\''dd/node' --disable-warning=ExperimentalWarning '/a b/mr.mjs' "$@"\n`)
})
test('shq and relShimText are inert for $, backtick, double quote, backslash, apostrophe, %, & and spaces in the node path', () => {
  assert.equal(P.shq("a b"), "'a b'"); assert.equal(P.shq("it's"), `'it'\\''s'`)
  for (const n of ['/a b/node', '/$HOME/`id`/n"q', '/100%/&/n\\x', "/o'dd/ünï/node"]) {
    const t = P.relShimText(n)
    assert.equal(t, `#!/bin/sh\nexec ${P.shq(n)} --disable-warning=ExperimentalWarning "$(dirname "$0")/../current/mr.mjs" "$@"\n`)
  }
})
test('shq round-trips through a real sh', {skip: process.platform === 'win32' && 'needs sh'}, () => {
  for (const s of ["a b", "it's", '$HOME `id` "q" \\ 100% & ;', 'ünï日本']) {
    const r = spawnSync('/bin/sh', ['-c', `printf %s ${P.shq(s)}`], {encoding: 'utf8'})
    assert.equal(r.stdout, s)
  }
})
test('writeShim and writeUnit write executable shims and plain unit files (generated, never enabled)', () => {
  const d = tmp()
  try {
    P.writeShim(join(d, 'bin'), '/n', '/e/mr.mjs')
    assert.deepEqual(readdirSync(join(d, 'bin')).sort(), ['mr', 'mrmanager'])
    if (process.platform !== 'win32') assert.equal(statSync(join(d, 'bin', 'mr')).mode & 0o111, 0o111)
    const f = P.writeUnit(join(d, 'systemd', 'user'), 'mrmanager.service', P.daemonUnit({node: '/n', entry: '/e'}))
    assert.ok(existsSync(f)); assert.equal(P.unitExists(join(d, 'systemd', 'user'), 'mrmanager.service'), true)
    P.removeShim(join(d, 'bin')); assert.equal(existsSync(join(d, 'bin', 'mr')), false)
  } finally { rmSync(d, {recursive: true, force: true}) }
})
test('removeShim leaves a foreign file named mr alone', () => {
  const d = tmp()
  try {
    P.writeUnit(d, 'mr', '#!/bin/sh\necho not ours\n')
    P.removeShim(d); assert.equal(existsSync(join(d, 'mr')), true)
  } finally { rmSync(d, {recursive: true, force: true}) }
})
test('real /proc/meminfo parses on a Linux host', {skip: !linux && 'Linux only'}, () => {
  const m = readMeminfo(); assert.ok(m && m.total > 0 && m.available > 0 && m.available <= m.total)
})
