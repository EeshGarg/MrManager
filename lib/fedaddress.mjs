// Finds a member again after its network address changed (DHCP). A machine is recognised only by the SSH host key the owner verified for it before,
// never by its address. Nothing is sent to other devices except a connection attempt and the public host key exchange, and ssh checks the key again before it logs in.
import {execFile} from 'node:child_process'
import {connect} from 'node:net'
import {networkInterfaces} from 'node:os'

const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
export const isPrivate = a => { const m = v4.exec(a)?.slice(1).map(Number); return !!m && m.every(x => x < 256) && (m[0] === 10 || (m[0] === 172 && m[1] >= 16 && m[1] < 32) || (m[0] === 192 && m[1] === 168)) }
export const splitTarget = t => { const i = t.lastIndexOf('@'); return {user: t.slice(0, i + 1), host: t.slice(i + 1)} }
const num = a => a.split('.').reduce((s, x) => s * 256 + Number(x), 0)
// Only the private network that holds the member's known address, and only a small one (/24 or smaller): a laptop on someone else's network searches nothing there.
export function localAddresses(host, nets = networkInterfaces()) {
  const out = new Set(), own = new Set()
  for (const n of Object.values(nets).flat()) {
    if (!n || n.internal || (n.family !== 'IPv4' && n.family !== 4) || !isPrivate(n.address)) continue
    own.add(n.address)
    const bits = Number(String(n.cidr).split('/')[1])
    if (!(bits >= 24 && bits <= 30)) continue
    const size = 2 ** (32 - bits), base = num(n.address) - num(n.address) % size
    if (num(host) - num(host) % size !== base) continue
    for (let i = base + 1; i < base + size - 1; i++) out.add([i >>> 24, i >>> 16 & 255, i >>> 8 & 255, i & 255].join('.'))
  }
  return [...out].filter(a => !own.has(a))
}
const listens = (host, port, timeout) => new Promise(ok => {
  const s = connect({host, port}), done = r => { clearTimeout(t); s.destroy(); ok(r) }, t = setTimeout(done, timeout, false)
  s.on('connect', () => done(true)); s.on('error', () => done(false))
})
const text = (cmd, args) => new Promise(ok => execFile(cmd, args, {windowsHide: true, timeout: 20000, maxBuffer: 2 ** 20}, (e, out) => ok(String(out ?? ''))))
// "name type key" lines; comments and @revoked / @cert-authority lines never count as a verified key.
const keys = s => s.split(/\r?\n/).filter(l => l && !/^[#@]/.test(l)).map(l => l.trim().split(/\s+/)).filter(f => f.length >= 3).map(f => ({host: f[0], key: f[1] + ' ' + f[2]}))

export async function findPeer(host, {addresses = localAddresses(host), port = 22, timeout = 800, width = 64, known = h => text('ssh-keygen', ['-F', h]), scan = hs => text('ssh-keyscan', ['-T', '4', ...hs]), open = listens} = {}) {
  if (!isPrivate(host)) return null   // a name is resolved by ssh itself
  if (!addresses.length) return null
  const pinned = new Set(keys(await known(host)).map(k => k.key))
  if (!pinned.size) return null
  const queue = [...addresses], up = []
  await Promise.all(Array.from({length: Math.min(width, queue.length)}, async () => { for (let a; (a = queue.shift());) if (await open(a, port, timeout)) up.push(a) }))
  if (!up.length) return null
  const found = new Set(keys(await scan(up)).filter(k => pinned.has(k.key) && up.includes(k.host)).map(k => k.host))
  return found.has(host) ? host : [...found].sort()[0] ?? null
}
