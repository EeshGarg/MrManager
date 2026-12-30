// An update that was cut off: several processes at once, a supervisor that is already running, and what counts as a release that works.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs'
import {spawn, spawnSync} from 'node:child_process'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {fed, supervise} from '../lib/fedcli.mjs'
import {resolvePaths} from '../lib/paths.mjs'
import {pendingUpdate, readBuild, recover, writeBuild} from '../lib/fedsync.mjs'

const REPO = resolve(import.meta.dirname, '..'), NODE = [process.execPath, '--disable-warning=ExperimentalWarning'], A = 'a'.repeat(40), B = 'b'.repeat(40)
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms = 30000) { const t = Date.now(); for (;;) { let v = null; try { v = await fn() } catch {} if (v) return v; if (Date.now() - t > ms) assert.fail('timed out: ' + what); await sleep(20) } }
const port = () => new Promise(ok => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)) }) })
const text = f => { try { return readFileSync(f, 'utf8') } catch { return '' } }
const put = (dir, commit) => { rmSync(dir, {recursive: true, force: true}); mkdirSync(dir, {recursive: true}); writeFileSync(join(dir, 'mr.mjs'), ''); writeBuild(dir, {commit, dirty: false}); return readBuild(dir).installed_at }
const kill = async c => { const end = new Promise(ok => c.once('exit', ok)); c.kill('SIGKILL'); await end }
// A process that goes back to the previous version, which takes it `ms`; it notes begin and end.
const settler = (d, ms) => spawn(NODE[0], [NODE[1], '--input-type=module', '-e', `import {appendFileSync} from 'node:fs'; const {recover} = await import(${JSON.stringify(pathToFileURL(join(REPO, 'lib', 'fedsync.mjs')).href)})
  const r = await recover({file: ${JSON.stringify(join(d, 'pending'))}, app: ${JSON.stringify(join(d, 'app'))}, local: async () => ({}), begin: async () => {}, restore: async () => { appendFileSync(${JSON.stringify(join(d, 'log'))}, 'b'); await new Promise(r => setTimeout(r, ${ms})); appendFileSync(${JSON.stringify(join(d, 'log'))}, 'e') }})`], {stdio: 'ignore', windowsHide: true})
const ended = c => new Promise(ok => c.exitCode !== null || c.signalCode !== null ? ok() : c.once('exit', ok))

test('separate processes: one at a time goes back, also when its record looks old; when it is killed the next one takes over at once', async () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-fedlock-')), file = join(d, 'pending'), log = () => text(join(d, 'log')), kids = [], go = ms => { const c = settler(d, ms); kids.push(c); return c }
  const open = () => { writeFileSync(join(d, 'log'), ''); writeFileSync(file, JSON.stringify({release: 'r', commit: B, previous: {commit: A, installed_at: null}, source: d, checkout: B})) }
  try {
    open(); const one = go(4000); await until(() => log() === 'b', 'the first one is at it')
    const past = new Date(Date.now() - 3600000); utimesSync(file, past, past)   // as after the computer slept or its clock was set
    await Promise.all([go(0), go(0), go(0)].map(ended)); assert.equal(log(), 'b', 'nobody else began'); await ended(one); assert.equal(log(), 'be'); assert.equal(existsSync(file), false)
    open(); const cut = go(60000); await until(() => log() === 'b', 'again'); await kill(cut); assert.equal(pendingUpdate(file).live, false); await ended(go(0)); assert.equal(log(), 'bbe'); assert.equal(existsSync(file), false)
    for (let i = 0; i < 8; i++) { open(); await Promise.all([1, 2, 3, 4].map(() => ended(go(150)))); assert.equal(log(), 'be', 'round ' + i) }
  } finally { for (const c of kids) c.kill('SIGKILL'); await sleep(100); rmSync(d, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}) }
})

// A member folder for supervise() with the release B in place and A beside it. The runs are not real processes.
async function place(fn) {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedopen-')), p = resolvePaths({MR_ROOT: root}), app = join(root, 'app', 'federation'), file = join(p.state, 'federation-pending.json'), before = process.env.MR_SECRET_BACKEND
  process.env.MR_SECRET_BACKEND = 'file'
  try {
    assert.equal(spawnSync(NODE[0], [NODE[1], join(REPO, 'mr.mjs'), 'fed', 'init', '--id', 'solo', '--cluster', 'c', '--voters', 'solo', '--congress', 'solo', '--port', String(await port())], {env: {...process.env, MR_ROOT: root}, windowsHide: true}).status, 0)
    const was = put(app + '.previous', A); await sleep(20); put(app, B); mkdirSync(p.state, {recursive: true})
    await fn({p, app, file, record: {release: 'fed-v1.0.0', commit: B, previous: {commit: A, installed_at: was}, source: root, checkout: B}})
  } finally { if (before === undefined) delete process.env.MR_SECRET_BACKEND; else process.env.MR_SECRET_BACKEND = before; rmSync(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 200}) }
}
// The updating command: it holds the lock and is named in the record.
async function owner(file, record) {
  const c = spawn(NODE[0], [NODE[1], '-e', "const d = new (require('node:sqlite').DatabaseSync)(process.argv[1]); d.exec('BEGIN EXCLUSIVE'); console.log('held'); setInterval(() => d.isOpen, 1000)", file + '.lock'], {stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true})
  await new Promise(ok => c.stdout.once('data', ok)); writeFileSync(file, JSON.stringify({...record, pid: c.pid})); return c
}

test('a supervisor that started during the update settles it once the updating command is gone', {skip: process.platform !== 'win32', timeout: 120000}, () => place(async ({p, app, file, record}) => {
  const c = await owner(file, record), ran = []
  try {
    await supervise(p, {pause: () => sleep(100), run: async () => {
      ran.push(readBuild(app).commit); if (ran.length === 5) await kill(c)
      if (ran.length > 40) { ran.push('for ever'); return 0 }
      return ran.at(-1) === B ? 3 : 0
    }})
    assert.ok(ran.length >= 6 && ran.slice(0, 5).every(x => x === B), 'while the command lives it only restarts the member'); assert.equal(ran.at(-1), A); assert.equal(existsSync(file), false)
  } finally { c.kill('SIGKILL') }
}))

test('a supervisor whose member keeps running notices it too', {skip: process.platform !== 'win32', timeout: 120000}, () => place(async ({p, app, file, record}) => {
  const c = await owner(file, record), ran = []; let away = false
  try {
    await supervise(p, {lookMs: 200, verifyMs: 500, pause: () => sleep(100), run: async () => {
      ran.push(readBuild(app).commit); if (ran.at(-1) === A) return 0
      await kill(c); for (let i = 0; i < 300 && !away; i++) { await sleep(100); away = readBuild(app).commit === A } return 0   // it answers nobody, and ends when it is replaced
    }})
    assert.equal(away, true, 'without a restart of the member'); assert.deepEqual(ran, [B, A]); assert.equal(existsSync(file), false)
  } finally { c.kill('SIGKILL') }
}))

test('an update cut off before it replaced anything is closed beside the running member, which can be stopped as ever', {skip: process.platform !== 'win32', timeout: 120000}, () => place(async ({p, app, file, record}) => {
  const c = await owner(file, {...record, previous: {commit: B, installed_at: readBuild(app).installed_at}}); let ran = 0
  try {
    await supervise(p, {lookMs: 200, pause: () => sleep(50), run: async () => {
      if (++ran > 1) return 0
      await kill(c); for (let i = 0; i < 50 && existsSync(file); i++) await sleep(100)
      await sleep(300); await fed(p, 'stop', [], {}, {source: REPO}); return 0
    }})
    assert.equal(existsSync(file), false, 'closed'); assert.equal(ran, 1, 'not started again')
  } finally { c.kill('SIGKILL') }
}))

test('mr fed stop right after a start is a stop, not a release that failed', {skip: process.platform !== 'win32', timeout: 120000}, () => place(async ({p, app, file, record}) => {
  writeFileSync(file, JSON.stringify({...record, pid: null})); const ran = []
  await supervise(p, {pause: () => sleep(50), run: async () => { ran.push(1); await fed(p, 'stop', [], {}, {source: REPO}); return 0 }})
  assert.equal(ran.length, 1); assert.equal(readBuild(app).commit, B, 'nothing was replaced'); assert.equal(pendingUpdate(file).live, false, 'the next start settles it')
}))

// recover() with a member that is only answers.
async function alone(fn) {
  const d = mkdtempSync(join(tmpdir(), 'mr-fedalone-')), app = join(d, 'app'), file = join(d, 'pending'), calls = [], member = {pid: () => 7, up: true}
  const open = () => writeFileSync(file, JSON.stringify({release: 'r', commit: B, previous: {commit: A, installed_at: 'before'}, source: d, checkout: B, pid: null}))
  const local = async m => { if (!member.up) throw Error('off'); return m.type === 'ping' ? {commit: B, dirty: false, installed_at: readBuild(app).installed_at} : {pid: member.pid(), scheduling: false} }
  const go = (o = {}) => recover({file, app, local, begin: async () => {}, restore: async w => { calls.push(w) }, verifyMs: 1500, ...o})
  try { put(app, B); await fn({app, file, open, go, calls, member}) } finally { rmSync(d, {recursive: true, force: true}) }
}
test('a release that runs without a scheduler stays and says so; one that does not run is taken back', () => alone(async ({app, file, open, go, calls, member}) => {
    open(); let r = await go(); assert.equal(r.recovered, 'finished', JSON.stringify(r)); assert.match(r.no_scheduler, /reaches no scheduler/); assert.deepEqual(calls, []); assert.equal(existsSync(file), false)
    let n = 0; member.pid = () => ++n; open(); r = await go(); assert.equal(r.recovered, 'rolled_back', 'another process each time: it keeps ending'); assert.deepEqual(calls.splice(0), ['before'])
    member.up = false; open(); r = await go(); assert.equal(r.recovered, 'rolled_back')
}))

test('without a previous version to go back to the record goes too, so it does not stop every later update', () => alone(async ({file, open, go, member}) => {
  member.up = false; open(); const r = await go({restore: async () => { throw Object.assign(Error('gone'), {code: 'E_NOT_FOUND', no_previous: true}) }}); assert.equal(r.recovered, 'not_possible'); assert.equal(existsSync(file), false)
}))

test('a manual install settles an open update, also of the same commit; none begins while an update runs', {skip: process.platform !== 'win32', timeout: 200000}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedhand-')), src = join(root, 'src'), env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}, file = join(root, 'state', 'federation-pending.json'); let c = null
  const run = (from, ...a) => JSON.parse(spawnSync(NODE[0], [NODE[1], join(from, 'mr.mjs'), 'fed', ...a], {env, encoding: 'utf8', windowsHide: true, timeout: 120000}).stdout), g = (...a) => spawnSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], {encoding: 'utf8', windowsHide: true}).stdout.trim()
  try {
    for (const f of ['lib', 'mr.mjs', 'council.mjs', 'package.json']) cpSync(join(REPO, f), join(src, f), {recursive: true})
    g('init', '-q'); g('add', '-A'); g('commit', '-qm', 'x'); const head = g('rev-parse', 'HEAD'), record = {release: 'fed-v1.0.0', commit: head, previous: {commit: A, installed_at: 'gone'}, source: src, checkout: head, pid: null}
    run(src, 'init', '--id', 'solo', '--cluster', 'c', '--voters', 'solo', '--congress', 'solo', '--port', String(await port()))
    mkdirSync(join(root, 'state'), {recursive: true}); writeFileSync(file, JSON.stringify(record)); assert.equal(run(src, 'install').commit, head); assert.equal(existsSync(file), false)
    c = await owner(file, record); assert.equal(run(src, 'install').error?.code, 'E_BUSY'); await kill(c)
  } finally { c?.kill('SIGKILL'); try { run(src, 'stop') } catch {} await sleep(2000); rmSync(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 200}) }
})
