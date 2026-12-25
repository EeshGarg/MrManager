// Deterministic owner briefings: schedule, config defaults, content, file output, failure audit. Injected clock only.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {sandbox, T0} from './helpers/sandbox.mjs'
import {briefingConfig, dueKinds, fileName, KINDS} from '../lib/ownerbrief.mjs'

const wrap = (name, fn, opts) => test(name, async () => { const sb = await sandbox({tag: 'mr-ob-', ...opts}); try { await fn(sb) } finally { await sb.cleanup() } })
const at = (iso) => Math.floor(Date.parse(iso) / 1000)
const files = d => { try { return readdirSync(d).filter(f => /^briefing-(morning|evening)-\d{8}T\d{6}Z\.md$/.test(f)).sort() } catch { return [] } }

test('config: enabled only with reports.dir; defaults; bad times fall back; explicit off wins', () => {
  const abs = p => typeof p === 'string' && p.startsWith('/')
  assert.equal(briefingConfig({}, {isAbs: abs}).enabled, false)
  const c = briefingConfig({reports: {dir: '/r'}}, {isAbs: abs})
  assert.deepEqual([c.enabled, c.morning, c.evening], [true, '07:30', '21:00'])
  const d = briefingConfig({reports: {dir: '/r'}, briefings: {morning: '7:3', evening: '22:15', tz: 'Nope/Zone'}}, {isAbs: abs})
  assert.deepEqual([d.morning, d.evening], ['07:30', '22:15'])
  assert.notEqual(d.tz, 'Nope/Zone')
  assert.equal(briefingConfig({reports: {dir: '/r'}, briefings: {enabled: false}}, {isAbs: abs}).enabled, false)
})

test('schedule: fires once per local day per kind at the configured time; late starts are skipped', () => {
  const conf = {enabled: true, morning: '07:30', evening: '21:00', tz: 'UTC'}
  assert.deepEqual(dueKinds(at('2026-12-25T07:29:59Z'), conf, {}), [])
  assert.deepEqual(dueKinds(at('2026-12-25T07:30:00Z'), conf, {}).map(d => [d.kind, d.skipped]), [['morning', false]])
  assert.deepEqual(dueKinds(at('2026-12-25T07:31:00Z'), conf, {morning: '2026-12-25'}), [])
  assert.deepEqual(dueKinds(at('2026-12-25T21:00:00Z'), conf, {morning: '2026-12-25'}).map(d => d.kind), ['evening'])
  // daemon started at 23:00: morning is long past (skipped), evening is 2 h late (still published)
  assert.deepEqual(dueKinds(at('2026-12-25T23:00:00Z'), conf, {}).map(d => [d.kind, d.skipped]), [['morning', true], ['evening', false]])
  assert.deepEqual(dueKinds(at('2026-12-26T00:05:00Z'), conf, {morning: '2026-12-25', evening: '2026-12-25'}), [])
  assert.deepEqual(dueKinds(at('2026-12-25T08:00:00Z'), {...conf, enabled: false}, {}), [])
})

test('schedule honours the zone: 07:30 Detroit is 12:30 UTC in winter', () => {
  const conf = {enabled: true, morning: '07:30', evening: '21:00', tz: 'America/Detroit'}
  assert.deepEqual(dueKinds(at('2026-12-25T12:29:00Z'), conf, {}), [])
  assert.equal(dueKinds(at('2026-12-25T12:30:00Z'), conf, {})[0].kind, 'morning')
  assert.deepEqual(KINDS, ['morning', 'evening'])
  assert.equal(fileName('evening', at('2026-12-25T21:00:05Z')), 'briefing-evening-20261225T210005Z.md')
})

wrap('briefing_now (owner) lists decisions by urgency, usage section, and unavailable sections without inventing numbers', async sb => {
  const core = sb.core(), a = sb.project(core, 'alpha')
  a.call('decision_request', {title: 'calm question', urgency: 'low'})
  a.call('decision_request', {title: 'urgent question', urgency: 'blocking', blocks: ['release']})
  const r = sb.ownerCall(core, 'briefing_now', {kind: 'evening'})
  assert.equal(r.kind, 'evening')
  const md = r.markdown
  assert.match(md, /Open owner decisions \(2\)/)
  assert.ok(md.indexOf('urgent question') < md.indexOf('calm question'))
  assert.match(md, /blocks: release/)
  for (const h of ['Pacing and usage', 'Legislature attendance', 'Stale clients', 'Workers', 'Active leases']) assert.match(md, new RegExp(h))
  assert.match(md, /ESTIMATE/)
  assert.match(md, /Workers\n- none/)
  assert.throws(() => a.call('briefing_now', {}), e => e.code === 'E_FORBIDDEN')
})

wrap('daemon tick writes each briefing once per day into reports.dir; second tick writes nothing', async sb => {
  const dir = join(sb.root, 'reports')
  writeFileSync(sb.paths.configFile, JSON.stringify({...JSON.parse(readFileSync(sb.paths.configFile, 'utf8')), schedule: {events: []}, reports: {dir}, briefings: {tz: 'UTC'}}))
  const core = sb.core()
  const day = new Date((T0 + 86400) * 1000).toISOString().slice(0, 10)
  sb.setClock(at(`${day}T07:00:00Z`)); core.tick()
  assert.equal(files(dir).filter(f => f.includes('morning')).length, 0, 'before 07:30')
  sb.setClock(at(`${day}T07:30:10Z`)); core.tick(); core.tick()
  assert.equal(files(dir).filter(f => f.includes('morning')).length, 1)
  assert.match(readFileSync(join(dir, files(dir).find(f => f.includes('morning'))), 'utf8'), /# MrManager morning briefing/)
  sb.setClock(at(`${day}T21:00:10Z`)); core.tick(); core.tick()
  assert.equal(files(dir).filter(f => f.includes('evening')).length, 1)
  // a restarted daemon does not repeat today's briefings
  const core2 = sb.core(); core2.tick()
  assert.equal(files(dir).filter(f => f.includes('evening')).length, 1)
  assert.equal(files(dir).filter(f => f.includes('morning')).length, 1)
})

wrap('briefings stay off without reports.dir, and write failures are audited (not repeated)', async sb => {
  const core = sb.core()
  const day = new Date((T0 + 86400) * 1000).toISOString().slice(0, 10)
  sb.setClock(at(`${day}T08:00:00Z`)); core.tick()
  assert.equal(core.db.prepare("SELECT count(*) n FROM audit WHERE op LIKE 'briefing.%'").get().n, 0)
  // reports.dir points below a regular file: mkdir fails
  const blocker = join(sb.root, 'blocker'); writeFileSync(blocker, 'x')
  writeFileSync(sb.paths.configFile, JSON.stringify({...JSON.parse(readFileSync(sb.paths.configFile, 'utf8')), schedule: {events: []}, reports: {dir: join(blocker, 'sub')}, briefings: {tz: 'UTC'}}))
  const core2 = sb.core()
  core2.tick(); core2.tick()
  sb.setClock(at(`${day}T21:10:00Z`)); core2.tick(); core2.tick()
  const n = core2.db.prepare("SELECT count(*) n FROM audit WHERE op='briefing.write_failed'").get().n
  assert.equal(n, 2, 'one per kind, handled for the day')
})
