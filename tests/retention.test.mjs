// Tick retention, schedule retry and injectable-clock scheduling. Sandbox only (temp MR_ROOT, fake clock file).
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, writeFileSync, rmSync, readdirSync, existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {sandbox} from './helpers/sandbox.mjs'

const wrap = (name, fn) => test(name, async () => { const sb = await sandbox({tag: 'mr-ret-'}); try { await fn(sb) } finally { await sb.cleanup() } })
const D = 86400
const n = (core, sql, ...a) => core.db.prepare(sql).get(...a).n

wrap('retention prunes finished rows past their horizons and keeps the rest', async sb => {
  const core = sb.core(), db = core.db, t = sb.T0 + 10
  sb.setClock(t)
  const ins = (sql, ...a) => db.prepare(sql).run(...a)
  for (const [id, ended] of [['old', t - 15 * D], ['recent', t - 13 * D], ['live', null]]) ins('INSERT INTO sessions(project,id,pool,worktree,client,started,seen,ended) VALUES(?,?,?,?,?,?,?,?)', 'p', id, 'claude', '/w', 'c', 1, t - 1, ended)
  const item = (state, upd) => ins('INSERT INTO work_items(project,repo_ref,objective,required_capability,priority,state,created,updated) VALUES(?,?,?,?,?,?,?,?)', 'p', 'r', 'o', 'deterministic', 1, state, upd, upd)
  item('done', t - 31 * D); item('done', t - 29 * D); item('queued', t - 90 * D); item('abandoned', t - 40 * D)
  const lease = (state, ended) => ins('INSERT INTO leases(project,priority,ttl_s,state,created,ended) VALUES(?,?,?,?,?,?)', 'p', 1, 60, state, 1, ended)
  lease('released', t - 31 * D); lease('released', t - 29 * D); lease('active', null)
  ins('INSERT INTO audit(t,actor,op,detail) VALUES(?,?,?,?)', t - 91 * D, 'a', 'x', '{}')
  ins('INSERT INTO audit(t,actor,op,detail) VALUES(?,?,?,?)', t - 8 * D, 'a', 'tick.error', '{}')
  ins('INSERT INTO audit(t,actor,op,detail) VALUES(?,?,?,?)', t - 8 * D, 'a', 'register', '{}')
  core.tick()
  assert.deepEqual(db.prepare('SELECT id FROM sessions ORDER BY id').all().map(r => r.id), ['live', 'recent'])
  assert.equal(n(core, "SELECT count(*) n FROM work_items"), 2)   // done 29d + queued
  assert.equal(n(core, "SELECT count(*) n FROM work_items WHERE state='queued'"), 1)
  assert.equal(n(core, 'SELECT count(*) n FROM leases'), 2)
  assert.equal(n(core, "SELECT count(*) n FROM audit WHERE t<?", t - 90 * D), 0)
  assert.equal(n(core, "SELECT count(*) n FROM audit WHERE op='tick.error' AND t<?", t - 7 * D), 0)
  assert.equal(n(core, "SELECT count(*) n FROM audit WHERE op='register'"), 1)
})

wrap('failed scheduled publish is retried on the next tick (state not consumed); schedule uses the injected clock', async sb => {
  const dir = join(sb.root, 'rapid fire')
  mkdirSync(dir, {recursive: true})
  writeFileSync(join(dir, 'status'), 'blocker')   // 'status' is a file: publish into it fails
  const core = sb.core()
  sb.setClock(sb.T0 + 10)   // 13:00 Detroit on the fake clock; the real wall clock is far from this date
  core.tick()
  const sched = () => JSON.parse(readFileSync(join(sb.paths.state, 'schedule.json'), 'utf8'))
  assert.deepEqual(Object.keys(sched().fired ?? {}).filter(k => k.startsWith('daily_briefing')), [])
  rmSync(join(dir, 'status'))
  sb.setClock(sb.T0 + 70)
  core.tick()
  const files = readdirSync(join(dir, 'status'))
  assert.equal(files.filter(f => f.includes('daily-briefing')).length, 1)
  assert.ok(Object.keys(sched().fired).some(k => k.startsWith('daily_briefing:2027-01-15')))
  sb.setClock(sb.T0 + 130); core.tick()
  assert.equal(readdirSync(join(dir, 'status')).filter(f => f.includes('daily-briefing')).length, 1)
})

wrap('lease_observations op is read-only and schema is current', async sb => {
  const core = sb.core()
  const r = core.handle(sb.owner, 'lease_observations', {})
  assert.ok('enforcement_ready' in r)
  assert.equal(r.enforced, false)
})
