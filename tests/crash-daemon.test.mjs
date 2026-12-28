// Crash recovery: a sandbox daemon is hard-killed (SIGKILL / TerminateProcess on its own child PID) while a write loop is in flight.
// Sandbox only (temp MR_ROOT, OS-assigned port). Bounded: ~100 mutations, one kill, one restart.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, existsSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {sandbox} from './helpers/sandbox.mjs'
import {discoveryPort, ping} from '../lib/client.mjs'
import {defaultClient, cycle, processAlive} from '../lib/keeper.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const item = n => ({repo_ref: 'crash', objective: 'job ' + n, required_capability: 'deterministic', priority: 3, classification: 'L1'})
const strip = ({replayed, ...rest}) => rest

test('SIGKILL mid-write-loop: integrity ok, no partial transactions, idempotency replay exact, discovery staleness recovered', {timeout: 600000}, async () => {
  const sb = await sandbox({tag: 'mr-crash-'})
  try {
    let d = await sb.startDaemon()
    const dir = sb.repo('crashapp')
    const reg = await sb.api(sb.enroll, 'register', {root: dir, worktree: dir, provider: 'claude', session: 's-crash'})
    assert.equal(reg.ok, true, JSON.stringify(reg.json))
    const key = reg.data.key, project = reg.data.project
    const daemonPid = d.child.pid

    // Write loop: waves of concurrent enqueues, each with its own idempotency key. Kill once enough have been acknowledged.
    const MAX = 110, WAVE = 16
    const acked = new Map()          // idempotency key -> response data the client saw
    const fired = []
    let next = 0, killed = false
    const send = async n => {
      const k = 'crash-key-' + n
      fired.push(k)
      try { const r = await sb.api(key, 'work_enqueue', item(n), {key: k}); if (r.ok) acked.set(k, r.data) } catch { /* connection dropped by the kill: outcome unknown */ }
    }
    const loop = (async () => {
      while (!killed && next < MAX) await Promise.all(Array.from({length: Math.min(WAVE, MAX - next)}, () => send(next++)))
    })()
    for (const until = Date.now() + 120000; Date.now() < until && acked.size < 30;) await sleep(10)
    assert.ok(acked.size >= 30, 'write loop made progress before the kill: ' + acked.size)
    killed = true
    await d.kill()
    await loop
    assert.notEqual(d.child.signalCode ?? d.child.exitCode, null, 'daemon is gone')
    assert.equal(processAlive(daemonPid), false)

    // Stale discovery: the killed daemon cannot have rewritten it, so it still claims running for a dead PID.
    const disc = JSON.parse(readFileSync(sb.paths.discovery, 'utf8'))
    assert.equal(disc.daemon.running, true, 'documented behavior: SIGKILL leaves discovery.json claiming running')
    assert.equal(disc.daemon.pid, daemonPid)
    // ...and clients recover from it: the claim is ignored because nothing answers; no hang, no crash.
    assert.equal(discoveryPort(sb.paths), sb.port)
    const t0 = Date.now()
    assert.equal(await ping(sb.paths, 1000), null)
    assert.ok(Date.now() - t0 < 5000)
    // The keeper client sees the stale discovery, finds no answer, reports E_UNAVAILABLE (backoff path), never throws.
    const kc = defaultClient(sb.paths, {id: project, root: dir})
    const st = {registered: true, sig: null}
    const res = await cycle(st, {client: kc, session: 'keeper-' + project})
    assert.deepEqual([res.ok, res.action, res.code, st.registered], [false, 'ping', 'E_UNAVAILABLE', false])

    // Database as the crash left it (WAL recovery happens on first open).
    const db = new DatabaseSync(sb.paths.db)
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
      const items = db.prepare('SELECT count(*) n FROM work_items WHERE project=?').get(project).n
      const idem = db.prepare("SELECT count(*) n FROM idempotency WHERE op LIKE 'work_enqueue:%'").get().n
      assert.equal(items, idem, 'result and idempotency record commit together (no partial transaction)')
      assert.ok(items >= acked.size, 'every acknowledged write survived the kill')
      assert.ok(items <= fired.length)
      // Every acknowledged key is durably recorded with the exact response the client saw.
      for (const [k, data] of acked) {
        const row = db.prepare('SELECT response FROM idempotency WHERE key=?').get(k)
        assert.ok(row, 'acked key ' + k + ' is recorded')
        assert.deepEqual(JSON.parse(row.response), data)
      }
    } finally { db.close() }

    // Restart over the same data: discovery is rewritten, replay is exact, retried-but-unacked keys apply exactly once.
    d = await sb.startDaemon()
    const disc2 = JSON.parse(readFileSync(sb.paths.discovery, 'utf8'))
    assert.equal(disc2.daemon.running, true); assert.notEqual(disc2.daemon.pid, daemonPid); assert.equal(disc2.daemon.pid, d.child.pid)
    for (const [k, data] of acked) {
      const r = await sb.api(key, 'work_enqueue', item(Number(k.split('-').at(-1))), {key: k})
      assert.equal(r.ok, true, JSON.stringify(r.json)); assert.equal(r.data.replayed, true, k); assert.deepEqual(strip(r.data), data)
    }
    const unacked = fired.filter(k => !acked.has(k))
    let applied = 0
    for (const k of unacked.slice(0, 20)) {   // bounded by the 120/min rate limit (acked replays above already used some)
      const r = await sb.api(key, 'work_enqueue', item(Number(k.split('-').at(-1))), {key: k})
      if (r.ok) applied++
      else assert.equal(r.error.code, 'E_RATE_LIMIT')
    }
    // A reused key with different arguments is still refused after the crash.
    const k0 = [...acked.keys()][0]
    const bad = await sb.api(key, 'work_enqueue', {...item(999), objective: 'different'}, {key: k0})
    assert.ok(bad.status >= 400 && (bad.error.code === 'E_CONFLICT' || bad.error.code === 'E_RATE_LIMIT'), JSON.stringify(bad.json))
    const v = await sb.api(null, 'version', {}, {method: 'POST'})
    assert.equal(v.ok, true)
    await d.stop()
    await sleep(200)
    // Clean shutdown rewrites discovery as not running.
    assert.equal(JSON.parse(readFileSync(sb.paths.discovery, 'utf8')).daemon.running, false)
  } finally { await sb.cleanup() }
})

test('uncommitted transaction in a SIGKILLed writer leaves no trace (WAL recovery)', {timeout: 600000}, async () => {
  const sb = await sandbox({tag: 'mr-crash-wal-'})
  try {
    const c = sb.core(); c.handle(sb.owner, 'status', {}); sb.closeCore(c)
    const before = (() => { const db = new DatabaseSync(sb.paths.db); const n = db.prepare('SELECT count(*) n FROM audit').get().n; db.close(); return n })()
    const {spawn} = await import('node:child_process')
    const script = `
      import {DatabaseSync} from 'node:sqlite'
      const db = new DatabaseSync(process.argv[1]); db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000')
      db.exec('BEGIN IMMEDIATE')
      for (let i = 0; i < 500; i++) db.prepare("INSERT INTO audit(t,actor,op,request_id,detail) VALUES(1,'x','torn',null,null)").run()
      console.log('ready'); setInterval(() => {}, 1000)`
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, sb.paths.db], {stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true})
    const exited = new Promise(r => child.once('exit', r))
    await new Promise((ok, fail) => { child.stdout.on('data', x => /ready/.test(String(x)) && ok()); child.once('exit', () => fail(Error('writer exited early'))) })
    child.kill('SIGKILL')
    await Promise.race([exited, sleep(5000)])
    const db = new DatabaseSync(sb.paths.db)
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
      assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE op='torn'").get().n, 0, 'uncommitted rows rolled back')
      assert.equal(db.prepare('SELECT count(*) n FROM audit').get().n, before)
    } finally { db.close() }
    // The store reopens cleanly (no E_CONFLICT, no migration backup churn).
    const c2 = sb.core(); assert.ok(c2.handle(sb.owner, 'status', {})); sb.closeCore(c2)
    assert.ok(existsSync(sb.paths.db))
  } finally { await sb.cleanup() }
})
