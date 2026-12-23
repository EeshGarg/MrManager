// Fleet plan: schedule-aware phases, drain plans, per-tick persistence and transition-only notices. Injected clock; no network.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs'
import {join} from 'node:path'
import * as M from '../lib/mrlan.mjs'
import {zonedToDate} from '../lib/briefing.mjs'
import {validate} from '../lib/schema.mjs'
import {sandbox} from './helpers/sandbox.mjs'

const det = s => zonedToDate(`2026-12-22T${s}`, 'America/Detroit').getTime() / 1000
const cfg = () => ({mrlan: {enabled: true, dispatch: 'manual', workers: {bessie: {allowed_classification: 'L2'}, precision: {allowed_classification: 'L2'}}}})
const good = o => JSON.stringify({LogicalProcessors: 16, CpuLoadPercent: 5, TotalMiB: 32000, AvailableMiB: 24000, DiskFreeGiB: 100, ...o})
async function seed(t, outs, c = cfg()) {
  const db = new DatabaseSync(':memory:'); db.exec(M.MIGRATION_SQL)
  await M.createProbe({db, cfg: c, now: () => t, runner: async ([, n]) => outs[n]}).refresh()
  return db
}
const lease = (db, t, o = {}) => db.prepare("INSERT INTO compute_leases(project,job_key,worker,cpus,mem_mb,state,created,heartbeat,expires,classification,job_kind,checkpoint) VALUES(?,?,?,?,?,'active',?,?,?,?,?,?)")
  .run(o.project ?? 'alpha', o.job_key ?? 'j1', 'precision', 2, 1024, t - 100, t, t + 600, 'L1', o.job_kind ?? 'build', 'ck1')

test('21:50 Detroit: scheduled worker is draining with checkpoint-and-redistribute to the always-on worker', async () => {
  const t = det('21:50'), db = await seed(t, {bessie: good(), precision: good()})
  lease(db, t)
  const p = M.fleetPlan(db, cfg(), t)
  assert.equal(p.phases.precision, 'draining'); assert.equal(p.phases.bessie, 'available')
  assert.deepEqual(p.always_on, ['bessie'])
  const d = p.drains.find(x => x.worker === 'precision')
  assert.equal(d.draining, true)
  assert.equal(d.actions[0].action, 'checkpoint_and_redistribute'); assert.equal(d.actions[0].target, 'bessie'); assert.equal(d.actions[0].checkpoint, 'ck1')
  assert.equal(p.drains.some(x => x.worker === 'bessie'), false, 'always-on worker never drains')
})

test('03:00 Detroit: scheduled downtime is offline_expected, never an alert; work is planned off the worker', async () => {
  const t = det('03:00'), db = await seed(t, {bessie: good(), precision: good()})
  lease(db, t)
  const p = M.fleetPlan(db, cfg(), t)
  assert.equal(p.phases.precision, 'offline_expected'); assert.deepEqual(p.alerts, [])
  assert.equal(p.drains[0].actions[0].action, 'checkpoint_and_redistribute')
})

test('mid-window with known telemetry is available and plans nothing', async () => {
  const t = det('12:00'), db = await seed(t, {bessie: good(), precision: good()})
  const p = M.fleetPlan(db, cfg(), t)
  assert.deepEqual(p.phases, {bessie: 'available', precision: 'available'}); assert.deepEqual(p.drains, [])
})

test('unknown CPU or disk telemetry is unknown, not available, and alerts as trouble only inside the window', async () => {
  const t = det('12:00')
  for (const bad of [{LogicalProcessors: null, CpuLoadPercent: null}, {DiskFreeGiB: null}]) {
    const db = await seed(t, {bessie: good(bad), precision: good()})
    const p = M.fleetPlan(db, cfg(), t)
    assert.equal(p.phases.bessie, 'unknown', JSON.stringify(bad)); assert.notEqual(p.phases.bessie, 'available')
  }
  const db = await seed(t, {bessie: good({LogicalProcessors: null, CpuLoadPercent: null}), precision: good()})
  assert.deepEqual(M.fleetPlan(db, cfg(), t).alerts, [{worker: 'bessie', state: 'unknown_capacity'}])
  const db2 = await seed(t, {bessie: good(), precision: new Error('x')})   // runner returns an Error object: unparseable => unreachable
  assert.equal(M.fleetPlan(db2, cfg(), t).phases.precision, 'unknown')
})

test('transitions fire only on a phase change; an unseen worker counts as available', () => {
  assert.deepEqual(M.fleetTransitions({}, {a: 'available'}), [])
  assert.deepEqual(M.fleetTransitions({a: 'available'}, {a: 'draining'}), [{worker: 'a', from: 'available', to: 'draining'}])
  assert.deepEqual(M.fleetTransitions({a: 'draining'}, {a: 'draining'}), [])
})

test('fleet_plan op is project-scoped: other projects are counted, never named; schema rejects arguments', async () => {
  const t = det('21:50'), db = await seed(t, {bessie: good(), precision: good()})
  lease(db, t, {project: 'alpha', job_key: 'a1'}); lease(db, t, {project: 'beta', job_key: 'b1'})
  assert.equal(M.OPS_FRAGMENT.fleet_plan.auth, 'project'); assert.notEqual(M.OPS_FRAGMENT.fleet_plan.mutation, true)
  assert.throws(() => validate(M.OPS_FRAGMENT.fleet_plan.input, {command: 'x'}), {code: 'E_INVALID'})
  const h = M.createHandlers({db, cfg: cfg(), now: () => t}), r = h.fleet_plan({project: 'alpha'}), d = r.drains[0]
  assert.deepEqual(d.actions.map(a => a.job_key), ['a1']); assert.equal(d.other_projects_actions, 1)
  assert.equal(JSON.stringify(r).includes('beta'), false); assert.equal(JSON.stringify(r).includes('b1'), false)
})

test('daemon tick persists the plan and publishes a sanitized notice only on a transition', async () => {
  const sb = await sandbox({tag: 'mr-fleet-'})
  try {
    const ch = join(sb.root, 'chan'); mkdirSync(ch, {recursive: true})
    const cp = join(sb.root, 'config', 'config.json'), c = JSON.parse(readFileSync(cp, 'utf8'))
    writeFileSync(cp, JSON.stringify({...c, channel: {dir: ch}, mrlan: cfg().mrlan}))
    const core = sb.core(), t0 = det('12:00')
    const put = t => { for (const n of ['bessie', 'precision']) core.db.prepare('INSERT INTO compute_workers(name,state,json,seen) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET state=excluded.state,json=excluded.json,seen=excluded.seen')
      .run(n, 'ok', JSON.stringify({reachable: true, cpu_visible: 16, cpu_load: 5, mem_total: 32000, mem_available: 24000, disk_free: 100000}), t) }
    const notices = () => existsSync(join(ch, 'mrm')) ? readdirSync(join(ch, 'mrm')).filter(f => f.includes('fleet')) : []
    sb.setClock(t0); put(t0); core.tick()
    assert.equal(notices().length, 0)
    const t1 = det('21:50'); sb.setClock(t1); put(t1); core.tick(); core.tick()
    const ns = notices(); assert.equal(ns.length, 1, 'one notice for one transition, not one per tick')
    const body = readFileSync(join(ch, 'mrm', ns[0]), 'utf8')
    assert.match(body, /draining/); assert.doesNotMatch(body, /bessie|precision|[A-Za-z]:\\|\d+\.\d+\.\d+\.\d+/)
    const st = JSON.parse(readFileSync(join(sb.paths.state, 'daemon-state.json'), 'utf8'))
    assert.equal(st.fleet.phases.precision, 'draining'); assert.equal(st.fleet.plan.computed_at, t1)
  } finally { await sb.cleanup() }
})
