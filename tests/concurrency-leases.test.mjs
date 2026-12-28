// Multi-process race tests for lib/leases.mjs: capacity / memory reserve, browser single-holder rule, release / expiry / promotion races.
// Children share one temp SQLite DB and are released together by a barrier. Hardware sample is injected (10240 MiB total and free,
// 2048 MiB reserve => exactly four 2048 MiB leases fit). Sandbox only; each test is bounded well under 60 s.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as leases from '../lib/leases.mjs'
import {race, tmpStore, rng} from './helpers/conc.mjs'

const NOW = 2_000_000, TOTAL = 10240, CAP_ACTIVE = (TOTAL - leases.RESERVE_MIB) / 2048   // 4
const wrap = (name, fn) => test(name, {timeout: 600000}, async () => { const st = tmpStore(); try { st.db.exec('DELETE FROM browser_hold'); st.db.exec("INSERT INTO browser_hold VALUES(1,0,'test',NULL,0)"); await fn(st) } finally { st.cleanup() } })
const job = (w, ops, now = NOW) => ({mode: 'lease-ops', args: {project: 'lp' + w, session: 's' + w, now, ops}})
const req = (extra = {}) => ({op: 'request', ...extra})
const live = db => db.prepare("SELECT COALESCE(SUM(mem_mib),0) mem, COUNT(*) n FROM leases WHERE state IN ('active','yield_requested')").get()
const byState = db => Object.fromEntries(db.prepare('SELECT state, COUNT(*) n FROM leases GROUP BY state').all().map(r => [r.state, r.n]))
const decisions = out => out.map(o => o[0].r.v.decision)
const memInvariant = out => { for (const o of out.flat()) assert.ok(o.inv.mem + leases.RESERVE_MIB <= TOTAL, `memory reserve breached: live ${o.inv.mem} MiB`) }

wrap('admission race: 8 processes ask for 2048 MiB each, 3 rounds: exactly 4 granted, 4 queued, reserve never breached', async st => {
  for (let round = 0; round < 3; round++) {
    st.db.exec('DELETE FROM leases')
    const out = await race(Array.from({length: 8}, (_, w) => job(w, [req()])), st.env)
    const d = decisions(out)
    assert.equal(d.filter(x => x === 'granted').length, CAP_ACTIVE, d.join())
    assert.equal(d.filter(x => x === 'queued').length, 8 - CAP_ACTIVE)
    const l = live(st.db)
    assert.equal(l.mem, CAP_ACTIVE * 2048); assert.ok(l.mem + leases.RESERVE_MIB <= TOTAL)
    memInvariant(out)
    const positions = out.map(o => o[0].r.v.position).filter(Boolean).sort()
    assert.deepEqual(positions, [1, 2, 3, 4], 'queue positions are unique and dense')
  }
})

wrap('release and promotion race: holders release while queued requesters renew; nobody lost, never over capacity, queue drains in full', async st => {
  const out = await race(Array.from({length: 8}, (_, w) => job(w, [req()])), st.env)
  const roles = out.map((o, w) => ({w, id: o[0].r.v.lease.id, granted: o[0].r.v.decision === 'granted'}))
  {
    const jobs = roles.map(r => job(r.w, r.granted ? [{op: 'release', id: r.id}, {op: 'release', id: r.id}] : [{op: 'renew', id: r.id}, {op: 'renew', id: r.id}], NOW + 5))
    const o2 = await race(jobs, st.env)
    memInvariant(o2)
    for (const o of o2.flat()) assert.equal(o.r.ok, true, JSON.stringify(o.r))
  }
  assert.deepEqual(byState(st.db), {released: 4, active: 4}, 'every released lease released once; every queued lease promoted exactly once')
  assert.equal(live(st.db).mem, 4 * 2048)
})

wrap('expiry race: 4 leases expire while 8 processes request: the expired are reclaimed once and exactly 4 new grants fit', async st => {
  for (let w = 0; w < 4; w++) assert.equal(leases.request(st.db, {project: 'seed' + w, now: NOW, sample: {mem_total_bytes: TOTAL * 1048576, mem_free_bytes: TOTAL * 1048576, cpu_load: 0, disk_free_mib: 1e6}, priority: 3, purpose: 'seed', mem_mib: 2048, ttl_s: 10}).decision, 'granted')
  const out = await race(Array.from({length: 8}, (_, w) => job(w, [req()], NOW + 10)), st.env)
  const d = decisions(out)
  assert.equal(d.filter(x => x === 'granted').length, CAP_ACTIVE, d.join())
  assert.deepEqual(byState(st.db), {expired: 4, active: 4, queued: 4})
  assert.equal(st.db.prepare("SELECT COUNT(*) n FROM leases WHERE state='expired' AND end_reason='ttl' AND ended=?").get(NOW + 10).n, 4)
  memInvariant(out)
})

wrap('browser slot: 6 processes request the single browser lease, 3 rounds: one holder, the rest wait; release promotes exactly one', async st => {
  for (let round = 0; round < 3; round++) {
    st.db.exec('DELETE FROM leases')
    const out = await race(Array.from({length: 6}, (_, w) => job(w, [req({class: 'browser', mem_mib: 100})])), st.env)
    const d = decisions(out)
    assert.equal(d.filter(x => x === 'granted').length, 1, d.join())
    const queued = out.map(o => o[0].r.v).filter(v => v.decision === 'queued')
    assert.equal(queued.length, 5); for (const q of queued) assert.ok(q.reasons.includes('browser_concurrency'), q.reasons.join())
    assert.equal(live(st.db).n, 1)
    // Holder releases while everyone else renews at once: the freed slot goes to exactly one of them.
    const holder = out.findIndex(o => o[0].r.v.decision === 'granted'), hid = out[holder][0].r.v.lease.id
    const jobs = out.map((o, w) => w === holder ? job(w, [{op: 'release', id: hid}], NOW + 1) : job(w, [{op: 'renew', id: o[0].r.v.lease.id}], NOW + 1))
    const o2 = await race(jobs, st.env)
    for (const o of o2.flat()) assert.ok(o.inv.browser <= 1, 'two live browser leases observed')
    assert.deepEqual(byState(st.db), {released: 1, active: 1, queued: 4})
  }
})

wrap('browser hold ON: 4 concurrent browser requests are all denied with browser_hold and no lease is created', async st => {
  st.db.prepare('UPDATE browser_hold SET hold=1 WHERE id=1').run()
  const denied = await race(Array.from({length: 4}, (_, w) => job(w, [req({class: 'browser', mem_mib: 100})])), st.env)
  assert.deepEqual(decisions(denied), Array(4).fill('denied'))
  for (const o of denied) assert.deepEqual(o[0].r.v.reasons, ['browser_hold'])
  assert.equal(live(st.db).n, 0)
})

wrap('churn: 8 processes x 40 seeded request/renew/release ops with skewed clocks (320 ops/round, 3 rounds): invariants hold at every observation', async st => {
  let observed = 0
  for (let round = 0; round < 3; round++) {
    st.db.exec('DELETE FROM leases')
    const jobs = Array.from({length: 8}, (_, w) => {
      const r = rng(1000 * round + w + 1)
      let clock = NOW + w * 2
      const ops = []
      for (let i = 0; i < 40; i++) {
        clock += Math.floor(r() * 6)
        const k = r()
        if (k < 0.5) ops.push(req({now: clock, class: r() < 0.3 ? 'browser' : 'general', mem_mib: [512, 1024, 2048, 3072][Math.floor(r() * 4)], ttl_s: 10 + Math.floor(r() * 25), priority: Math.floor(r() * 6)}))
        else if (k < 0.8) ops.push({op: 'renew', id: 'last', now: clock, ttl_s: 10 + Math.floor(r() * 25)})
        else ops.push({op: 'release', id: 'last', now: clock})
      }
      return job(w, ops)
    })
    const out = await race(jobs, st.env)
    for (const o of out.flat()) {
      observed++
      assert.ok(o.inv.mem + leases.RESERVE_MIB <= TOTAL, `reserve breached: ${o.inv.mem}`)
      assert.ok(o.inv.browser <= 1, 'more than one live browser lease')
      assert.ok(o.r.ok || ['E_NOT_FOUND', 'E_INVALID'].includes(o.r.code), 'unexpected failure ' + JSON.stringify(o.r))
    }
    const l = live(st.db); assert.ok(l.mem + leases.RESERVE_MIB <= TOTAL)
    for (const s of Object.keys(byState(st.db))) assert.ok(['active', 'queued', 'released', 'expired', 'reclaimed', 'cancelled', 'yield_requested'].includes(s), s)
    assert.ok(st.db.prepare("SELECT COUNT(*) n FROM leases WHERE class='browser' AND state IN ('active','yield_requested')").get().n <= 1)
  }
  assert.ok(observed >= 900, 'observations: ' + observed)
})
