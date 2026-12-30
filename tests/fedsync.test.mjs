// Which commit a member runs, and `mr fed sync` against real git repositories and a real installed member.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs'
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {FedNode, makeIdentity} from '../lib/fednode.mjs'
import {restore, supervise} from '../lib/fedcli.mjs'
import {resolvePaths} from '../lib/paths.mjs'
import {addSigner, listSigners, removeSigner, showSigners, signerOf} from '../lib/fedsign.mjs'
import {SHARED, buildOf, clusterBlocks, compare, lock, pendingUpdate, readBuild, recover, sync, versionWarning, writeBuild} from '../lib/fedsync.mjs'

const REPO = resolve(import.meta.dirname, '..'), PARTS = ['lib', 'mr.mjs', 'council.mjs', 'package.json']
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms = 30000) { const t = Date.now(); for (;;) { let v = null; try { v = await fn() } catch {} if (v) return v; if (Date.now() - t > ms) assert.fail('timed out: ' + what); await sleep(20) } }
const port = () => new Promise(ok => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)) }) })
const A = 'a'.repeat(40), B = 'b'.repeat(40)
const WHO = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false']
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...WHO, ...a], {encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']}).trim()

// A throwaway signing key, made for one test and deleted with its folder.
const makeKey = f => { execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'throwaway', '-f', f], {windowsHide: true, stdio: 'ignore'}); return readFileSync(f + '.pub', 'utf8').trim() }
// origin: a bare repository; dev publishes to it; mine is the checkout under test, whose owner allows the key `rel`.
function repos(seed = d => { mkdirSync(join(d, 'lib')); for (const f of ['lib/x.mjs', 'mr.mjs', 'council.mjs', 'package.json']) writeFileSync(join(d, f), '1\n') }, format = 'sha1') {
  const dir = mkdtempSync(join(tmpdir(), 'mr-fedsync-')), origin = join(dir, 'origin.git'), dev = join(dir, 'dev'), mine = join(dir, 'mine')
  execFileSync('git', ['init', '-q', '--object-format=' + format, '--bare', '-b', SHARED, origin], {windowsHide: true}); execFileSync('git', ['init', '-q', '--object-format=' + format, '-b', SHARED, dev], {windowsHide: true})
  git(dev, 'remote', 'add', 'origin', origin); git(dev, 'config', 'core.autocrlf', 'false')
  const commit = (at = dev, f = 'council.mjs') => { appendFileSync(join(at, f), '// more\n'); git(at, 'add', '-A'); git(at, 'commit', '-qm', 'c'); if (at === dev) git(dev, 'push', '-q', 'origin', SHARED); return git(at, 'rev-parse', 'HEAD') }
  const signers = join(dir, 'config', 'signers'), pub = makeKey(join(dir, 'rel')); addSigner(signers, 'rel', pub)
  // key: null makes the tag 0.19.0 accepted, annotated and signed off but not signed; m: null makes a light one.
  const mark = (name, {m = 'release\n\nSigned-off-by: T <t@example.invalid>', key = 'rel', at = 'HEAD', force = false} = {}) => git(dev, '-c', 'gpg.format=ssh', '-c', 'user.signingkey=' + join(dir, key ?? ''), 'tag', ...(force ? ['-f'] : []), ...(m ? [key ? '-s' : '-a', '-m', m] : []), name, at)
  const tag = (name, o) => { mark(name, o); git(dev, 'push', '-q', 'origin', 'refs/tags/' + name) }
  seed(dev); const first = commit()
  execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, mine], {windowsHide: true})
  return {dir, dev, mine, signers, pub, commit, mark, tag, first, end: () => rmSync(dir, {recursive: true, force: true, maxRetries: 20, retryDelay: 200})}
}

test('install records the commit and local changes; a copy keeps it; no git means unknown, not a guess', async () => {
  const r = repos(), app = join(r.dir, 'app')
  try {
    assert.deepEqual(await buildOf(r.mine), {commit: r.first, dirty: false})
    writeFileSync(join(r.mine, 'notes.txt'), 'x'); assert.equal((await buildOf(r.mine)).dirty, false, 'not an installed file')
    writeFileSync(join(r.mine, 'lib', 'new.mjs'), 'x'); assert.equal((await buildOf(r.mine)).dirty, true, 'an untracked file in lib is installed too')
    rmSync(join(r.mine, 'lib', 'new.mjs')); assert.equal((await buildOf(r.mine)).dirty, false)
    git(r.mine, 'config', 'status.showUntrackedFiles', 'no'); writeFileSync(join(r.mine, 'lib', 'new.mjs'), 'x'); assert.equal((await buildOf(r.mine)).dirty, true, 'also when the git settings hide untracked files')
    assert.match((await compare(r.mine, {commit: r.first, dirty: false}, r.signers)).blocked.map(b => b.why).join(), /local changes.*: lib\/new\.mjs, notes\.txt,/); writeFileSync(join(r.mine, '.git', 'info', 'exclude'), 'new.mjs\n'); assert.equal((await buildOf(r.mine)).dirty, true, 'an ignored file is installed too')
    rmSync(join(r.mine, 'lib', 'new.mjs')); assert.equal((await buildOf(r.mine)).dirty, false)
    for (const flag of ['skip-worktree', 'assume-unchanged']) { git(r.mine, 'update-index', '--' + flag, 'lib/x.mjs'); writeFileSync(join(r.mine, 'lib', 'x.mjs'), 'changed'); assert.equal((await buildOf(r.mine)).dirty, true, flag); git(r.mine, 'update-index', '--no-' + flag, 'lib/x.mjs'); git(r.mine, 'checkout', '-q', '--', '.') }
    mkdirSync(app); assert.deepEqual(await buildOf(app), {commit: null, dirty: null}); writeBuild(app, {commit: A, dirty: false})
    assert.deepEqual(await buildOf(app), {commit: A, dirty: false}); assert.ok(readBuild(app).installed_at)
    mkdirSync(join(r.mine, 'sub')); assert.equal((await buildOf(join(r.mine, 'sub'))).commit, null, 'a folder inside another repository is not that repository')
    writeFileSync(join(app, 'build.json'), '{broken'); assert.equal(readBuild(app).commit, null)
  } finally { r.end() }
})

async function team(builds, opts = {}) {
  const ids = Object.keys(builds), dir = mkdtempSync(join(tmpdir(), 'mr-fedver-')), keys = {}, ports = {}, nodes = {}
  for (const i of ids) { keys[i] = makeIdentity(); ports[i] = await port() }
  for (const i of ids) nodes[i] = await new FedNode({priv: keys[i].priv, dir: join(dir, i), cfg: {id: i, cluster: 'test', voters: ids, congress: ids[0], port: ports[i], limits: {max_jobs: 1, max_threads: 1, max_class: 'L1', kinds: ['k']},
    peers: Object.fromEntries(ids.filter(x => x !== i).map(x => [x, {key: keys[x].pub, url: 'http://127.0.0.1:' + ports[x]}]))},
  opts: {timing: {heartbeat: 50, electionMin: 1500, electionSpread: 500, standbyDelay: 200, proposeTimeout: 4000}, pollMs: 60, minuteMs: 200, lostMs: 3000, rpcTimeout: 1500, free: () => 64000, memTotal: 64000, logical: 8, load: 0, log: () => {}, build: builds[i], ...opts}}).start()
  await until(() => ids.every(i => nodes[i].raft.leader), 'every member knows the scheduler', 60000)
  return {nodes, own: i => (m => nodes[i].dispatch(i, m)), async end() { for (const n of Object.values(nodes)) await n.stop(); await sleep(50); rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}) }}
}

test('a copied folder keeps its commit only while its files are the ones that were installed', async () => {
  const r = repos(), app = join(r.dir, 'app'), copy = join(r.dir, 'copy'), none = {commit: null, dirty: null}, note = d => JSON.parse(readFileSync(join(d, 'build.json'), 'utf8'))
  try {
    for (const f of PARTS) cpSync(join(r.mine, f), join(app, f), {recursive: true}); writeBuild(app, await buildOf(r.mine)); cpSync(app, copy, {recursive: true})
    assert.deepEqual(await buildOf(copy), {commit: r.first, dirty: false})
    writeFileSync(join(copy, 'lib', 'x.mjs'), 'changed'); assert.deepEqual(await buildOf(copy), none, 'a changed file'); cpSync(join(app, 'lib', 'x.mjs'), join(copy, 'lib', 'x.mjs')); assert.equal((await buildOf(copy)).commit, r.first)
    writeFileSync(join(copy, 'lib', 'new.mjs'), ''); assert.deepEqual(await buildOf(copy), none, 'a file more'); rmSync(join(copy, 'lib', 'new.mjs')); rmSync(join(copy, 'council.mjs')); assert.deepEqual(await buildOf(copy), none, 'a file less')
    const {files, ...older} = note(app); assert.ok(files); writeFileSync(join(app, 'build.json'), JSON.stringify(older)); assert.deepEqual(await buildOf(app), none, 'a note of an older version cannot be checked'); assert.equal(readBuild(app).commit, r.first, 'what is installed keeps saying what it is')
  } finally { r.end() }
})

test('status and the node record show the commit; status warns while members differ; an older member counts as unknown', async () => {
  const t = await team({a: {commit: A, dirty: false, installed_at: 'x'}, b: {commit: B, dirty: false, installed_at: 'x'}})
  try {
    const {a, b} = t.nodes, w = () => a.status().version_warning
    await until(() => a.raft.state.nodes.b?.commit === B && a.raft.state.nodes.a?.commit === A, 'recorded in the ledger')
    assert.equal(a.status().commit, A); assert.equal((await t.own('b')({type: 'ping'})).commit, B)
    assert.equal(w(), 'members run different code: a aaaaaaa, b bbbbbbb')
    b.build = {commit: A, dirty: false}; await until(() => w() === null, 'the same commit: no warning')
    b.build = {commit: A, dirty: true}; await until(() => /b aaaaaaa with local changes/.test(w()), 'local changes are a difference')
    const real = b.propose.bind(b); b.propose = c => real(c.op === 'node' ? {...c, info: {version: '0.18.9', receipts: 1}} : c)   // what a member before this change records
    await until(() => /b commit unknown/.test(w()), 'an older member')
  } finally { await t.end() }
  const st = {members: {voters: ['a', 'b'], learners: []}, nodes: {a: {version: '1'}, b: {version: '1'}}}
  assert.equal(versionWarning(st), null, 'nobody can say: nothing to compare'); st.nodes.gone = {commit: A}; assert.equal(versionWarning(st), null, 'a removed member does not count')
})

for (const format of ['sha1', 'sha256']) test(`only a tag signed by a key that the owner of this machine allowed is a release (${format})`, async () => {
  const r = repos(undefined, format), look = (signers = r.signers) => compare(r.mine, {commit: r.first, dirty: false}, signers), other = makeKey(join(r.dir, 'other'))
  try {
    const c2 = r.commit(); r.tag('fed-v1.0.0', {key: null})
    let p = await look(); assert.equal(p.release, null, 'a sign-off is not a signature'); assert.deepEqual(p.ignored, ['fed-v1.0.0: not signed by an allowed signer'])
    r.tag('fed-v1.1.0'); p = await look(); assert.deepEqual(p.release, {tag: 'fed-v1.1.0', commit: c2, signed_by: 'rel'}); assert.deepEqual(p.blocked, [])
    // Signed by somebody else, whom the repository and the settings of the checkout call allowed.
    writeFileSync(join(r.dev, 'allowed'), 'x namespaces="git" ' + other + '\n'); r.commit(); r.tag('fed-v2.0.0', {key: 'other'})
    git(r.mine, 'config', 'gpg.ssh.allowedSignersFile', join(r.dev, 'allowed')); git(r.mine, 'config', 'gpg.ssh.program', 'no-such-program'); git(r.mine, 'config', 'gpg.minTrustLevel', 'undefined')
    p = await look(); assert.equal(p.release.tag, 'fed-v1.1.0'); assert.deepEqual(p.ignored, ['fed-v2.0.0: not signed by an allowed signer'])
    // An old signed tag under a higher name; a signature of another purpose; a changed message under a good signature.
    git(r.dev, 'push', '-q', 'origin', 'refs/tags/fed-v1.1.0:refs/tags/fed-v3.0.0')
    const raw = git(r.dev, 'cat-file', 'tag', 'fed-v1.1.0') + '\n', put = (name, text) => { writeFileSync(join(r.dir, 'tag'), text); git(r.dev, 'update-ref', 'refs/tags/' + name, git(r.dev, 'hash-object', '-t', 'tag', '-w', join(r.dir, 'tag'))); git(r.dev, 'push', '-q', 'origin', 'refs/tags/' + name) }
    put('fed-v4.0.0', raw.replace('tag fed-v1.1.0', 'tag fed-v4.0.0'))
    const body = raw.slice(0, raw.indexOf('-----BEGIN')).replace('tag fed-v1.1.0', 'tag fed-v5.0.0'); writeFileSync(join(r.dir, 'body'), body); execFileSync('ssh-keygen', ['-q', '-Y', 'sign', '-n', 'file', '-f', join(r.dir, 'rel'), join(r.dir, 'body')], {windowsHide: true, stdio: 'ignore'}); put('fed-v5.0.0', body + readFileSync(join(r.dir, 'body.sig'), 'utf8').replaceAll('\r', ''))
    p = await look(); assert.equal(p.release.tag, 'fed-v1.1.0'); assert.deepEqual(p.ignored, ['5', '4', '3', '2'].map(v => `fed-v${v}.0.0: not signed by an allowed signer`))
    assert.equal(await signerOf(r.mine, 'fed-v1.1.0', '-----BEGIN PGP SIGNATURE-----\n\nAAAA\n-----END PGP SIGNATURE-----\n', r.signers), null, 'the keyring of the user does not count')
    // Nobody allowed: nothing is a release, and nothing weaker takes over.
    for (const none of [undefined, join(r.dir, 'no-such-file')]) { p = await look(none ?? null); assert.equal(p.release, null); assert.deepEqual(p.blocked.map(b => b.code), ['E_NO_SIGNER']) }
    removeSigner(r.signers, 'rel'); p = await look(); assert.equal(p.release, null); assert.equal(p.up_to_date, false); assert.equal(p.blocked[0].code, 'E_NO_SIGNER')
    await assert.rejects(sync({source: r.mine, app: r.dir, signers: r.signers, apply: true, install: async () => assert.fail('must not install'), local: async m => ({ping: {commit: r.first, dirty: false}, tasks: [], status: {id: 'a', commit: r.first, running: [], scheduling: true, quorum: {need: 1, voters_connected: 1}, members: {voters: ['a'], learners: []}}})[m.type]}), {code: 'E_NO_SIGNER', message: /mr fed signer add/}); assert.equal(git(r.mine, 'rev-parse', 'HEAD'), r.first)
  } finally { r.end() }
})

test('the list of signers: one key per name, only public keys, no patterns; a line it did not write allows nobody', () => {
  const d = mkdtempSync(join(tmpdir(), 'mr-fedsign-')), f = join(d, 'c', 'signers'), a = makeKey(join(d, 'a')), b = makeKey(join(d, 'b'))
  try {
    assert.deepEqual(listSigners(f), []); assert.throws(() => removeSigner(f, 'x'), {code: 'E_NOT_FOUND'})
    const added = addSigner(f, 'one', a); assert.equal(execFileSync('ssh-keygen', ['-lf', join(d, 'a.pub')], {encoding: 'utf8', windowsHide: true}).split(' ')[1], added.fingerprint, 'as ssh-keygen shows it')
    addSigner(f, 'one', a); addSigner(f, 'two', b); assert.deepEqual(showSigners(f).map(s => s.name), ['one', 'two'])
    assert.throws(() => addSigner(f, 'one', b), {code: 'E_CONFLICT'}); assert.throws(() => addSigner(f, 'three', b), {code: 'E_CONFLICT'})
    for (const name of ['*', 'a,b', '!a', 'a b', '', undefined]) assert.throws(() => addSigner(f, name, makeKey(join(d, 'k' + Math.random()))), {code: 'E_INVALID'}, String(name))
    for (const key of [undefined, 'ssh-ed25519', 'ssh-ed25519 AAAA', 'cert-authority ' + a, a.replace('ssh-ed25519', 'ecdsa-sha2-nistp256'), readFileSync(join(d, 'a'), 'utf8')]) assert.throws(() => addSigner(f, 'n', key), {code: 'E_INVALID'})
    assert.deepEqual(removeSigner(f, 'one'), {removed: 'one', left: 1}); appendFileSync(f, '* ' + a + '\n* namespaces="git" ' + a + '\nx cert-authority,namespaces="git" ' + a + '\n'); assert.deepEqual(listSigners(f).map(s => s.name), ['two'])
  } finally { rmSync(d, {recursive: true, force: true}) }
})

test('sync compares and changes nothing without --apply; only a signed fed-vX.Y.Z tag on the shared branch is a release', async () => {
  const r = repos(), at = () => git(r.mine, 'rev-parse', 'HEAD'), look = (running = {commit: r.first, dirty: false}) => compare(r.mine, running, r.signers), why = p => p.blocked.map(b => b.why).join('; ')
  try {
    const c2 = r.commit(); let p = await look(); assert.equal(p.release, null); assert.match(why(p), /untagged/)
    r.tag('fed-v1.0.0', {m: null}); r.tag('fed-v1.0.1', {key: null}); r.tag('fed-v01.0.2'); r.tag('v1.0.3')
    git(r.mine, '-c', 'user.name=t', 'fetch', '-q', '--no-tags', 'origin'); r.mark('fed-v9.0.0'); git(r.mine, 'fetch', '-q', '--no-tags', r.dev, 'refs/tags/fed-v9.0.0:refs/tags/fed-v9.0.0')
    p = await look(); assert.equal(p.release, null, 'light, not signed, wrong form, or only local'); assert.deepEqual(p.ignored, ['fed-v1.0.1: not signed by an allowed signer', 'fed-v1.0.0: not signed by an allowed signer'])
    git(r.dev, 'checkout', '-q', '-b', 'side'); const side = r.commit(r.dev); r.tag('fed-v3.0.0'); git(r.dev, 'checkout', '-q', SHARED); assert.notEqual(side, c2)
    r.tag('fed-v1.9.0'); r.tag('fed-v1.10.0'); const c3 = r.commit()
    p = await look(); assert.equal(p.release.tag, 'fed-v1.10.0'); assert.equal(p.release.commit, c2); assert.equal(p.shared.commit, c3); assert.deepEqual(p.blocked, []); assert.equal(p.install, true); assert.equal(at(), r.first, 'nothing moved')
    assert.match(why(await look({commit: c3, dirty: false})), /not a fast-forward: the running member/); assert.match(why(await look({commit: A, dirty: false})), /not a fast-forward/, 'a commit nobody published')
    for (const unknown of [{commit: null, dirty: null}, {}]) assert.match(why(await look(unknown)), /commit of the running member is unknown/)
    await assert.rejects(sync({source: r.mine, app: r.dir, signers: r.signers, apply: true, install: async () => assert.fail('must not install'), local: async m => ({ping: {commit: null, dirty: null}, tasks: [], status: {id: 'a', commit: null, running: [], scheduling: true, quorum: {need: 1, voters_connected: 1}, members: {voters: ['a'], learners: []}}})[m.type]}), {code: 'E_CONFLICT', message: /commit of the running member is unknown/})
    writeFileSync(join(r.mine, 'mr.mjs'), 'mine'); assert.match(why(await look()), /local changes.*: mr\.mjs$/); for (let i = 0; i < 6; i++) writeFileSync(join(r.mine, 'n' + i), ''); assert.match(why(await look()), /: mr\.mjs, n0, n1, n2, n3 and 2 more$/, 'the first few by name'); for (let i = 0; i < 6; i++) rmSync(join(r.mine, 'n' + i)); git(r.mine, 'checkout', '-q', '--', '.')
    git(r.mine, 'checkout', '-q', '-b', 'topic'); assert.match(why(await look()), /is on topic/); git(r.mine, 'checkout', '-q', SHARED)
    git(r.mine, 'merge', '-q', '--ff-only', c3); assert.match(why(await look()), /untagged and are not installed/)
    git(r.mine, 'reset', '-q', '--hard', c2); assert.equal((await look({commit: c2, dirty: false})).up_to_date, true); assert.equal((await look({commit: c2, dirty: true})).install, true, 'local changes in the installed copy are replaced')
    r.commit(r.mine); assert.match(why(await look()), /not a fast-forward: this checkout has commits/); git(r.mine, 'reset', '-q', '--hard', c2)
    r.mark('fed-v1.10.0', {at: c3, force: true}); git(r.dev, 'push', '-qf', 'origin', 'refs/tags/fed-v1.10.0')
    await assert.rejects(look(), {code: 'E_CONFLICT'}, 'a release tag that was moved'); await assert.rejects(compare(r.dir, {}), {code: 'E_INVALID'})
  } finally { r.end() }
})

test('sync refuses running work, no quorum and another updating member', async () => {
  const s = (o = {}) => ({id: 'a', commit: A, running: [], scheduling: true, quorum: {need: 2, voters_connected: 3}, members: {voters: ['a', 'b', 'c'], learners: []}, ...o}), codes = (o, t = []) => clusterBlocks(s(o), t).map(b => b.code)
  assert.deepEqual(codes(), []); assert.deepEqual(codes({running: [{id: 'x'}]}), ['E_BUSY']); assert.deepEqual(codes({scheduling: false}), ['E_NO_QUORUM']); assert.deepEqual(codes({quorum: {need: 2, voters_connected: 1}}), ['E_NO_QUORUM'])
  assert.deepEqual(codes({quorum: {need: 2, voters_connected: 2}}), ['E_NO_QUORUM'], 'its restart would stop the scheduler'); assert.deepEqual(codes({id: 'l', quorum: {need: 2, voters_connected: 2}}), [], 'a learner is not needed for the majority')
  assert.deepEqual(codes({members: {voters: ['a', 'b'], learners: []}, quorum: {need: 2, voters_connected: 2}}), [], 'two voters: a short pause cannot be avoided')
  assert.deepEqual(codes({}, [{kind: 'member_update', key: 'member_update', state: 'claimed', node: 'b'}]), ['E_BUSY']); assert.deepEqual(codes({commit: undefined}), []); const old = s(); delete old.commit; assert.equal(clusterBlocks(old, [])[0].code, 'E_UNSUPPORTED')
})

test('one member updates at a time; the lock survives the polling of its own member; a held member starts nothing', async () => {
  const t = await team({a: {commit: A, dirty: false}, b: {commit: A, dirty: false}}, {runJob: async () => ({success: true, result: {}})})
  try {
    const as = i => cmd => t.own(i)({type: 'propose', cmd}), holder = () => Object.values(t.nodes.a.raft.state.tasks).filter(x => x.kind === 'member_update' && x.state === 'claimed').map(x => x.node)
    const both = await Promise.allSettled([lock(as('a')), lock(as('b'))]), won = both.findIndex(x => x.status === 'fulfilled')
    assert.equal(both.filter(x => x.status === 'fulfilled').length, 1); assert.equal(both[1 - won].reason.code, 'E_BUSY')
    await sleep(600); assert.deepEqual(holder(), ['ab'[won]], 'not returned as a leftover of a restart'); await assert.rejects(lock(as('ab'[won])), {code: 'E_BUSY'}, 'not twice on one machine either')
    // Held for good by a member that never updates: the message names the task, and cancelling it on the scheduler frees the lock.
    const id = Object.values(t.nodes.a.raft.state.tasks).find(x => x.kind === 'member_update' && x.state === 'claimed').id; assert.ok(both[1 - won].reason.message.includes('mr fed cancel ' + id), both[1 - won].reason.message)
    assert.equal((await both[won].value(true)).ok, true); const next = await lock(as('ab'[1 - won])); assert.equal((await next(false)).state, 'failed')
    const on = Object.values(t.nodes).find(n => n.raft.role === 'leader').cfg.id, off = on === 'a' ? 'b' : 'a'
    await as(off)({op: 'submit', task: {id: 'grab', kind: 'member_update', key: 'member_update', cls: 'L1', params: {}, target: off}}); await assert.rejects(lock(as(on)), {code: 'E_BUSY', message: /mr fed cancel grab$/})
    const seen = clusterBlocks({...t.nodes[on].status(), running: []}, await t.own(on)({type: 'tasks'})).find(b => b.lock); assert.match(seen.why, new RegExp('^' + off + ' has asked for the update lock .*mr fed cancel grab$'))
    assert.equal((await as(on)({op: 'cancel', task: 'grab'})).ok, true); assert.equal((await (await lock(as(on)))(true)).ok, true)
    const task = id => t.nodes.a.propose({op: 'submit', task: {id, kind: 'k', cls: 'L1', params: {}, target: 'a'}})
    assert.equal((await t.own('a')({type: 'hold', ms: 60000})).busy, false); await task('w'); await sleep(600); assert.equal(t.nodes.a.raft.state.tasks.w.state, 'queued')
    await t.own('a')({type: 'hold', ms: 0}); await until(() => t.nodes.a.raft.state.tasks.w.state === 'done', 'works again')
    await assert.rejects(t.nodes.a.dispatch('b', {type: 'hold', ms: 1000}), {code: 'E_FORBIDDEN'})
  } finally { await t.end() }
})

test('a job that starts between the check and the update stops the update before anything changes', async () => {
  const r = repos(), app = join(r.dir, 'app'), sent = []
  try {
    r.commit(); r.tag('fed-v1.0.0'); mkdirSync(app); writeFileSync(join(app, 'mr.mjs'), ''); let busy = true
    const local = async m => { sent.push(m.cmd?.op ?? m.type + (m.ms === 0 ? '0' : '')); return {status: {id: 'a', commit: r.first, running: [], scheduling: true, quorum: {need: 1, voters_connected: 1}, members: {voters: ['a'], learners: []}}, tasks: [], ping: {commit: r.first, dirty: false}, hold: {busy}, propose: m.cmd?.op === 'claim' ? {ok: true, task: {id: 'l', fence: 1}} : {ok: true}}[m.type] }
    const go = install => sync({source: r.mine, app, signers: r.signers, local, install, restore: async () => {}, apply: true, verifyMs: 0})
    await assert.rejects(go(async () => assert.fail('must not install')), {code: 'E_BUSY'}); assert.equal(git(r.mine, 'rev-parse', 'HEAD'), r.first); assert.deepEqual(sent.slice(-2), ['hold0', 'finish'], 'work may start again and the lock is free')
  } finally { r.end() }
})

test('an update that was cut off is finished when the release works, and otherwise taken back; a running one is left alone', async () => {
  const r = repos(), app = join(r.dir, 'app'), file = join(r.dir, 'state', 'pending'), gone = spawnSync(process.execPath, ['-e', '']).pid, head = () => git(r.mine, 'rev-parse', 'HEAD'), calls = []
  const c2 = r.commit(); r.tag('fed-v1.0.0'); mkdirSync(app); writeFileSync(join(app, 'mr.mjs'), ''); let member, scheduling = true
  const build = commit => { writeBuild(app, {commit, dirty: false}); member = readBuild(app); return member.installed_at }, was = build(r.first); await sleep(20)
  const cut = (o = {}) => { mkdirSync(join(r.dir, 'state'), {recursive: true}); writeFileSync(file, JSON.stringify({release: 'fed-v1.0.0', commit: c2, previous: {commit: r.first, installed_at: was}, source: r.mine, checkout: r.first, pid: gone, ...o})); git(r.mine, 'merge', '-q', '--ff-only', 'origin/' + SHARED) }
  const local = async m => ({ping: member, status: {id: 'a', commit: member.commit, running: [], scheduling, quorum: {need: 1, voters_connected: 1}, members: {voters: ['a'], learners: []}}, tasks: [], hold: {busy: false}, propose: m.cmd?.op === 'claim' ? {ok: true, task: {id: 'l', fence: 1}} : {ok: true}})[m.type]
  const go = (o = {}) => recover({file, app, local, begin: async () => { calls.push('begin') }, restore: async when => { calls.push(when) }, verifyMs: 0, ...o})
  try {
    git(r.mine, 'fetch', '-q', 'origin'); assert.equal(await go(), null, 'nothing is open')
    cut(); assert.equal(pendingUpdate(file).live, false); let x = await go(); assert.equal(x.recovered, 'rolled_back'); assert.equal(x.commit, r.first); assert.deepEqual(calls.splice(0), [was]); assert.equal(head(), r.first, 'the checkout too'); assert.equal(existsSync(file), false)
    build(c2); cut(); x = await go(); assert.deepEqual([x.recovered, x.commit], ['finished', c2]); assert.deepEqual(calls.splice(0), ['begin']); assert.equal(head(), c2); assert.equal(existsSync(file), false)
    scheduling = false; cut(); x = await go(); assert.equal(x.recovered, 'rolled_back'); assert.match(x.why, /does not reach the scheduler/); assert.deepEqual(calls.splice(0), ['begin', was]); assert.equal(head(), r.first)
    cut({pid: process.ppid}); assert.equal(pendingUpdate(file).live, true); assert.equal(await go(), null, 'its process still runs'); assert.deepEqual(calls, [])
    const past = new Date(Date.now() - 180000); utimesSync(file, past, past); assert.equal(pendingUpdate(file).live, false, 'nobody touches it any more: the number belongs to another process')
    cut({pid: process.pid}); assert.equal(pendingUpdate(file).live, false, 'the number now belongs to this very process')
    cut(); const two = await Promise.all([go(), go()]); assert.equal(two.filter(Boolean).length, 1, 'only one of two commands takes it'); calls.length = 0
    cut(); assert.equal(await go({ctl: {stop: true}}), null); assert.deepEqual([pendingUpdate(file).live, pendingUpdate(file).commit], [false, c2], 'given up: kept for the next start'); calls.length = 0
    cut(); await assert.rejects(go({restore: async () => { throw Error('no folder') }}), /no folder/); assert.equal(pendingUpdate(file).live, false, 'kept'); rmSync(file)
    // sync itself: the record exists while it works, and is gone when it has ended either way.
    git(r.mine, 'reset', '-q', '--hard', r.first); build(r.first); scheduling = true; let open = null
    const up = install => sync({source: r.mine, app, signers: r.signers, pending: file, local, install, restore: async () => { build(r.first) }, apply: true, verifyMs: 0})
    await assert.rejects(up(async () => { open = pendingUpdate(file); throw Error('broken') })); assert.deepEqual([open.live, open.release, open.commit, open.checkout, open.previous.commit], [true, 'fed-v1.0.0', c2, r.first, r.first])
    build(r.first); await assert.rejects(up(async () => { build(c2); scheduling = false }), e => ['E_ROLLED_BACK', 'E_INTERNAL'].includes(e.code)); scheduling = true; git(r.mine, 'reset', '-q', '--hard', r.first); build(r.first); rmSync(file, {force: true})
    assert.equal((await up(async () => { build(c2) })).applied, true); assert.equal(existsSync(file), false)
  } finally { r.end() }
})

test('after a crash during an update the supervisor puts the previous version back, from whichever folder holds it', {skip: process.platform !== 'win32', timeout: 200000}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedcrash-')), p = resolvePaths({MR_ROOT: root}), app = join(root, 'app', 'federation'), old = {b: process.env.MR_SECRET_BACKEND}, file = join(p.state, 'federation-pending.json')
  const put = (dir, commit) => { rmSync(dir, {recursive: true, force: true}); mkdirSync(dir, {recursive: true}); writeFileSync(join(dir, 'mr.mjs'), ''); writeBuild(dir, {commit, dirty: false}) }
  process.env.MR_SECRET_BACKEND = 'file'
  try {
    const x = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'fed', 'init', '--id', 'solo', '--cluster', 'c', '--voters', 'solo', '--congress', 'solo', '--port', String(await port())], {env: {...process.env, MR_ROOT: root}, windowsHide: true}); assert.equal(x.status, 0)
    for (const [where, crashes, code, verifyMs] of [['.previous', 2, 3, 1500], ['.previous', 3, 0, 300000], ['.next', 0], ['', 0]]) {   // the release is in place and keeps ending, with an error or cleanly; cut off between the two renames; not replaced yet
      for (const s of ['', '.previous', '.next']) rmSync(app + s, {recursive: true, force: true})
      put(app + where, A); await sleep(20); if (where === '.previous') put(app, B)
      mkdirSync(p.state, {recursive: true}); writeFileSync(file, JSON.stringify({release: 'fed-v1.0.0', commit: B, previous: {commit: A, installed_at: readBuild(app + where).installed_at}, source: root, checkout: B, pid: null}))
      const ran = []; await supervise(p, {verifyMs, pause: () => sleep(1000), run: async () => { ran.push(readBuild(app).commit); return ran.at(-1) === B ? code : 0 }})
      assert.equal(ran.at(-1), A, where + ': the previous version runs'); assert.equal(ran.filter(c => c === A).length, 1); assert.ok(ran.length > crashes / 2); assert.equal(existsSync(file), false); assert.equal(readBuild(app).commit, A)
      assert.match(readFileSync(join(p.logs, 'federation.log'), 'utf8').trim().split('\n').findLast(l => l.includes('update_recovery')), /"recovered":"rolled_back"/)
    }
  } finally { if (old.b === undefined) delete process.env.MR_SECRET_BACKEND; else process.env.MR_SECRET_BACKEND = old.b; rmSync(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 200}) }
})

// An installed folder with these files, beside the version before it.
const folder = (dir, from, change = x => x) => { for (const f of PARTS) cpSync(join(from, f), join(dir, f), {recursive: true}); const f = join(dir, 'lib', 'fedcli.mjs'); writeFileSync(f, change(readFileSync(f, 'utf8'))) }
const HANGS = x => x.replace("case 'run': return runNode(paths)", "case 'run': { const {createServer} = await import('node:net'); createServer(s => s.on('error', () => {})).listen(need(paths).port, '127.0.0.1'); return new Promise(() => {}) }")
test('going back to the previous version also works when the new member hangs', {skip: process.platform !== 'win32', timeout: 200000}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'mr-fedhang-')), app = join(root, 'app', 'federation'), env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}, before = process.env.MR_SECRET_BACKEND, p = resolvePaths(env)
  const mr = (...a) => JSON.parse(spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(REPO, 'mr.mjs'), 'fed', ...a], {env, encoding: 'utf8', windowsHide: true, timeout: 60000}).stdout), kids = []
  const hang = dir => { const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(dir, 'mr.mjs'), 'fed', 'run'], {env, stdio: 'ignore', windowsHide: true}); kids.push(c); return c }
  process.env.MR_SECRET_BACKEND = 'file'; process.env.MR_ROOT = root
  try {
    mr('init', '--id', 'solo', '--cluster', 'c', '--voters', 'solo', '--congress', 'solo', '--port', String(await port()))
    folder(app, REPO, HANGS); folder(app + '.previous', REPO); writeBuild(app, {commit: B, dirty: false}); await sleep(20); writeBuild(app + '.previous', {commit: A, dirty: false})
    const stuck = hang(app); await until(() => mr('status').error?.code === 'E_TIMEOUT', 'it listens and says nothing', 90000)
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', join(root, 'elsewhere', 'mr.mjs'), 'fed', 'run'], {stdio: 'ignore', windowsHide: true}); kids.push(other)
    const r = await restore(p, readBuild(app + '.previous').installed_at); assert.equal(r.commit, A); assert.equal(readBuild(app).commit, A)
    assert.notEqual(stuck.exitCode ?? stuck.signalCode, null, 'the hung member was ended'); assert.equal(other.exitCode ?? other.signalCode, null, 'a member of another folder was not')
  } finally {
    for (const c of kids) c.kill('SIGKILL'); mr('stop'); if (before === undefined) delete process.env.MR_SECRET_BACKEND; else process.env.MR_SECRET_BACKEND = before; delete process.env.MR_ROOT
    await sleep(2500); rmSync(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 200})
  }
})

test('a real member: sync installs the release and proves it runs; a release that does not run is taken back', {skip: process.platform !== 'win32', timeout: 900000}, async () => {
  const r = repos(d => { for (const f of PARTS) cpSync(join(REPO, f), join(d, f), {recursive: true}) }), root = join(r.dir, 'root'), env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file'}
  const mr = (...a) => { const x = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(r.mine, 'mr.mjs'), 'fed', ...a], {env, encoding: 'utf8', windowsHide: true, timeout: 330000}); return JSON.parse(x.stdout) }
  const at = () => git(r.mine, 'rev-parse', 'HEAD')
  try {
    mr('init', '--id', 'solo', '--cluster', 'c', '--voters', 'solo', '--congress', 'solo', '--port', String(await port()), '--preferred')
    assert.equal(mr('install').commit, r.first); await until(() => mr('status').scheduling, 'scheduler', 60000)
    const c2 = r.commit(); r.tag('fed-v1.0.0'); assert.equal(mr('sync', '--apply').error.code, 'E_NO_SIGNER'); assert.equal(at(), r.first)
    assert.match(mr('signer', 'add', 'rel', ...r.pub.split(' ')).allowed.fingerprint, /^SHA256:/); assert.deepEqual(mr('signer', 'list').map(s => s.name), ['rel'])
    const dry = mr('sync'); assert.deepEqual([dry.applied, dry.blocked, dry.release.commit, dry.running.commit], [false, [], c2, r.first]); assert.equal(at(), r.first)
    const up = mr('sync', '--apply'); assert.equal(up.applied, true, JSON.stringify(up)); assert.equal(up.previous, r.first); assert.equal(mr('status').commit, c2); assert.equal(at(), c2)
    assert.equal(mr('sync', '--apply').up_to_date, true)
    // The command is killed when the new version is in place: the next start finishes the update.
    // A supervisor that the killed command had started may settle it first.
    const settled = () => until(() => !existsSync(join(root, 'state', 'federation-pending.json')) && !mr('status').pending_update, 'settled', 60000)
    const kill = async want => {
      const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(r.mine, 'mr.mjs'), 'fed', 'sync', '--apply'], {env, stdio: 'ignore', windowsHide: true}), ended = new Promise(ok => c.once('exit', ok))
      await until(() => readBuild(join(root, 'app', 'federation')).commit === want, 'installed', 120000); c.kill('SIGKILL'); await ended
    }
    const c2b = r.commit(); r.tag('fed-v1.0.1'); await kill(c2b); assert.equal(existsSync(join(root, 'state', 'federation-pending.json')), true)
    const seen = mr('status'); assert.ok(seen.pending_update?.release === 'fed-v1.0.1' || /update to fed-v1\.0\.1 (was cut off, and mr fed start|is running or being settled)/.test(seen.error?.message), JSON.stringify(seen)); const fin = mr('start'); assert.deepEqual([fin.recovered ?? 'finished', fin.commit], ['finished', c2b], JSON.stringify(fin)); await settled(); assert.equal(at(), c2b)
    // The lease of the killed command still runs: its owner may cancel it.
    const free = () => until(() => { if (!mr('status').scheduling) return false; const held = mr('tasks').filter(x => x.kind === 'member_update' && ['queued', 'claimed'].includes(x.state)); for (const x of held) mr('cancel', x.id); return !held.length }, 'the lock is free', 60000)
    await free()
    // A version whose member ends at once.
    writeFileSync(join(r.dev, 'lib', 'fedcli.mjs'), readFileSync(join(r.dev, 'lib', 'fedcli.mjs'), 'utf8').replace("case 'run': return runNode(paths)", "case 'run': process.exit(0)")); const c3 = r.commit(); r.tag('fed-v1.1.0')
    const bad = mr('sync', '--apply'); assert.equal(bad.error?.code, 'E_ROLLED_BACK', JSON.stringify(bad)); await until(() => mr('status').scheduling, 'scheduler', 60000); assert.equal(mr('tasks').some(x => x.kind === 'member_update' && ['queued', 'claimed'].includes(x.state)), false, 'the lock is free after a rollback'); assert.equal(at(), c2b); assert.notEqual(c3, c2b)
    await kill(c3); await sleep(1000); const back = mr('start'); assert.deepEqual([back.recovered ?? 'rolled_back', back.commit], ['rolled_back', c2b], JSON.stringify(back)); await settled(); assert.equal(at(), c2b)
    await free(); const s = mr('status'); assert.equal(s.commit, c2b); await until(() => mr('status').nodes.solo.commit === c2b, 'recorded'); assert.equal(mr('tasks').some(x => x.kind === 'member_update' && ['queued', 'claimed'].includes(x.state)), false, 'the lock is free')
  } finally {
    mr('stop'); await sleep(2500)
    // A supervisor whose installer was killed while creating it stays behind, suspended, and never runs.
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:MR_ROOT) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; exit 0"], {env, windowsHide: true, stdio: 'ignore'})
    r.end()
  }
})
