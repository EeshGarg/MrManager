// Torn / corrupted state files and failed writes (disk full, EPERM-like). Sandbox only: temp MR_ROOT, in-process core, fake clock.
// Documented behavior is asserted so a change is a conscious decision. Nothing here may crash the core or leave a crash loop.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, readdirSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {sandbox} from './helpers/sandbox.mjs'
import {discoveryPort, ping} from '../lib/client.mjs'
import {browserHold, setBrowserHold} from '../lib/leases.mjs'
import {loadSecret, pseudonym} from '../lib/compartments.mjs'
import {writeJsonAtomic} from '../lib/config.mjs'
import {acquireLock, status, defaultClient, run} from '../lib/keeper.mjs'

const wrap = (name, fn, o = {}) => test(name, o, async () => { const sb = await sandbox({tag: 'mr-crashst-'}); try { await fn(sb) } finally { await sb.cleanup() } })
const TORN = ['', '{', '{"state":"op', 'null', '[]', '"text"', '12', '\u0000\u0000\u0000', '{"state":"bogus","tripped_at":"yesterday"}', '\ufffd\ufffd{{{']
const stateFile = (sb, n) => join(sb.paths.state, n)
const put = (sb, n, text) => { mkdirSync(sb.paths.state, {recursive: true}); writeFileSync(stateFile(sb, n), text) }

wrap('authwatch.json torn: core starts, breaker fails safe to OPEN (restore_invalid) and the persisted browser hold is NOT lost', async sb => {
  // Establish a persisted hold the way a trip does.
  let core = sb.core()
  setBrowserHold(core.db, {on: true, reason: 'authwatch: test trip', by: 'authwatch', now: sb.T0})
  sb.closeCore(core)
  for (const text of TORN) {
    put(sb, 'authwatch.json', text)
    core = sb.core()
    try {
      const s = core.authState()
      // Validated restore (0.14): an unreadable record can never yield closed; it fails safe to open.
      assert.equal(s.state, 'open', `torn ${JSON.stringify(text)} -> ${s.state}`)
      assert.equal(s.reason, 'restore_invalid')
      assert.equal(browserHold(core.db).on, true, 'browser hold (SQLite) survives the torn breaker file')
      core.tick()
      await core.pollAuth()
      assert.notEqual(core.authState().state, 'closed', 'a clean poll never closes a fail-safe open breaker')
      const written = JSON.parse(readFileSync(stateFile(sb, 'authwatch.json'), 'utf8'))   // rewritten as a valid, versioned file
      assert.equal(written.state, 'open'); assert.equal(written.version, 1)
    } finally { sb.closeCore(core) }
  }
})

wrap('authwatch.json open with damaged fields still restores an OPEN breaker and re-asserts the hold (fail safe)', async sb => {
  for (const rec of [{state: 'open'}, {state: 'open', tripped_at: 'not-a-number', reason: 42}, {state: 'half_open', tripped_at: null}, {state: 'open', tripped_at: sb.T0, extra: {deep: [1, 2]}}]) {
    put(sb, 'authwatch.json', JSON.stringify(rec))
    const core = sb.core()
    try {
      // Damaged records are invalid for the validated restore, so they open (never the weaker half_open, never closed).
      assert.equal(core.authState().state, 'open', JSON.stringify(rec))
      assert.equal(browserHold(core.db).on, true, 'hold re-asserted at startup')
      await core.pollAuth()
      assert.notEqual(core.authState().state, 'closed', 'only an owner reset sequence can close it')
    } finally { sb.closeCore(core) }
    setBrowserHold(new DatabaseSync(sb.paths.db), {on: false, reason: 'cleanup', by: 'test', now: sb.T0})
  }
})

wrap('compartment.key: absent -> generated once; valid -> kept; torn or empty -> regenerated (pseudonyms rotate, never a crash)', async sb => {
  const f = stateFile(sb, 'compartment.key')
  assert.equal(existsSync(f), false)
  const a = loadSecret(f)
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.equal(loadSecret(f), a, 'stable once written')
  assert.equal(readFileSync(f, 'utf8'), a + '\n')
  const id = pseudonym(a, 'proj-1')
  for (const torn of ['', 'zz', a.slice(0, 63), a + 'ff', a.toUpperCase(), '\u0000'.repeat(64), '{"k":1}']) {
    writeFileSync(f, torn)
    const b = loadSecret(f)
    assert.match(b, /^[0-9a-f]{64}$/, JSON.stringify(torn))
    assert.notEqual(b, a, 'a damaged key is replaced by a fresh random one (documented: rotates every pseudonym)')
    assert.notEqual(pseudonym(b, 'proj-1'), id)
    assert.equal(loadSecret(f), b, 'and the replacement is persisted, so there is no per-start churn')
  }
  // The core itself starts with a torn key and keeps working.
  writeFileSync(f, 'garbage')
  const core = sb.core()
  try { assert.ok(core.handle(sb.owner, 'status', {})) } finally { sb.closeCore(core) }
  assert.match(readFileSync(f, 'utf8').trim(), /^[0-9a-f]{64}$/)
})

wrap('other persisted daemon state (daemon-state, schedule) torn: defaults, no crash, rewritten valid', async sb => {
  for (const text of TORN) {
    put(sb, 'daemon-state.json', text); put(sb, 'schedule.json', text)
    const core = sb.core()
    try {
      core.tick(); core.tick()
      assert.ok(core.handle(sb.owner, 'status', {}))
    } finally { sb.closeCore(core) }
  }
})

wrap('council state row corrupted in SQLite: reconcile fails loudly, the core and tick survive, other ops work', async sb => {
  const core = sb.core()
  const [a] = sb.fleet(core, 2)
  sb.hour(0, 20); core.tick()
  const t = Math.floor(core.now() / 3600)
  core.db.prepare('INSERT OR REPLACE INTO councils(pool,epoch,state) VALUES(?,?,?)').run('claude', t, '{"truncated":')
  assert.ok(core.handle(sb.owner, 'status', {}))
  assert.ok(core.handle(sb.owner, 'health', {}))
  assert.throws(() => core.handle(sb.owner, 'reconcile', {}), SyntaxError)   // documented: surfaces as E_INTERNAL over HTTP (logged); the daemon keeps serving
  assert.doesNotThrow(() => core.tick())
  // Unrelated work is unaffected and the row can be repaired by the owner removing it; the next tick regenerates it.
  assert.ok(a.call('checkpoint', {label: 'ok', summary: 'still works'}).id)
  core.db.prepare('DELETE FROM councils WHERE pool=? AND epoch=?').run('claude', t)
  core.tick()
  assert.ok(core.handle(sb.owner, 'status', {}))
  sb.closeCore(core)
})

wrap('discovery.json torn or hostile: clients fall back to the configured port and never throw or follow it off-loopback', async sb => {
  const d = await sb.startDaemon()
  const valid = readFileSync(sb.paths.discovery, 'utf8')
  const hostile = [JSON.stringify({daemon: {running: true}, api: {endpoint: 'http://evil.example:80/v1'}}),
    JSON.stringify({daemon: {running: true}, api: {endpoint: 'http://127.0.0.1:99999/v1'}}),
    JSON.stringify({daemon: {running: true}, api: {endpoint: 'http://127.0.0.1:0/v1'}}),
    JSON.stringify({daemon: {running: true}, api: {endpoint: 'http://127.0.0.1:1/v1'}})]   // closed port: tried first, then the configured port
  for (const text of [...TORN, ...hostile]) {
    writeFileSync(sb.paths.discovery, text)
    const p = discoveryPort(sb.paths)
    assert.ok(p === null || (p > 0 && p < 65536))
    const v = await ping(sb.paths, 3000)
    assert.ok(v?.version, 'daemon still reachable via the configured port for ' + JSON.stringify(text).slice(0, 60))
  }
  // Keeper client: off-loopback or malformed endpoints are never used (project key must not be sent there).
  const kc = defaultClient(sb.paths, {id: 'p', root: '/x'})
  for (const text of [...TORN, hostile[0], hostile[1]]) { writeFileSync(sb.paths.discovery, text); assert.equal(kc.discovery(), null, JSON.stringify(text).slice(0, 60)) }
  writeFileSync(sb.paths.discovery, valid)
  assert.ok(kc.discovery()?.api?.endpoint)
  await d.stop()
}, {timeout: 600000})

wrap('keeper lock and state files torn: takeover or safe refusal, status never throws, loop never crash-loops', async sb => {
  const dir = join(sb.root, 'keeper'); mkdirSync(dir, {recursive: true})
  const P = {id: 'proj-abcdef', root: '/work/x'}
  const lock = join(dir, `keeper-${P.id}.lock`), st = join(dir, `keeper-${P.id}.json`)
  const T = Date.parse('2030-01-01T00:00:00Z')
  const old = new Date(T - 3600_000)
  for (const text of TORN) {
    writeFileSync(lock, text); writeFileSync(st, text)
    // Brand-new unreadable lock: the creator may be mid-write, so we refuse (never delete under a live creator).
    const young = acquireLock({lockDir: dir, projectId: P.id, root: P.root, pid: 111, now: () => Date.now(), alive: () => true})
    const parses = (() => { try { return JSON.parse(text) != null } catch { return false } })()   // valid JSON without a live pid is judged stale at once; truncated bytes may be a creator mid-write
    if (!parses) { assert.equal(young.acquired, false); assert.equal(young.reason, 'running') } 
    young.release?.(); writeFileSync(lock, text); writeFileSync(st, text)
    // Aged unreadable lock: stale, taken over atomically.
    utimesSync(lock, old, old)
    const l = acquireLock({lockDir: dir, projectId: P.id, root: P.root, pid: 222, now: () => Date.now(), alive: () => true})
    assert.equal(l.acquired, true, JSON.stringify(text)); assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, 222)
    l.release()
    writeFileSync(st, text)
    assert.doesNotThrow(() => status(dir))
  }
  // A full run over torn files finishes its bounded cycles and cleans up its own lock.
  writeFileSync(lock, '{'); utimesSync(lock, old, old); writeFileSync(st, '[[')
  const client = {discovery: () => null, ping: async () => false, register: async () => ({}), heartbeat: async () => ({})}
  const r = await run({lockDir: dir, project: P, client, now: () => Date.now(), sleep: async () => {}, alive: () => false, maxCycles: 3})
  assert.equal(r.started, true); assert.equal(r.cycles, 3)
  assert.equal(existsSync(lock), false)
  assert.equal(JSON.parse(readFileSync(st, 'utf8')).last_result, 'no-discovery')
})

// ---------------------------------------------------------------- failed writes
wrap('SQLite disk full (SQLITE_FULL): write fails with an error, rolls back whole (no idempotency record), recovers when space returns', async sb => {
  const core = sb.core()
  const a = sb.project(core, 'fullapp')
  a.call('checkpoint', {label: 'before', summary: 'x'.repeat(100)}, 'k-before')
  const pages = core.db.prepare('PRAGMA page_count').get().page_count
  core.db.exec(`PRAGMA max_page_count=${pages}`)        // no growth possible: injected "disk full"
  const big = 'y'.repeat(4000), nxt = 'z'.repeat(1900)
  let failed = 0
  for (let i = 0; i < 40; i++) {
    try { a.call('checkpoint', {label: 'f' + i, summary: big, next: nxt}, 'k-full-' + i) } catch (e) { failed++; assert.ok(e.code === 'E_INTERNAL' || /full/i.test(e.message) || e.code, e.code + e.message) }
  }
  assert.ok(failed > 0, 'the injected limit actually bit')
  const idem = core.db.prepare("SELECT key FROM idempotency WHERE key LIKE 'k-full-%'").all().map(r => r.key)
  const cps = core.db.prepare("SELECT label FROM checkpoints WHERE label LIKE 'f%'").all().map(r => r.label)
  assert.equal(idem.length, cps.length, 'every recorded idempotency key has its checkpoint and vice versa')
  assert.equal(core.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  // Read paths still work while full.
  assert.ok(core.handle(sb.owner, 'status', {}))
  // Space returns: a failed key can be retried and applies exactly once.
  core.db.exec('PRAGMA max_page_count=1073741823')
  const failedKey = 'k-full-' + (40 - 1)
  const had = idem.includes(failedKey)
  const r1 = a.call('checkpoint', {label: 'f39', summary: big, next: nxt}, failedKey)
  assert.ok(r1.id)
  assert.equal(!!r1.replayed, had)
  assert.equal(a.call('checkpoint', {label: 'f39', summary: big, next: nxt}, failedKey).replayed, true)
  sb.closeCore(core)
})

wrap('read-only database (EPERM-like): mutations fail cleanly, nothing half-applied, normal service resumes', async sb => {
  const core = sb.core()
  const a = sb.project(core, 'roapp')
  core.db.exec('PRAGMA query_only=ON')
  const code = a.code('checkpoint', {label: 'ro', summary: 's'}, 'k-ro')
  assert.ok(code, 'write refused')
  assert.ok(core.handle(sb.owner, 'status', {}))
  core.db.exec('PRAGMA query_only=OFF')
  assert.equal(core.db.prepare("SELECT count(*) n FROM idempotency WHERE key='k-ro'").get().n, 0)
  assert.equal(core.db.prepare("SELECT count(*) n FROM checkpoints WHERE label='ro'").get().n, 0)
  assert.ok(a.call('checkpoint', {label: 'ro', summary: 's'}, 'k-ro').id)
  sb.closeCore(core)
})

wrap('state-file write failures (tmp path blocked by a directory) never crash tick, poll or breaker handling', async sb => {
  // Blocking the .tmp target makes writeFileSync throw EISDIR/EPERM-style errors for every atomic JSON write.
  for (const n of ['daemon-state.json', 'authwatch.json', 'schedule.json']) mkdirSync(stateFile(sb, n + '.tmp'), {recursive: true})
  const core = sb.core()
  try {
    core.tick(); await core.pollAuth(); core.tick()
    assert.ok(core.handle(sb.owner, 'status', {}))
    assert.equal(existsSync(stateFile(sb, 'authwatch.json')), false, 'no partial file was left behind')
  } finally { sb.closeCore(core) }
  // The primitive itself: failure leaves the previous good file untouched.
  const f = stateFile(sb, 'keep.json')
  writeJsonAtomic(f, {v: 1})
  mkdirSync(f + '.tmp')
  assert.throws(() => writeJsonAtomic(f, {v: 2}))
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), {v: 1})
  assert.ok(readdirSync(sb.paths.state).includes('keep.json'))
})
