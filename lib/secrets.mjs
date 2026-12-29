// Authentication material, stored apart from operational data.
// Windows: DPAPI (CurrentUser scope) via Windows PowerShell; the secret travels over stdin, never argv.
// Linux: libsecret via `secret-tool`; the secret travels over stdin, never argv, and the on-disk record holds no secret.
// If no OS credential store is available the write is REFUSED (E_NO_CREDENTIAL_STORE); there is no plaintext fallback.
// The plain 'file' backend exists only for sandboxes (MR_ROOT) on every platform.
import {execFile, execFileSync, spawnSync} from 'node:child_process'
import {mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, renameSync} from 'node:fs'
import {join} from 'node:path'
import {createHash, randomBytes} from 'node:crypto'

const encoded = s => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(s, 'utf16le').toString('base64')]
const head = `Add-Type -AssemblyName System.Security;$i=[Console]::In.ReadToEnd().Trim();`
const PROTECT = head + `$b=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($i),$null,'CurrentUser');[Console]::Out.Write([Convert]::ToBase64String($b))`
const UNPROTECT = head + `$b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($i),$null,'CurrentUser');[Console]::Out.Write([Text.Encoding]::UTF8.GetString($b))`
// Machine scope: for headless accounts (SSH key or S4U logon), where Windows cannot unlock the per-user DPAPI key. Any process on the machine could
// unprotect the blob, so the file itself is restricted to this account and SYSTEM before the secret is written to it.
const MACHINE = s => s.replace("'CurrentUser'", "'LocalMachine'")
function restrict(f) {
  // by SID: an account or computer name with non-ASCII letters does not survive the console code page
  const me = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {encoding: 'latin1', windowsHide: true, timeout: 20000}).match(/S-1-[\d-]+/)[0]
  execFileSync('icacls.exe', [f, '/inheritance:r', '/grant:r', '*' + me + ':F', '*S-1-5-18:F'], {windowsHide: true, timeout: 20000, stdio: 'ignore'})
}
// A failed command is reported with the codes and messages of execFileSync's, and nothing the child printed (its own error object carries the
// output). No output counts as a failure: an unlock never yields an empty secret.
const failed = (args, status, code) => typeof status === 'number' ? Object.assign(Error('Command failed: powershell.exe ' + args.join(' ')), {status})
  : Object.assign(Error('spawnSync powershell.exe ' + code), {code})
const printed = out => { if (!out.trim()) throw Error('no output from powershell.exe'); return out.trim() }
const ps = (script, input) => {
  const args = encoded(script)
  let out
  try { out = execFileSync('powershell.exe', args, {input, encoding: 'utf8', windowsHide: true, timeout: 20000, stdio: ['pipe', 'pipe', 'ignore']}) }
  catch (e) { throw failed(args, e.status, e.code) }
  return printed(out)
}
// The same command for callers that must not block their event loop.
const psAsync = (script, input) => new Promise((ok, fail) => {
  const args = encoded(script)
  const c = execFile('powershell.exe', args, {encoding: 'utf8', windowsHide: true, timeout: 20000}, (e, out) => {
    if (e) return fail(failed(args, e.code, e.killed ? 'ETIMEDOUT' : e.code))
    try { ok(printed(out)) } catch (empty) { fail(empty) }
  })
  c.stdin?.on('error', () => {}); c.stdin?.end(input)
})

// secret-tool runner, replaceable in tests: (args, input) -> {status, stdout, error}
const realTool = (args, input) => {
  const r = spawnSync('secret-tool', args, {input, encoding: 'utf8', timeout: 20000})
  return {status: r.status, stdout: r.stdout ?? '', error: r.error}
}
let tool = realTool
const toolAsync = (args, input) => tool !== realTool ? tool(args, input) : new Promise(ok => {
  const c = execFile('secret-tool', args, {encoding: 'utf8', timeout: 20000}, (e, out) => ok({status: e ? (typeof e.code === 'number' ? e.code : null) : 0, stdout: out ?? '', error: e && typeof e.code !== 'number' ? e : undefined}))
  c.stdin?.on('error', () => {}); c.stdin?.end(input)
})
export const _setSecretTool = f => { tool = f ?? realTool }
const noStore = why => Object.assign(Error('no OS credential store: ' + why + '. Install libsecret-tools (secret-tool) and run inside a desktop or D-Bus session with an unlocked keyring. Secrets are never stored in plaintext.'), {code: 'E_NO_CREDENTIAL_STORE'})
const attrs = name => ['service', 'mrmanager', 'name', String(name).replace(/[^a-z0-9_-]/gi, '_')]
export const secretToolAvailable = () => !(tool(['--help'], '').error?.code === 'ENOENT')

export const newToken = () => randomBytes(32).toString('hex')
export const hashToken = t => createHash('sha256').update(String(t)).digest('hex')

export function backend(paths, {platform = process.platform, env = process.env, machine = false} = {}) {
  if (platform === 'win32' && env.MR_SECRET_BACKEND !== 'file') return machine ? 'dpapi-machine' : 'dpapi'
  if (platform === 'win32' || env.MR_SECRET_BACKEND === 'file') {
    if (!paths.sandbox) throw Error('file secret backend is only allowed in sandboxes')
    return 'file'
  }
  if (paths.sandbox && env.MR_SECRET_BACKEND !== 'secret-tool') return 'file'   // tests and simulations never touch a real keyring
  if (platform === 'linux') return 'secret-tool'
  throw noStore('no supported credential store on ' + platform)
}
const file = (paths, name) => join(paths.credentials, name.replace(/[^a-z0-9_-]/gi, '_') + '.secret')

export function writeSecret(paths, name, value, opts) {
  const kind = backend(paths, opts)
  let record
  if (kind === 'secret-tool') {
    if (!secretToolAvailable()) throw noStore('secret-tool not found')
    const r = tool(['store', '--label=Mr. Manager ' + name, ...attrs(name)], value)
    if (r.error || r.status !== 0) throw noStore('secret-tool store failed' + (r.status != null ? ' (exit ' + r.status + ')' : ''))
    record = {v: 1, backend: kind}
  } else record = kind === 'dpapi' ? {v: 1, backend: kind, blob: ps(PROTECT, value)} : kind === 'dpapi-machine' ? {v: 1, backend: kind, blob: ps(MACHINE(PROTECT), value)} : {v: 1, backend: kind, value}
  mkdirSync(paths.credentials, {recursive: true, mode: 0o700})
  // tmp + rename: a concurrent reader sees the old file or the whole new one, never a partial write
  const f = file(paths, name), tmp = f + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp'
  try {
    if (kind === 'dpapi-machine') { writeFileSync(tmp, ''); restrict(tmp) }
    writeFileSync(tmp, JSON.stringify(record), {mode: 0o600}); renameSync(tmp, f)
  } catch (e) { rmSync(tmp, {force: true}); throw e }
}
const found = t => {
  const value = t.error || t.status !== 0 ? '' : String(t.stdout ?? '').replace(/\r?\n$/, '')
  if (!value) throw noStore('secret-tool lookup failed')
  return value
}
// Null means there is no usable record: no such key is configured. A record that yields nothing is an error, never an empty key.
// `dpapi` and `lookup` run the credential store: blocking for readSecret, promising for readSecretAsync.
function reading(paths, name, dpapi, lookup) {
  const f = file(paths, name)
  if (!existsSync(f)) return null
  let r
  try { r = JSON.parse(readFileSync(f, 'utf8')) } catch { return null }   // partial or damaged file: treated as absent, never an uncoded SyntaxError
  if (!r || typeof r !== 'object') return null
  if (r.backend === 'dpapi') return dpapi(UNPROTECT, r.blob)
  if (r.backend === 'dpapi-machine') return dpapi(MACHINE(UNPROTECT), r.blob)
  if (r.backend === 'file') { if (typeof r.value !== 'string' || !r.value) throw Error('empty secret record'); return r.value }
  if (r.backend === 'secret-tool') return lookup(['lookup', ...attrs(name)])
  throw Error('unknown secret backend')
}
export const readSecret = (paths, name) => reading(paths, name, ps, args => found(tool(args, '')))
// One unlock at a time for a secret: callers that arrive while it runs share its answer. Nothing is kept once it ends.
const unlocking = new Map()
export function readSecretAsync(paths, name) {
  const f = file(paths, name)
  let p = unlocking.get(f)
  if (!p) {
    p = (async () => reading(paths, name, psAsync, async args => found(await toolAsync(args, ''))))()
    const done = () => unlocking.delete(f)
    unlocking.set(f, p); p.then(done, done)
  }
  return p
}
export const hasSecret = (paths, name) => existsSync(file(paths, name))
export function removeSecret(paths, name) {
  let r = null
  try { r = JSON.parse(readFileSync(file(paths, name), 'utf8')) } catch {}
  if (r?.backend === 'secret-tool') tool(['clear', ...attrs(name)], '')
  rmSync(file(paths, name), {force: true})
}
