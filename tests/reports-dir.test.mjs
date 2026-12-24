// Optional reports.dir: the sanitized hourly self-evaluation is also written to a configured directory. Off by default.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, readdirSync, writeFileSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {sandbox} from './helpers/sandbox.mjs'

const wrap = (name, fn) => test(name, async () => { const sb = await sandbox({tag: 'mr-rep-'}); try { await fn(sb) } finally { await sb.cleanup() } })
const list = d => { try { return readdirSync(d).filter(f => /^hourly-utilization-self-evaluation-.*\.md$/.test(f)) } catch { return [] } }
const setCfg = (sb, patch) => writeFileSync(sb.paths.configFile, JSON.stringify({...JSON.parse(readFileSync(sb.paths.configFile, 'utf8')), schedule: {events: []}, ...patch}))

wrap('reports.dir writes the hourly report once per hour, with no channel configured', async sb => {
  const dir = join(sb.root, 'reports', 'nested')
  setCfg(sb, {reports: {dir}})
  const core = sb.core()
  sb.hour(0); core.tick()
  const files = list(dir)
  assert.equal(files.length, 1)
  assert.match(readFileSync(join(dir, files[0]), 'utf8'), /self-evaluation/)
  core.tick(); assert.equal(list(dir).length, 1, 'once per hour')
})

wrap('reports.dir is off by default and a relative path is ignored', async sb => {
  const core = sb.core(); sb.hour(0); core.tick()
  setCfg(sb, {reports: {dir: 'relative-reports'}})
  const core2 = sb.core(); sb.hour(1); core2.tick()
  assert.deepEqual(list(join(process.cwd(), 'relative-reports')), [])
  assert.deepEqual(list(join(sb.root, 'relative-reports')), [])
})
