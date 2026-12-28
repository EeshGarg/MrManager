// Parent-side helper for the concurrency suites: forks real driver processes (tests/helpers/conc-driver.mjs) and releases them
// together through a start barrier. Only processes forked here are ever signalled, by their own handle.
import {fork} from 'node:child_process'
import {join} from 'node:path'

const DRIVER = join(import.meta.dirname, 'conc-driver.mjs')
// unref: a pending bound must never keep the test process alive after the race settled
const sleep = ms => new Promise(r => setTimeout(r, ms).unref())

// jobs: [{mode, args}]. env: environment for every child (MR_ROOT etc). Resolves with each job's result, in order.
// Every child reports ready, then all are told to go at once; a child that dies or exceeds timeoutMs fails the race.
export async function race(jobs, env, {timeoutMs = 240000} = {}) {
  const kids = jobs.map(j => {
    const child = fork(DRIVER, [], {env, execArgv: ['--disable-warning=ExperimentalWarning'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true})
    let err = ''
    child.stderr.on('data', d => err += d)
    child.stdout.on('data', () => {})
    const k = {child, job: j, err: () => err}
    k.ready = new Promise((ok, fail) => {
      k.result = new Promise((rok, rfail) => {
        child.on('message', m => { if (m.ready) ok(); else if (m.error) rfail(Object.assign(Error('driver ' + j.mode + ' failed: ' + m.error), {})); else rok(m.result) })
        child.once('exit', (code, sig) => { const e = Error(`driver ${j.mode} exited (${code ?? sig}) ${err}`); fail(e); rfail(e) })
      })
      k.result.catch(() => {})
    })
    child.send({mode: j.mode, args: j.args})
    return k
  })
  const cleanup = () => { for (const k of kids) if (k.child.exitCode === null && k.child.signalCode === null) k.child.kill() }
  try {
    await Promise.race([Promise.all(kids.map(k => k.ready)), sleep(timeoutMs).then(() => { throw Error('drivers not ready in time') })])
    for (const k of kids) k.child.send({go: true})
    return await Promise.race([Promise.all(kids.map(k => k.result)), sleep(timeoutMs).then(() => { throw Error('race timed out') })])
  } finally { cleanup() }
}

// Long-lived driver handle for scenarios that need to signal a child mid-run (keeper holder). Resolves {child, ready, result}.
export function spawnDriver(mode, args, env) {
  const child = fork(DRIVER, [], {env, execArgv: ['--disable-warning=ExperimentalWarning'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true})
  const events = []
  let waiters = []
  child.on('message', m => { events.push(m); waiters.forEach(w => w()) })
  child.stderr.on('data', () => {}); child.stdout.on('data', () => {})
  child.send({mode, args})
  const waitFor = async (pred, ms = 120000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const m = events.find(pred)
      if (m) return m
      if (child.exitCode !== null) throw Error('driver exited early')
      await new Promise(r => { waiters.push(r); setTimeout(r, 100) })
    }
    throw Error('driver wait timeout')
  }
  return {child, waitFor, go: () => child.send({go: true}), kill: () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') },
    exited: new Promise(r => child.once('exit', r))}
}

// Tiny deterministic PRNG so every iteration count is reproducible.
export function rng(seed) {
  let a = seed >>> 0
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296 }
}

// Temp MR_ROOT with a migrated database, for suites that drive lib modules directly from several processes.
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolvePaths} from '../../lib/paths.mjs'
import {open} from '../../lib/store.mjs'
export function tmpStore(tag = 'mr-conc-') {
  const root = mkdtempSync(join(tmpdir(), tag))
  mkdirSync(join(root, 'config'), {recursive: true}); mkdirSync(join(root, 'data'), {recursive: true})
  writeFileSync(join(root, 'config', 'paths.json'), JSON.stringify({data: join(root, 'data')}))
  const env = {...process.env, MR_ROOT: root}
  const paths = resolvePaths(env)
  const db = open(paths)
  return {root, env, paths, db, cleanup() { try { db.close() } catch {} try { rmSync(root, {recursive: true, force: true, maxRetries: 8, retryDelay: 250}) } catch {} }}
}
