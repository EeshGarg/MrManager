// Who may sign a release for `mr fed sync`. The list belongs to this machine's owner: it lives in this member's configuration folder and is never read from
// the repository, from git's own settings or from another member. Git and ssh-keygen check the signature. See "Signed releases" in docs/FEDERATION.md.
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {promisify} from 'node:util'

const exec = promisify(execFile), fail = (code, m) => { throw Object.assign(Error(m), {code}) }
const nameRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/   // no '*', '?', '!' or ',': ssh-keygen reads those as patterns
const TYPES = ['ssh-ed25519', 'sk-ssh-ed25519@openssh.com', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'sk-ecdsa-sha2-nistp256@openssh.com']
const lineRe = /^(\S+) namespaces="git" (\S+) (\S+)$/
export const signersFile = paths => join(paths.config, 'federation-signers')   // in the format of git's gpg.ssh.allowedSignersFile

const sshString = (b, at) => { const n = b.readUInt32BE(at); if (at + 4 + n > b.length) throw Error('short'); return b.subarray(at + 4, at + 4 + n) }
// One public key as in a .pub file. Its first field inside must repeat the type, so a damaged or a private key is refused.
function publicKey(text) {
  const [type, data = ''] = String(text ?? '').trim().split(/\s+/), blob = Buffer.from(data, 'base64')
  try { if (TYPES.includes(type) && blob.toString('base64') === data && sshString(blob, 0).toString() === type) return {type, data} } catch {}
  fail('E_INVALID', 'not a public SSH key of type ed25519 or ecdsa (the one line in the .pub file)')
}
const fingerprint = data => 'SHA256:' + createHash('sha256').update(Buffer.from(data, 'base64')).digest('base64').replace(/=+$/, '')
// A line this file did not write (a pattern, another option) allows nobody.
export function listSigners(file) {
  let text; try { text = readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  return text.split(/\r?\n/).flatMap(l => { const [, name, type, data] = l.match(lineRe) ?? []; try { return nameRe.test(name ?? '') ? [{name, ...publicKey(type + ' ' + data)}] : [] } catch { return [] } })
}
export const showSigners = file => listSigners(file).map(s => ({name: s.name, type: s.type, fingerprint: fingerprint(s.data)}))
const save = (file, list) => { mkdirSync(join(file, '..'), {recursive: true}); writeFileSync(file + '.tmp', list.map(s => `${s.name} namespaces="git" ${s.type} ${s.data}\n`).join('')); renameSync(file + '.tmp', file) }
export function addSigner(file, name, text) {
  if (!nameRe.test(name ?? '')) fail('E_INVALID', 'name the signer with letters, digits, dots, dashes or underscores')
  const key = publicKey(text), list = listSigners(file), same = list.find(s => s.name === name || s.data === key.data)
  if (same && !(same.name === name && same.data === key.data)) fail('E_CONFLICT', same.name === name ? `${name} already has another key: remove it first` : `this key is already allowed as ${same.name}`)
  if (!same) save(file, [...list, {name, ...key}])
  return {name, type: key.type, fingerprint: fingerprint(key.data)}
}
export function removeSigner(file, name) {
  const list = listSigners(file), left = list.filter(s => s.name !== name)
  if (left.length === list.length) fail('E_NOT_FOUND', 'no such signer')
  save(file, left); return {removed: name, left: left.length}
}

// The name of the allowed signer of this tag object, or null. `signature`: as git shows it. Only the SSH kind counts: git would check a PGP one against the
// user's own keyring. What the user's or the repository's git settings say about signatures is overridden.
export async function signerOf(dir, object, signature, file) {
  const m = signature.match(/^-----BEGIN SSH SIGNATURE-----\s([A-Za-z0-9+/=\s]+)-----END SSH SIGNATURE-----\s*$/)
  if (!m) return null
  let who
  try { const b = Buffer.from(m[1], 'base64'), key = sshString(b, 10).toString('base64'); who = b.subarray(0, 6).toString() === 'SSHSIG' ? listSigners(file).find(s => s.data === key) : null } catch { return null }
  if (!who) return null
  try { await exec('git', ['-C', dir, '-c', 'gpg.ssh.allowedSignersFile=' + file, '-c', 'gpg.ssh.program=ssh-keygen', '-c', 'gpg.minTrustLevel=fully', 'verify-tag', object], {windowsHide: true, timeout: 60000}); return who.name }
  catch (e) { if (typeof e.code === 'number') return null; throw e }   // no answer is not "badly signed"
}
