// Cross-process lock serialising install / upgrade / repair / rollback / uninstall on one install root.
// Why: copyVersion() removes and rebuilds the version folder and pointCurrent() removes and recreates `current`; two processes
// doing that at once delete each other's files mid-copy (ENOENT/ENOTEMPTY/EEXIST) and can both fail.
// Acquisition is an exclusive create (flag 'wx': atomic on POSIX and Windows). Waiters poll; a lock whose holder is gone is taken over.
import {openSync, closeSync, writeSync, readFileSync, rmSync, statSync, mkdirSync} from 'node:fs'
import {dirname} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

export const LOCK_WAIT_MS = 60000, LOCK_STALE_MS = 10 * 60000

// Pure: what to do about an existing lock. holder = {pid, at} parsed from the file (or null when unreadable/empty),
// ageMs = file age by mtime, alive = pid liveness probe. A brand-new unreadable file is a creator between open and write: wait.
export function lockDecision({holder, ageMs, alive, staleMs = LOCK_STALE_MS}) {
  if (!holder || !Number.isInteger(holder.pid)) return ageMs > 5000 ? 'steal' : 'wait'
  if (!alive(holder.pid)) return 'steal'
  return ageMs > staleMs ? 'steal' : 'wait'
}
const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const readHolder = f => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }

export async function withInstallLock(file, fn, {waitMs = LOCK_WAIT_MS, pollMs = 50} = {}) {
  mkdirSync(dirname(file), {recursive: true})
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const fd = openSync(file, 'wx')
      try { writeSync(fd, JSON.stringify({pid: process.pid, at: new Date().toISOString()})) } finally { closeSync(fd) }
      break
    } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e   // EPERM/EACCES: Windows while the file is being deleted
      let ageMs = 0
      try { ageMs = Date.now() - statSync(file).mtimeMs } catch { continue }          // vanished: retry at once
      if (lockDecision({holder: readHolder(file), ageMs, alive}) === 'steal') { try { rmSync(file, {force: true}) } catch {} ; continue }
      if (Date.now() > deadline) throw Object.assign(new Error(`another install/upgrade is running (lock ${file} held by pid ${readHolder(file)?.pid ?? 'unknown'}); gave up after ${waitMs} ms`), {code: 'E_INSTALL_BUSY'})
      await sleep(pollMs)
    }
  }
  try { return await fn() } finally { try { rmSync(file, {force: true}) } catch {} }
}
