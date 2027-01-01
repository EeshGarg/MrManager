// Which commit a member runs, and `mr fed sync`: bring this checkout and this member to a signed release of the shared branch.
// Needs no ledger rule: a member that updates holds one ordinary leased task of a kind that nobody executes. See docs/FEDERATION.md.
import {execFile, spawn} from 'node:child_process'
import {closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createHash, randomUUID} from 'node:crypto'
import {promisify} from 'node:util'
import {listSigners, signerOf} from './fedsign.mjs'

const exec = promisify(execFile), sleep = ms => new Promise(r => setTimeout(r, ms))
const fail = (code, m) => { throw Object.assign(Error(m), {code}) }
const shaRe = /^[0-9a-f]{40,64}$/, short = c => c ? c.slice(0, 7) : 'an unknown commit'
export const SHARED = 'rapid-fire/integration/federation', PARTS = ['lib', 'mr.mjs', 'council.mjs', 'package.json']   // PARTS: what an installed member consists of
export const LOCK = 'member_update'
const LOCK_TTL = 900000, HOLD_MS = 600000
const gitIn = dir => async (...a) => (await exec('git', ['-C', dir, ...a], {windowsHide: true, timeout: 120000, maxBuffer: 32 * 2 ** 20, env: {...process.env, GIT_TERMINAL_PROMPT: '0'}})).stdout.trim()

// ---- which commit ----
const buildFile = dir => join(dir, 'build.json')
// Unknown stays null: a copy without git, or an older installation, never gets a guessed commit.
export function readBuild(dir) {
  try { const b = JSON.parse(readFileSync(buildFile(dir), 'utf8')); return {commit: shaRe.test(b.commit) ? b.commit : null, dirty: typeof b.dirty === 'boolean' ? b.dirty : null, installed_at: b.installed_at ?? null} } catch { return {commit: null, dirty: null, installed_at: null} }
}
// What differs from the commit, whatever the user's git settings hide. In the installed parts also ignored files (they are copied too) and files that git was
// told not to compare (skip-worktree, assume-unchanged): those cannot be confirmed.
const names = text => text.split('\n').filter(Boolean).map(l => l.replace(/^\s*\S{1,2}\s+/, ''))   // without the state letters
const partsChanged = async git => [...names(await git('status', '--porcelain', '--untracked-files=all', '--ignored', '--', ...PARTS)), ...names((await git('ls-files', '-v', '--', ...PARTS)).split('\n').filter(l => /^(S|[a-z]) /.test(l)).join('\n'))]
const changedFiles = async git => [...new Set([...names(await git('status', '--porcelain', '--untracked-files=all')), ...await partsChanged(git)])]
const few = list => list.slice(0, 5).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '')
// The commit of the files about to be installed. `dirty`: the installed files are not exactly those of the commit.
export async function buildOf(source) {
  const git = gitIn(source)
  try {
    if (await git('rev-parse', '--show-prefix') === '') return {commit: await git('rev-parse', 'HEAD'), dirty: (await partsChanged(git)).length > 0}
  } catch {}
  // Installed again from an installed copy. Its note counts only while its files are the ones it was written for: someone may have changed or replaced them since.
  const {commit, dirty} = readBuild(source); let files = null; try { files = JSON.parse(readFileSync(buildFile(source), 'utf8')).files } catch {}
  return files && files === filesHash(source) ? {commit, dirty} : {commit: null, dirty: null}
}
// Names and contents of everything a member consists of.
function filesHash(dir) {
  const h = createHash('sha256'), add = f => {
    const s = statSync(join(dir, f), {throwIfNoEntry: false}); if (!s) return
    if (s.isDirectory()) { for (const n of readdirSync(join(dir, f)).sort()) add(f + '/' + n); return }
    const b = readFileSync(join(dir, f)); h.update(JSON.stringify([f, b.length])); h.update(b)
  }
  for (const f of PARTS) add(f)
  return h.digest('hex')
}
export const writeBuild = (dir, b) => writeFileSync(buildFile(dir), JSON.stringify({...b, files: filesHash(dir), installed_at: new Date().toISOString()}) + '\n')
// Members say what they run in their node record. Null while all say the same, or while none can say.
export function versionWarning(st) {
  const said = [...st.members.voters, ...st.members.learners].filter(id => st.nodes[id]).sort().map(id => { const n = st.nodes[id]; return {id, text: !shaRe.test(n.commit ?? '') ? 'commit unknown' : String(n.commit).slice(0, 7) + (n.dirty === true ? ' with local changes' : n.dirty === false ? '' : ' (local changes unknown)')} })
  return new Set(said.map(x => x.text)).size > 1 ? 'members run different code: ' + said.map(x => x.id + ' ' + x.text).join(', ') : null
}

// ---- mr fed sync ----
const tagRe = /^fed-v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const newestFirst = (a, b) => { const x = a.match(tagRe), y = b.match(tagRe); return y[1] - x[1] || y[2] - x[2] || y[3] - x[3] }
// Compares; changes only origin/<shared branch> and the fed-v* tags of the checkout, never its files or its branch.
// signers: the file with this member's own list of release signers.
export async function compare(source, running, signers) {
  const git = gitIn(source), yes = (...a) => git(...a).then(() => true, e => { if (e.code === 1) return false; throw e }), inside = (a, b) => yes('merge-base', '--is-ancestor', a, b)
  if (await git('rev-parse', '--show-prefix').catch(() => null) !== '') fail('E_INVALID', 'run mr fed sync from a git checkout of this repository, not from the installed copy')
  const head = await git('rev-parse', 'HEAD'), branch = await git('symbolic-ref', '-q', '--short', 'HEAD').catch(() => null), changes = await changedFiles(git), dirty = changes.length > 0
  const refs = new Map((await git('ls-remote', 'origin', 'refs/heads/' + SHARED, 'refs/tags/fed-v*')).split('\n').filter(Boolean).map(l => l.split('\t').reverse())), tip = refs.get('refs/heads/' + SHARED)
  if (!tip) fail('E_NOT_FOUND', 'the remote has no branch ' + SHARED)
  // No force for tags: git refuses a release tag that was moved after this checkout saw it.
  try { await git('fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${SHARED}:refs/remotes/origin/${SHARED}`, 'refs/tags/fed-v*:refs/tags/fed-v*') }
  catch (e) { fail('E_CONFLICT', 'the download was refused (a release tag that was moved is never accepted): ' + String(e.stderr || e.message).trim().slice(0, 300)) }
  // The remote's list decides: a tag that exists only here releases nothing.
  let release = null; const ignored = [], allowed = signers ? listSigners(signers).length : 0
  for (const tag of [...refs.keys()].filter(r => r.startsWith('refs/tags/')).map(r => r.slice(10)).filter(t => tagRe.test(t)).sort(newestFirst)) {
    if (!allowed) { ignored.push(tag + ': not checked, no signer is allowed'); continue }
    // Read from this checkout's own copy of the tag, which must be the one the remote names: only the signed object says which commit it means.
    const [type, object, name, ...signature] = (await git('for-each-ref', '--format=%(objecttype)%0a%(objectname)%0a%(tag)%0a%(contents:signature)', 'refs/tags/' + tag)).split('\n')
    // The name inside is signed too: an older signed tag put under a higher name is refused.
    const by = type === 'tag' && object === refs.get('refs/tags/' + tag) && name === tag ? await signerOf(source, object, signature.join('\n'), signers) : null
    if (!by) { ignored.push(tag + ': not signed by an allowed signer'); continue }
    const commit = await git('rev-parse', '--verify', object + '^{commit}').catch(() => null)
    if (!commit || !await inside(commit, tip)) { ignored.push(tag + ': not on the shared branch'); continue }
    release = {tag, commit, signed_by: by}; break
  }
  const blocked = [], no = (code, why) => blocked.push({code, why})
  // Without a list nothing is a release: there is no weaker check to fall back to.
  if (!allowed) no('E_NO_SIGNER', 'this machine allows no release signer yet: mr fed signer add <name> <public SSH key>')
  if (dirty) no('E_CONFLICT', 'this checkout has local changes, or installed files that git ignores or was told not to compare: ' + few(changes))
  if (branch !== null && branch !== SHARED) no('E_CONFLICT', `this checkout is on ${branch}, not on ${SHARED}`)
  const forward = release !== null && await inside(head, release.commit)
  if (!forward) {
    if (!await inside(head, tip)) no('E_CONFLICT', 'not a fast-forward: this checkout has commits that are not on the shared branch')
    else if (!release) { if (allowed) no('E_NOT_FOUND', `the shared branch has no release tag (fed-vX.Y.Z) signed by an allowed signer; its newest commit ${short(tip)} is untagged`) }
    else no('E_CONFLICT', `this checkout is newer than the newest release ${release.tag}; the commits after it are untagged and are not installed`)
  } else if (!running.commit) no('E_CONFLICT', 'the commit of the running member is unknown, so it cannot be checked that the release is a fast-forward of it: install once with node mr.mjs fed install from a checkout of the version it should run')
  else if (!await inside(running.commit, release.commit).catch(() => false)) no('E_CONFLICT', `not a fast-forward: the running member has ${short(running.commit)}, which is not part of ${release.tag}`)
  const current = forward && running.commit === release.commit && running.dirty === false
  return {checkout: {branch, commit: head, dirty}, shared: {branch: SHARED, commit: tip}, release, running: {commit: running.commit ?? null, dirty: running.dirty ?? null}, up_to_date: current && head === release.commit && !dirty, install: !current, ...(ignored.length ? {ignored: ignored.slice(0, 5)} : {}), blocked}
}
// Any member can take the lock and keep it, so the way to free it is part of the message.
const heldBy = x => `${x.node ?? x.submitted_by ?? 'another member'} ${x.state === 'queued' ? 'has asked for the update lock' : 'is updating'} (task ${x.id}). If it is not, the owner of the scheduler can free the lock there: mr fed cancel ${x.id}`
// Reasons in the cluster not to update this member now.
export function clusterBlocks(s, tasks) {
  const out = [], no = (code, why) => out.push({code, why}), held = tasks.find(x => x.key === LOCK && ['queued', 'claimed'].includes(x.state)), q = s.quorum, voter = s.members.voters.includes(s.id)
  if (!('commit' in s)) no('E_UNSUPPORTED', 'the running member is too old for sync: install this version once with mr fed install')
  if (s.running.length) no('E_BUSY', 'work is running on this machine')
  if (!s.scheduling || q.voters_connected < q.need) no('E_NO_QUORUM', 'the cluster has no quorum')
  else if (voter && s.members.voters.length >= 3 && q.voters_connected - 1 < q.need) no('E_NO_QUORUM', 'too few other voters are linked to this machine: restarting it could stop the scheduler')
  if (held) out.push({code: 'E_BUSY', why: heldBy(held), lock: true})
  return out
}
// One update at a time in the whole cluster. The ledger allows one live task per key and gives it to one claimer, with a lease that ends by itself.
export async function lock(propose) {
  const r = await propose({op: 'submit', task: {id: `${LOCK}-${randomUUID()}`, kind: LOCK, key: LOCK, cls: 'L1', priority: 0, max_attempts: 1, need: {mem_mib: 0, cpus: 0}, params: {}}})
  if (!r?.ok) fail(r?.code ?? 'E_UNAVAILABLE', r?.detail ?? 'the scheduler refused the update lock')
  const c = await propose({op: 'claim', offer: {kinds: [LOCK], max_class: 'L1', mem_mib: 0, cpus: 0}, ttl: LOCK_TTL})
  if (!c?.task) fail('E_BUSY', heldBy({id: r.id}))
  return ok => propose({op: 'finish', task: c.task.id, fence: c.task.fence, success: ok, result: {}})
}
// The new version installs itself. Its member and supervisor outlive it and may hold the pipe open: only its own exit counts.
export const installFrom = source => new Promise((ok, no) => {
  const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(source, 'mr.mjs'), 'fed', 'install', '--keep-autostart'], {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: {...process.env, MRFED_SYNC: '1'}}), t = setTimeout(() => c.kill('SIGKILL'), 180000)
  let text = ''
  for (const s of [c.stdout, c.stderr]) s.on('data', d => { text = (text + d).slice(-500) })
  const end = why => { clearTimeout(t); setTimeout(() => { c.stdout.destroy(); c.stderr.destroy(); why === 0 ? ok() : no(Error(`install ended with ${why}: ${text.trim()}`)) }, 200) }
  c.once('error', e => end(e.code)); c.once('exit', (code, signal) => end(code ?? signal))
})
// The update counts only when the member itself says that it runs the release and it reaches the scheduler: true. False: one and the same process has run the
// release for `aloneMs` without a scheduler, which can be the fault of machines that are off. ctl.stop and ctl.failed end the wait.
async function proved({local, app, commit, ms, ctl = {}, aloneMs = Infinity}) {
  const until = Date.now() + ms
  for (let why = 'the member does not answer', runs = null; ; await sleep(1000)) {
    let pid = null
    try {
      const r = await local({type: 'ping'}, 3000)
      if (r.commit !== commit || r.dirty !== false || r.installed_at !== readBuild(app).installed_at) why = `the member runs ${short(r.commit)}, not ${short(commit)}`
      else {
        const s = await local({type: 'status'}, 3000); if (s.scheduling) return true
        pid = s.pid ?? 0; why = 'the member runs the release but does not reach the scheduler'
      }
    } catch {}
    if (pid === null) runs = null; else if (runs?.pid !== pid) runs = {pid, since: Date.now()}
    if (ctl.failed || ctl.stop) throw Error(ctl.failed ?? why)
    if (runs && Date.now() - runs.since >= aloneMs) return false
    if (Date.now() > until) throw Error(why)
  }
}
const checkoutBack = async (source, commit, before) => { const git = gitIn(source); if (before !== commit && await git('rev-parse', 'HEAD') === commit) await git('reset', '--keep', '--quiet', before) }

// ---- an update that was cut off ----
// The record is written before the first change and removed when the update is proved or taken back. Whoever changes the installed version holds one lock of this
// machine for the whole time: an open exclusive transaction of SQLite on a file of its own, which stays empty. The system ends it with the process. A lock file
// or a process number would have to be judged by its age, which goes wrong after a crash, a sleeping computer or a changed clock, and a rename is not exclusive on Windows.
const lockFile = file => file + '.lock'
export function updateLock(file) {
  mkdirSync(dirname(file), {recursive: true})
  const db = new DatabaseSync(lockFile(file), {timeout: 1000})   // a reader that only looks is gone in a moment
  try { db.exec('BEGIN EXCLUSIVE') } catch (e) { db.close(); if (e.errcode === 5) return null; throw e }
  return () => { if (db.isOpen) db.close() }
}
function locked(file) {
  if (!existsSync(lockFile(file))) return false
  let db; try { db = new DatabaseSync(lockFile(file), {readOnly: true, timeout: 0}); db.prepare('SELECT count(*) FROM sqlite_master').get(); return false } catch (e) { return e.errcode === 5 } finally { db?.close() }
}
export function pendingUpdate(file) {
  try { return {...JSON.parse(readFileSync(file, 'utf8')), live: locked(file)} } catch { return null }
}
function note(file, p) {
  const fd = openSync(file + '.tmp', 'w'); try { writeFileSync(fd, JSON.stringify(p)); fsyncSync(fd) } finally { closeSync(fd) }   // it must outlast a power cut
  renameSync(file + '.tmp', file)
}
// Finishes the update when the release is in place and runs; otherwise goes back. Null: nothing to do, somebody is at it, or it was given up.
// begin: start the installed member. busy: files are being replaced right now. held: the caller has the lock already. ctl: rolling is set before going back;
// stop gives up and leaves the record; failed says that the release does not work.
export async function recover({file, app, local, restore, begin, busy = () => false, verifyMs = 90000, ctl = {}, held = false}) {
  if (!existsSync(file)) return null
  const free = held ? () => {} : updateLock(file); if (!free) return null
  try {
    const p = pendingUpdate(file); if (!p) return null   // settled while this one waited for the lock
    const over = r => { rmSync(file, {force: true}); return r }
    while (busy() && !ctl.stop) await sleep(500)   // the installer that sync started may still be at work
    let why = 'it was cut off before the release was in place'
    if (existsSync(join(app, 'mr.mjs')) && readBuild(app).installed_at !== p.previous.installed_at) {
      try {
        await begin(); const scheduler = await proved({local, app, commit: p.commit, ms: verifyMs, ctl, aloneMs: Math.min(30000, verifyMs)})
        return over({recovered: 'finished', release: p.release, commit: p.commit, ...(scheduler ? {} : {no_scheduler: 'the release runs, but this member reaches no scheduler: see mr fed doctor'})})
      } catch (e) { why = String(e.message).slice(0, 300) }
    }
    if (ctl.stop) return null
    ctl.rolling = true
    try { await restore(p.previous.installed_at) } catch (e) {
      if (!e.no_previous) throw e
      return over({recovered: 'not_possible', release: p.release, why: why + '; ' + e.message})   // nothing is left to go back to: the record must not stop later updates
    }
    await local({type: 'hold', ms: 0}, 3000).catch(() => {})
    const left = await checkoutBack(p.source, p.commit, p.checkout).then(() => null, e => String(e.message).slice(0, 300))
    return over({recovered: 'rolled_back', release: p.release, commit: p.previous.commit, why, ...(left ? {checkout_not_reset: left} : {})})
  } finally { free() }
}
const refuse = b => fail(b[0].code, 'not updated: ' + b.map(x => x.why).join('; '))
// local(message): the member on this machine. app: its installed folder. restore(installed_at): start the version installed then, after putting it back if it was replaced.
// pending: the file that remembers an unfinished update. The caller holds its lock (updateLock) from before the comparison to the end.
export async function sync({source, app, signers, pending = null, local, restore, apply = false, install = () => installFrom(source), verifyMs = 90000}) {
  const git = gitIn(source), cluster = async () => clusterBlocks(await local({type: 'status'}), await local({type: 'tasks'}))
  const running = async () => { const {commit = null, dirty = null, installed_at = null} = await local({type: 'ping'}, 3000); return {commit, dirty, installed_at} }
  const plan = await compare(source, await running(), signers), {install: needed, ...shown} = plan
  if (plan.up_to_date) return {...shown, blocked: [], applied: false}
  const blocked = [...plan.blocked, ...(needed ? await cluster() : [])]
  if (!apply) return {...shown, blocked, applied: false, note: blocked.length ? 'cannot be applied now' : 'dry run: add --apply to update'}
  if (blocked.length) refuse(blocked)
  const {commit, tag} = plan.release, before = plan.checkout.commit
  const forward = async () => {
    const changes = await changedFiles(git)
    if (await git('rev-parse', 'HEAD') !== before || changes.length) fail('E_CONFLICT', 'not updated: this checkout changed in the meantime' + (changes.length ? ': ' + few(changes) : ''))
    if (before !== commit) await git('merge', '--ff-only', '--quiet', commit)
  }
  if (!needed) { await forward(); return {applied: true, release: tag, commit, installed: false} }   // the member already runs it
  if (!existsSync(join(app, 'mr.mjs'))) fail('E_NOT_FOUND', 'not updated: this member is not installed (mr fed install), so there would be nothing to go back to')
  const propose = cmd => local({type: 'propose', cmd}), unlock = await lock(propose)
  let done = false, touched = false
  try {
    const h = await local({type: 'hold', ms: HOLD_MS})   // no new work starts from here on
    const late = (await cluster()).filter(b => !b.lock)
    if (h.busy && !late.some(b => b.code === 'E_BUSY')) late.push({code: 'E_BUSY', why: 'work is running on this machine'})
    if (late.length) refuse(late)
    const old = readBuild(app)
    if (pending) note(pending, {release: tag, commit, previous: {commit: old.commit, installed_at: old.installed_at}, source, checkout: before})
    const settled = () => { if (pending) rmSync(pending, {force: true}) }
    try { await forward() } catch (e) { settled(); throw e }
    touched = true
    try {
      await install()
      await proved({local, app, commit, ms: verifyMs})
      done = true; settled()
      return {applied: true, release: tag, commit, previous: old.commit, installed: true}
    } catch (e) {
      const bad = []
      try { await restore(old.installed_at); const r = await running(); if (r.installed_at !== old.installed_at) bad.push('the previous version does not run') } catch (x) { bad.push('the previous version was not restored: ' + x.message) }
      try { await checkoutBack(source, commit, before) } catch (x) { bad.push('the checkout stays at the new commit: ' + x.message) }
      const m = String(e.message).slice(0, 500)
      if (bad.length) fail('E_INTERNAL', `the update to ${tag} failed (${m}) and needs attention: ${bad.join('; ')}`)   // the record stays: the next start tries again
      settled()
      fail('E_ROLLED_BACK', `the update to ${tag} failed (${m}). The previous version ${short(old.commit)} runs again`)
    }
  } finally {
    if (!touched || !done) await local({type: 'hold', ms: 0}).catch(() => {})
    await unlock(done).catch(() => {})   // without a scheduler the lease ends by itself
  }
}
