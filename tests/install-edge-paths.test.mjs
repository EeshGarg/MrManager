// Install / uninstall / shim behaviour under awkward filesystem paths. Sandboxed under a temp MR_ROOT; never touches the live install.
import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {withEdge, stubSource, readManifest} from './helpers/install-edge.mjs'
import {install, uninstall} from '../lib/installer.mjs'
import {VERSION} from '../lib/paths.mjs'
import {shq} from '../lib/posixinstall.mjs'

const opts = {start: false, autostart: false}
const win = process.platform === 'win32'
const cases = {
  spaces: ['dir with  spaces', 'Mr Manager'],
  unicode: ['ünïcödé-日本語-Ω', 'données'],
  apostrophe: ["it's a 'quoted' dir", "o'neil's"],
  'percent and ampersand': ['100% & more', 'a^b(c)'],
  'very long path': [...Array(5).fill('l'.repeat(28))],   // ~150 chars below tmp: app/versions/<v>/lib stays under 260
}

for (const [name, segs] of Object.entries(cases)) {
  test(`install, rewrite and uninstall work with ${name} in the path`, () => withEdge(segs, async e => {
    const src = stubSource(join(e.base, 'src'))
    const r = await install(e.paths, {...opts, source: src})
    assert.equal(r.installed, VERSION)
    assert.ok(existsSync(join(e.paths.current, 'mr.mjs')), 'current resolves to the version files')
    const shims = win ? ['mr.cmd', 'mr.ps1', 'mrmanager'] : ['mr', 'mrmanager']   // POSIX: only the sh shims; no .cmd/.ps1 off Windows
    assert.ok(shims.every(f => existsSync(join(e.paths.bin, f))), 'shims written: ' + shims.join(', '))
    if (!win) assert.deepEqual(readdirSync(e.paths.bin).sort(), ['mr', 'mrmanager'])
    assert.ok(JSON.parse(readFileSync(e.paths.discovery, 'utf8')).version, 'discovery written')
    await install(e.paths, {...opts, source: src})   // re-install over itself
    assert.equal(readManifest(e.paths).current, VERSION)
    const u = await uninstall(e.paths)
    assert.equal(u.uninstalled, true)
    assert.equal(existsSync(e.paths.app), false)
    assert.ok(existsSync(e.paths.configFile) && existsSync(e.paths.credentials) && existsSync(e.paths.data), 'config, credentials and data kept')
  }))
}

test('shims quote the node path and the relative entry path (static check)', () => withEdge(cases.spaces, async e => {
  await install(e.paths, {...opts, source: stubSource(join(e.base, 'src'))})
  for (const n of ['mr', 'mrmanager']) {
    const sh = readFileSync(join(e.paths.bin, n), 'utf8')
    assert.ok(sh.includes('"$(dirname "$0")/../current/mr.mjs"') && sh.includes('"$@"'))
    assert.ok(sh.startsWith('#!/bin/sh\n'))
    if (!win) assert.ok(sh.includes(`exec ${shq(process.execPath)} `), 'node path single-quoted in the sh shim')
    if (!win) continue
    const cmd = readFileSync(join(e.paths.bin, n + '.cmd'), 'utf8')
    assert.ok(cmd.includes(`"${process.execPath}"`), 'node path quoted in .cmd')
    assert.ok(cmd.includes('"%~dp0..\\current\\mr.mjs"'), 'entry quoted in .cmd')
    assert.match(cmd, /%\*\r\n$/)
    const ps1 = readFileSync(join(e.paths.bin, n + '.ps1'), 'utf8')
    assert.ok(ps1.includes(`& "${process.execPath}"`) && ps1.includes('"$PSScriptRoot\\..\\current\\mr.mjs"') && ps1.includes('@args'))
  }
}))

// POSIX: run the sh shim from every awkward path; the stub entry echoes its arguments.
for (const name of win ? [] : Object.keys(cases)) {
  test(`sh shim executes from a ${name} path and forwards arguments`, () => withEdge(cases[name], async e => {
    const src = stubSource(join(e.base, 'src'))
    writeFileSync(join(src, 'mr.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
    await install(e.paths, {...opts, source: src})
    const args = ['alpha', 'two words', "it's", '$HOME', '100%', 'a&b', '']
    const r = spawnSync(join(e.paths.bin, 'mr'), args, {encoding: 'utf8', timeout: 300000})
    assert.deepEqual(JSON.parse(r.stdout.trim()), args, r.stdout + r.stderr)
  }))
}

// Executes the shims from a path containing spaces / apostrophes. The stub entry echoes its arguments, proving the
// shim passes arguments through intact and resolves ..\current\mr.mjs relative to itself.
const runnable = win ? ['spaces', 'apostrophe'] : []
for (const name of runnable) {
  test(`mr.cmd and mr.ps1 execute from a ${name} path and forward arguments`, () => withEdge(cases[name], async e => {
    const src = stubSource(join(e.base, 'src'))
    const {writeFileSync} = await import('node:fs')
    writeFileSync(join(src, 'mr.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
    await install(e.paths, {...opts, source: src})
    const args = ['alpha', 'two words', 'x']
    const cmdLine = `""${join(e.paths.bin, 'mr.cmd')}" ${args.map(a => `"${a}"`).join(' ')}"`
    const c = spawnSync('cmd.exe', ['/d', '/s', '/c', cmdLine], {encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 300000})
    assert.deepEqual(JSON.parse(c.stdout.trim()), args, c.stdout + c.stderr)
    const p = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(e.paths.bin, 'mr.ps1'), ...args], {encoding: 'utf8', windowsHide: true, timeout: 300000})
    assert.deepEqual(JSON.parse(p.stdout.trim()), args, p.stdout + p.stderr)
  }))
}

test('config secrets and data survive uninstall byte-for-byte; no uninstall leftovers outside app/cache/discovery', () => withEdge(cases.unicode, async e => {
  await install(e.paths, {...opts, source: stubSource(join(e.base, 'src'))})
  const {writeFileSync, mkdirSync} = await import('node:fs')
  writeFileSync(join(e.paths.data, 'note.txt'), 'operator data')
  mkdirSync(e.paths.backups, {recursive: true}); writeFileSync(join(e.paths.backups, 'b.sqlite'), 'bk')
  const snap = () => ({cred: readdirSync(e.paths.credentials).sort().map(f => [f, readFileSync(join(e.paths.credentials, f), 'utf8')]),
    cfg: readFileSync(e.paths.configFile, 'utf8'), auth: readFileSync(e.paths.authFile, 'utf8'), data: readdirSync(e.paths.data).sort()})
  const before = snap()
  assert.ok(before.cred.length >= 2)
  await uninstall(e.paths)
  assert.deepEqual(snap(), before)
  assert.equal(existsSync(e.paths.discovery), false)
}))
