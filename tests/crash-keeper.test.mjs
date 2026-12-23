// Keeper vs a daemon that dies and returns: bounded backoff 5 s -> 60 s, recovery on return, reset after recovery.
// Injected clock and sleep (no real waiting), fake daemon client. Plus one regression for an off-loopback discovery endpoint.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, existsSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {run, status, defaultClient, BACKOFF_START_MS, BACKOFF_CAP_MS, INTERVAL_MS} from '../lib/keeper.mjs'

const P = {id: 'demo-crash01', root: '/work/demo'}
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'keeper-crash-')); return {d, done: () => rmSync(d, {recursive: true, force: true})} }

function world() {
  const w = {t: Date.parse('2030-01-01T00:00:00Z'), up: true, sessions: new Set(), waits: [], log: []}
  const down = () => Object.assign(Error('down'), {code: 'E_UNAVAILABLE'})
  w.client = {
    discovery: () => ({version: '1', api: {endpoint: 'http://127.0.0.1:48740/v1'}}),   // stale discovery.json keeps claiming the daemon
    ping: async () => w.up,
    register: async (d, {session}) => { if (!w.up) throw down(); w.sessions.add(session); w.log.push('register'); return {status: 'REGISTERED'} },
    heartbeat: async (d, a) => { if (!w.up) throw down(); if (!w.sessions.has(a.session)) throw Object.assign(Error('x'), {code: 'E_NOT_REGISTERED'}); w.log.push('heartbeat'); return {} },
  }
  w.now = () => w.t
  w.sleep = async ms => { w.waits.push(ms); w.t += ms }
  return w
}

test('daemon dies: backoff doubles 5->10->20->40->60 and stays capped; recovery re-registers; the next failure restarts at 5 s', async () => {
  const t = tmp()
  try {
    const w = world()
    let cycles = 0
    // Scripted outage: up for 2 cycles, down for 8, up for 3 (daemon restarted with an empty session table), down again for 2.
    const script = [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0]
    const baseSleep = w.sleep
    w.client.ping = async () => { w.up = !!script[Math.min(cycles, script.length - 1)]; if (cycles === 10) w.sessions.clear()  /* restarted daemon has no sessions */; cycles++; return w.up }
    const r = await run({lockDir: t.d, project: P, client: w.client, now: w.now, sleep: baseSleep, alive: () => false, maxCycles: script.length})
    assert.equal(r.started, true); assert.equal(r.cycles, script.length)
    const S = BACKOFF_START_MS, C = BACKOFF_CAP_MS
    // waits are recorded after every cycle except the last (maxCycles ends the loop before sleeping)
    assert.deepEqual(w.waits, [
      INTERVAL_MS, INTERVAL_MS,                           // healthy: steady interval
      S, 2 * S, 4 * S, 8 * S, C, C, C, C,                 // outage: 5 10 20 40 60 60 60 60 (never above the cap)
      INTERVAL_MS, INTERVAL_MS, INTERVAL_MS,              // recovered: back to the steady interval
      S,                                                   // second outage restarts at 5 s, not at the cap
    ])
    assert.ok(Math.max(...w.waits) <= Math.max(INTERVAL_MS, C))
    assert.equal(w.log.filter(x => x === 'register').length, 2, 'registered at first start and again after the daemon returned with no sessions')
    // The state file the status command reads shows the final failed cycle with its backoff, and no lock is left behind.
    const s = status(t.d, {now: w.now, alive: () => false}).keepers[0]
    assert.equal(s.last_result, 'E_UNAVAILABLE'); assert.equal(s.backoff_ms, 2 * S)
    assert.equal(s.registered, false)
    assert.equal(existsSync(join(t.d, `keeper-${P.id}.lock`)), false)
  } finally { t.done() }
})

test('daemon dies mid-heartbeat: E_UNAVAILABLE clears registration so the keeper re-registers (not just re-heartbeats) on return', async () => {
  const t = tmp()
  try {
    const w = world()
    let n = 0
    const plan = ['ok', 'ok', 'die-in-heartbeat', 'down', 'back', 'ok']
    w.client.ping = async () => { const p = plan[Math.min(n, plan.length - 1)]; return p !== 'down' && p !== 'die-in-heartbeat' ? true : p === 'die-in-heartbeat' }
    const hb = w.client.heartbeat
    w.client.heartbeat = async (d, a) => { const p = plan[Math.min(n, plan.length - 1)]; if (p === 'die-in-heartbeat') throw Object.assign(Error('x'), {code: 'E_UNAVAILABLE'}); return hb(d, a) }
    const reg = w.client.register
    w.client.register = async (d, a) => { const p = plan[Math.min(n, plan.length - 1)]; if (p === 'back') w.sessions.clear(); return reg(d, a) }
    const sleep = async ms => { w.waits.push(ms); n++; w.t += ms }
    await run({lockDir: t.d, project: P, client: w.client, now: w.now, sleep, alive: () => false, maxCycles: plan.length})
    assert.equal(w.log.filter(x => x === 'register').length, 2)
    assert.equal(w.waits[2], BACKOFF_START_MS, 'first failure after a healthy stretch starts at 5 s')
    assert.equal(w.waits[3], 2 * BACKOFF_START_MS)
  } finally { t.done() }
})

test('regression: the keeper client never uses a discovery endpoint that is not loopback http (project key must not be redirected)', () => {
  const t = tmp()
  try {
    const paths = {discovery: join(t.d, 'discovery.json')}
    const c = defaultClient(paths, {id: 'p', root: '/x'})
    const put = ep => writeFileSync(paths.discovery, JSON.stringify({api: {endpoint: ep}}))
    for (const bad of ['http://evil.example/v1', 'https://127.0.0.1:48740/v1', 'http://127.0.0.1.evil.example:80/v1', 'http://127.0.0.1:99999/v1',
      'http://127.0.0.1:0/v1', 'http://127.0.0.1:48740/v1/../x', 'http://user@127.0.0.1:48740/v1', 'http://127.0.0.1:48740/v2', 42, null, {}]) {
      put(bad); assert.equal(c.discovery(), null, JSON.stringify(bad))
    }
    put('http://127.0.0.1:48740/v1'); assert.equal(c.discovery().api.endpoint, 'http://127.0.0.1:48740/v1')
    put('http://127.0.0.1:51234/v1'); assert.ok(c.discovery())
  } finally { t.done() }
})
