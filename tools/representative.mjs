// MrManager representative tick for this repository. No LLM calls, no timers built from model calls.
//   node tools/representative.mjs [--rep-session ID] [--dry-run]     (or MRM_REP_SESSION=ID)
// Files a no-business legislature_ack with measured capacity ONLY when the caller supplies the id of a live,
// non-keeper AI session of this project. Otherwise it records the unmet obligation and exits 3. Never registers sessions.
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {dirname, join} from 'node:path'
import {decide, PROJECT_ID} from '../lib/representative.mjs'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const dry = argv.includes('--dry-run')
const i = argv.indexOf('--rep-session')
const repSession = (i >= 0 ? argv[i + 1] : process.env.MRM_REP_SESSION) || null

function mr(args) {
  const r = spawnSync(process.execPath, [join(repo, 'mr.mjs'), ...args], {cwd: repo, encoding: 'utf8', timeout: 30000, windowsHide: true})
  if (r.error) throw r.error
  let j; try { j = JSON.parse(r.stdout) } catch { throw new Error('unparseable mr output') }
  if (j && j.ok === false) throw Object.assign(new Error(j.error?.message ?? 'mr error'), {code: j.error?.code})
  return j
}

const rec = {schema: 'mrm.representative-tick/1', project: PROJECT_ID, at: new Date().toISOString(), dry_run: dry}
try {
  const agenda = mr(['legislature_agenda'])
  const plan = decide({agenda, usage: mr(['usage']), pacing: mr(['pacing', '--pool', 'claude']), repSession})
  rec.attendance = plan.attendance; rec.notes = plan.notes; rec.actions = []
  for (const a of plan.actions) {
    const done = {op: a.op, session: a.args.session, capacity: a.args.capacity}
    try { if (dry) done.result = 'dry-run'; else { mr([a.op, JSON.stringify(a.args)]); done.result = 'recorded' } }
    catch (e) { done.result = 'failed'; done.code = e.code ?? null; done.message = e.message; rec.attendance = 'missed' }
    rec.actions.push(done)
  }
} catch (e) { rec.attendance = 'error'; rec.error = e.message; rec.code = e.code ?? null }
process.stdout.write(JSON.stringify(rec) + '\n')
process.exitCode = ['obligation-unmet', 'missed', 'error'].includes(rec.attendance) ? 3 : 0
