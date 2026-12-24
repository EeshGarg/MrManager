// POSIX (Linux) per-user install pieces: a ~/.local/bin shim and a systemd --user unit file.
// The unit is GENERATED, never enabled or started here: enabling is an explicit user step (`systemctl --user enable --now`).
import {mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, lstatSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'

// systemd ExecStart splits on whitespace and expands %, $; quote each word and escape those.
export const sdQuote = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$') + '"'
export const shq = s => "'" + String(s).replace(/'/g, `'\\''`) + "'"

export const shimText = (node, entry) => `#!/bin/sh\nexec ${shq(node)} --disable-warning=ExperimentalWarning ${shq(entry)} "$@"\n`

// Shim that locates the entry relative to itself (bin/../current/mr.mjs): used by the installer for the app's own bin folder.
// Only the node path is quoted (single quotes, so $ ` \\ " and ' in a path are inert); the entry is the shim's own dirname plus a fixed suffix.
export const relShimText = node => `#!/bin/sh\nexec ${shq(node)} --disable-warning=ExperimentalWarning "$(dirname "$0")/../current/mr.mjs" "$@"\n`

export function daemonUnit({node, entry, description = 'Mr. Manager daemon (per-user)'}) {
  return `[Unit]\nDescription=${description}\n\n[Service]\nType=simple\nExecStart=${sdQuote(node)} --disable-warning=ExperimentalWarning ${sdQuote(entry)} daemon run\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`
}
export function keeperUnit({node, entry, root, description = 'Mr. Manager enrollment keeper (per-user)'}) {
  return `[Unit]\nDescription=${description}\n\n[Service]\nType=simple\nExecStart=${sdQuote(node)} --disable-warning=ExperimentalWarning ${sdQuote(entry)} keeper run --root ${sdQuote(root)}\nRestart=on-failure\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`
}
// Unit name unique per canonical root (case-sensitive filesystem: the root is hashed as is).
export function keeperUnitName(root) {
  const r = String(root).replace(/\/+$/, '') || '/'
  const base = (r.split('/').pop() || 'repo').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || 'repo'
  return `mrmanager-keeper-${base}-${createHash('sha256').update(r).digest('hex').slice(0, 8)}.service`
}

export function writeShim(binHome, node, entry) {
  mkdirSync(binHome, {recursive: true})
  for (const name of ['mr', 'mrmanager']) writeFileSync(join(binHome, name), shimText(node, entry), {mode: 0o755})
}
export function removeShim(binHome) {
  for (const name of ['mr', 'mrmanager']) {
    const f = join(binHome, name)
    try { if (lstatSync(f).isFile() && readFileSync(f, 'utf8').includes('mr.mjs')) rmSync(f, {force: true}) } catch {}   // only our own shim
  }
}
export function writeUnit(unitDir, name, text) {
  mkdirSync(unitDir, {recursive: true})
  const f = join(unitDir, name)
  writeFileSync(f, text, {mode: 0o644})
  return f
}
export const unitExists = (unitDir, name) => existsSync(join(unitDir, name))
export const removeUnit = (unitDir, name) => rmSync(join(unitDir, name), {force: true})
