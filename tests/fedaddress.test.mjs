import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {createServer} from 'node:net'
import {findPeer, isPrivate, localAddresses, splitTarget} from '../lib/fedaddress.mjs'
import {tunnel, tunnelArgs} from '../lib/fedcli.mjs'

const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (f()) return; await new Promise(r => setTimeout(r, 50)) } assert.fail('timeout: ' + what) }
const KEY = 'ssh-ed25519 AAAAgood', OTHER = 'ssh-ed25519 AAAAother', T = {peer: 'p', target: 'u@10.9.0.8', port: 9, peer_port: 1}
const world = at => { const seen = []; return {seen, opts: {addresses: Object.keys(at), known: async h => `# Host ${h} found\n${h} ${KEY}\n`, open: async a => { seen.push(a); return at[a] !== null }, scan: async hs => hs.map(h => `${h} ${at[h]}`).join('\n')}} }
const sshThatSays = (m, runs, when = () => true) => (cmd, args) => { const c = Object.assign(new EventEmitter(), {stderr: new EventEmitter(), pid: 1, kill() {}}); runs.push(args); if (when(args)) setImmediate(() => { c.stderr.emit('data', m); c.emit('exit') }); return c }
const member = (logs = []) => ({port: 1, sshExit: {}, log: (e, d) => logs.push([e, d])})

test('a moved member is found by its host key; another device at any address never is', async () => {
  assert.equal(await findPeer('10.9.0.8', world({'10.9.0.8': OTHER, '10.9.0.51': KEY, '10.9.0.150': OTHER}).opts), '10.9.0.51')
  assert.equal(await findPeer('10.9.0.8', world({'10.9.0.8': OTHER, '10.9.0.150': OTHER, '10.9.0.7': null}).opts), null)
  assert.equal(await findPeer('10.9.0.8', world({'10.9.0.8': KEY, '10.9.0.51': KEY}).opts), '10.9.0.8', 'the known address wins')
})
test('without a verified key nothing is searched; a revoked key does not count', async () => {
  for (const known of [async () => '', async h => `@revoked ${h} ${KEY}\n`]) { const w = world({'10.9.0.51': KEY}); assert.equal(await findPeer('10.9.0.8', {...w.opts, known}), null); assert.deepEqual(w.seen, []) }
  const w = world({'10.9.0.51': KEY}); assert.equal(await findPeer('member.example', w.opts), null); assert.deepEqual(w.seen, [], 'only private addresses')
})
test('a key reported for an address that was not asked is ignored', async () => {
  assert.equal(await findPeer('10.9.0.8', {...world({'10.9.0.150': OTHER}).opts, scan: async () => `10.9.0.99 ${KEY}`}), null)
})
test('only the small private network of the known address is searched, without this machine', async () => {
  const nic = (address, bits, extra = {}) => ({address, cidr: address + '/' + bits, family: 'IPv4', internal: false, ...extra})
  const nets = {lan: [nic('10.9.0.2', 24)], second: [nic('192.168.7.4', 24)], virtual: [nic('172.20.0.1', 20)], lo: [nic('127.0.0.1', 8, {internal: true})], wan: [nic('8.8.8.8', 24)], six: [{address: 'fe80::1', cidr: 'fe80::1/64', family: 'IPv6', internal: false}]}, a = localAddresses('10.9.0.8', nets)
  assert.ok(a.every(x => x.startsWith('10.9.0.'))); for (const away of ['10.8.0.8', '172.20.0.9', '8.8.8.9']) assert.deepEqual(localAddresses(away, nets), [], 'not on that network: ' + away)
  const w = world({}); assert.equal(await findPeer('10.9.0.8', w.opts), null); assert.deepEqual(w.seen, [])
  assert.equal(a.length, 253); assert.ok(a.includes('10.9.0.1') && a.includes('10.9.0.254')); assert.ok(!a.includes('10.9.0.2') && !a.includes('10.9.0.255'))
  assert.ok(isPrivate('172.31.0.1') && !isPrivate('172.32.0.1') && !isPrivate('10.0.0.999')); assert.deepEqual(splitTarget('u@10.9.0.8'), {user: 'u@', host: '10.9.0.8'})
})
test('the link follows a moved member and still demands the original host key', async () => {
  const runs = [], logs = [], asked = []
  const stop = tunnel(member(logs), T, {run: sshThatSays('ssh: connect to host port 22: Connection timed out', runs, a => a.at(-1) === T.target), find: async h => { asked.push(h); return '10.9.0.51' }})
  try { await until(() => runs.length === 3, 'third attempt') } finally { stop() }
  assert.deepEqual(asked, ['10.9.0.8']); assert.equal(runs[2].at(-1), 'u@10.9.0.51')
  assert.ok(runs[2].includes('HostKeyAlias=10.9.0.8') && runs[2].includes('StrictHostKeyChecking=yes')); assert.ok(!runs[0].some(a => a.startsWith('HostKeyAlias')))
  assert.equal(logs.filter(l => l[0] === 'peer_moved').length, 1); assert.ok(!JSON.stringify(logs).includes('10.9.0.51'), 'no address in the log')
})
test('back to the first address: at once when the search sees it there, and also when the search finds nothing', async () => {
  for (const second of ['10.9.0.8', null]) {
    const runs = [], answers = ['10.9.0.51', second]
    const stop = tunnel(member(), T, {run: sshThatSays('No route to host', runs), search: 0, find: async () => answers.length ? answers.shift() : null})
    try { await until(() => runs.length === 5, 'fifth attempt') } finally { stop() }
    assert.deepEqual(runs.map(a => a.at(-1).split('.').at(-1)), ['8', '8', '51', '51', '8']); assert.ok(!runs[4].some(a => a.startsWith('HostKeyAlias')))
  }
})
test('a refused login is not a move: no search', async () => {
  let asked = 0; const runs = []
  const stop = tunnel(member(), T, {run: sshThatSays('Permission denied (publickey).', runs), find: async () => { asked++ }})
  try { await until(() => runs.length === 3, 'three attempts') } finally { stop() }
  assert.equal(asked, 0)
})
test('a member that is off is searched for once per interval, and the usual retry goes on', async () => {
  let asked = 0; const runs = []
  const stop = tunnel(member(), T, {run: sshThatSays('Host key verification failed.', runs), find: async () => { asked++; throw Error('x') }})
  try { await until(() => runs.length === 4, 'four attempts') } finally { stop() }
  assert.equal(asked, 1)
})
test('the real port check finds a listener and gives up on a closed port', async () => {
  const s = createServer(c => c.destroy()); await new Promise(r => s.listen(0, '127.0.0.1', r))
  const base = {addresses: ['127.0.0.1'], known: async h => `${h} ${KEY}`, scan: async () => `127.0.0.1 ${KEY}`, port: s.address().port}
  assert.equal(await findPeer('10.9.0.8', base), '127.0.0.1'); await new Promise(r => s.close(r)); assert.equal(await findPeer('10.9.0.8', base), null)
  assert.ok(tunnelArgs({...T, alias: 'a'}, 3).includes('HostKeyAlias=a'))
})
