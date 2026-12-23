// Authentication material, stored apart from operational data.
// Windows: DPAPI (CurrentUser scope) via Windows PowerShell; the secret travels over stdin, never argv.
// The plain 'file' backend exists only for sandboxes (MR_ROOT) and non-Windows hosts.
import {execFileSync} from 'node:child_process'
import {mkdirSync, readFileSync, writeFileSync, existsSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {createHash, randomBytes} from 'node:crypto'

const encoded = s => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(s, 'utf16le').toString('base64')]
const head = `Add-Type -AssemblyName System.Security;$i=[Console]::In.ReadToEnd().Trim();`
const PROTECT = head + `$b=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($i),$null,'CurrentUser');[Console]::Out.Write([Convert]::ToBase64String($b))`
const UNPROTECT = head + `$b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($i),$null,'CurrentUser');[Console]::Out.Write([Text.Encoding]::UTF8.GetString($b))`
const ps = (script, input) => execFileSync('powershell.exe', encoded(script),
  {input, encoding: 'utf8', windowsHide: true, timeout: 20000, stdio: ['pipe', 'pipe', 'ignore']}).trim()

export const newToken = () => randomBytes(32).toString('hex')
export const hashToken = t => createHash('sha256').update(String(t)).digest('hex')

export function backend(paths) {
  if (process.platform === 'win32' && process.env.MR_SECRET_BACKEND !== 'file') return 'dpapi'
  if (process.platform === 'win32' && !paths.sandbox) throw Error('file secret backend is only allowed in sandboxes')
  return 'file'
}
const file = (paths, name) => join(paths.credentials, name.replace(/[^a-z0-9_-]/gi, '_') + '.secret')

export function writeSecret(paths, name, value) {
  mkdirSync(paths.credentials, {recursive: true, mode: 0o700})
  const kind = backend(paths)
  const record = kind === 'dpapi' ? {v: 1, backend: kind, blob: ps(PROTECT, value)} : {v: 1, backend: kind, value}
  writeFileSync(file(paths, name), JSON.stringify(record), {mode: 0o600})
}
export function readSecret(paths, name) {
  const f = file(paths, name)
  if (!existsSync(f)) return null
  const r = JSON.parse(readFileSync(f, 'utf8'))
  if (r.backend === 'dpapi') return ps(UNPROTECT, r.blob)
  if (r.backend === 'file') return r.value
  throw Error('unknown secret backend')
}
export const hasSecret = (paths, name) => existsSync(file(paths, name))
export const removeSecret = (paths, name) => rmSync(file(paths, name), {force: true})
