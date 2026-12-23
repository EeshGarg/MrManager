// Harness for install-edge tests: a sandboxed MR_ROOT at an arbitrary (awkward) path. Never touches live paths:
// MR_ROOT makes paths.sandbox true (no registry, no PATH edits), config pins a non-live port, secrets use the file backend.
import {mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:net'
import {resolvePaths} from '../../lib/paths.mjs'

const LIVE_PORT = 48740
const freePort = () => new Promise((ok, fail) => {
  const s = createServer(); s.on('error', fail)
  s.listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => ok(port === LIVE_PORT ? freePort() : port)) })
})
export const readManifest = p => JSON.parse(readFileSync(join(p.app, 'install.json'), 'utf8'))

// segments: extra path components below a fresh temp dir (e.g. ['with space', "it's", 'ünï']).
export async function edgeRoot(segments = [], {tag = 'mr-edge-'} = {}) {
  const base = mkdtempSync(join(tmpdir(), tag))
  const root = join(base, ...segments)
  mkdirSync(join(root, 'config'), {recursive: true})
  mkdirSync(join(root, 'data'), {recursive: true})
  const port = await freePort()
  writeFileSync(join(root, 'config', 'paths.json'), JSON.stringify({data: join(root, 'data')}))
  writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({port}))
  const env = {...process.env, MR_ROOT: root, MR_SECRET_BACKEND: 'file', APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'), MR_HOME_OVERRIDE: join(root, 'home')}
  const paths = resolvePaths(env)
  if (!paths.sandbox || !paths.db.startsWith(root) || port === LIVE_PORT) throw Error('sandbox escaped')
  return {base, root, port, env, paths, async cleanup() { rmSync(base, {recursive: true, force: true, maxRetries: 8, retryDelay: 200}) }}
}

export async function withEdge(segments, fn, o) {
  const e = await edgeRoot(segments, o)
  const saved = {}
  for (const k of ['MR_ROOT', 'MR_SECRET_BACKEND', 'MR_HOME_OVERRIDE', 'APPDATA', 'LOCALAPPDATA']) { saved[k] = process.env[k]; process.env[k] = e.env[k] }
  try { await fn(e) } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v
    await e.cleanup()
  }
}

// A minimal "source tree": install copies only FILES present, and migrateDb uses the installer's own lib.
export function stubSource(dir, tag = 'src') {
  mkdirSync(dir, {recursive: true})
  writeFileSync(join(dir, 'mr.mjs'), `console.log(JSON.stringify({running: true, tag: '${tag}'}))\n`)
  writeFileSync(join(dir, 'package.json'), '{"name":"stub"}')
  return dir
}
export {existsSync}
