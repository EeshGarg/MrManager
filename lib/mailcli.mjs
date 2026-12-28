// `mr mail ...`: the owner's controls for the mail worker, its notices, and its Windows schedule (docs/MAIL.md).
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {freemem} from 'node:os'
import {join} from 'node:path'
import {call, registerHere, tokenFor} from './client.mjs'
import {discoverProject} from './identity.mjs'
import {connect, serverSpec} from './mailgmail.mjs'
import {runClaude} from './mailclaude.mjs'
import * as W from './mailworker.mjs'

const fail = (code, msg) => Object.assign(new Error(msg), {code})
export const TASK = 'MrManager Mail'
export const MAIL_HELP = `mr mail: drafts replies to new company mail. It never sends; you press Send in Gmail.
  Go:    mr mail on                 start working            mr mail run          check now
         mr mail run --dry          show one result, save nothing (works while off)
         mr mail retry REF          try an email again       mr mail limit N      Claude runs per day (0-100)
  Brake: mr mail stop               stop now, even mid-email mr mail off          start and save nothing new
         mr mail pause 2h           pause (30m, 2h, 1d)      mr mail resume
         mr mail lane NAME off|on   one kind of mail only    mr mail skip REF     leave one email alone
  Look:  mr mail status             mr mail show REF         mr mail log
  Timer: mr mail schedule [--apply] check every 15 minutes   mr mail unschedule`

// What the owner is told. References only: never a sender, a subject or any email text.
export function noticeFor(info) {
  const r = info.ref
  if (info.type === 'draft') return {op: 'decision_request', args: {title: `Reply ready in Gmail Drafts (${r})`, urgency: info.urgency === 'high' ? 'high' : 'normal',
    detail: `Category: ${info.category}. ${info.unverified ? 'The sender could NOT be verified. ' : ''}Open Gmail Drafts, then send, edit or delete it. Background: mr mail show ${r}. This entry closes by itself once the draft is gone.`}}
  if (info.type === 'read') return {op: 'decision_request', args: {title: `Email to read, no reply drafted (${r})`, urgency: info.urgency === 'high' ? 'high' : 'normal', detail: `Category: ${info.category}. Summary: mr mail show ${r}.`}}
  const work = (objective, priority) => ({op: 'work_enqueue', args: {repo_ref: 'mail', objective, required_capability: 'model:strong', priority, classification: 'L2'}})
  // Not a work item: text from a stranger must not queue work for an AI session that can edit code. The owner decides.
  if (info.type === 'bug') return {op: 'decision_request', args: {title: `Possible bug reported by email (${r})`, urgency: 'normal', detail: `Read it with: mr mail show ${r}. If it looks real, start a session to fix it. Close this entry with: mr decide <id>.`}}
  if (info.type === 'failed') return work(`The mail worker could not finish an email (${r}). The owner should look at it in Gmail: "mr mail status" says why; "mr mail retry ${r}" tries again.`, 1)
  if (info.type === 'limit') return work('The mail worker reached its daily limit. New email waits until tomorrow, or until the owner raises it with "mr mail limit N".', 1)
  if (info.type === 'brake') return work(`The mail worker switched itself off: ${info.reason}. After fixing the cause: "mr mail on".`, 0)
  throw fail('E_INVALID', 'unknown notice')
}

export function notifier(paths) {
  const op = (lane, name, args) => { const project = discoverProject(lane.project_root); return call(paths, name, args, {token: tokenFor(paths, name, project)}) }
  return {
    async notify(lane, info) {
      const n = noticeFor(info)
      if (n.op === 'work_enqueue') {
        try { await op(lane, n.op, n.args) } catch (e) {
          if (e.code !== 'E_NOT_REGISTERED') throw e
          const session = 'mail-' + randomBytes(4).toString('hex')
          await registerHere(paths, {root: lane.project_root, session, client: 'mail'})
          try { await op(lane, n.op, n.args) } finally { await op(lane, 'deregister', {session}).catch(() => {}) }
        }
        return null
      }
      // A decision request needs a live AI session. One really ran for this email, so it is registered just for the request.
      const session = 'mail-' + randomBytes(4).toString('hex')
      await registerHere(paths, {root: lane.project_root, session, client: 'mail'})
      try { return (await op(lane, n.op, n.args)).id } finally { await op(lane, 'deregister', {session}).catch(() => {}) }
    },
    unnotify: (lane, id) => op(lane, 'decision_withdraw', {id}),
  }
}

const q = s => `'${String(s).replaceAll("'", "''")}'`
// conhost --headless keeps a console window from flashing up every 15 minutes.
export function scheduleScript({node = process.execPath, entry}) {
  return [`$a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${q(`--headless "${node}" "${entry}" mail tick`)}`,
    '$t = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)',
    '$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)',
    `Register-ScheduledTask -TaskName ${q(TASK)} -Action $a -Trigger $t -Settings $s -Force -ErrorAction Stop | Out-Null`].join('\n')
}
const powershell = script => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {encoding: 'utf8', windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe']})

export async function mailCommand(paths, [sub = 'help', ...args], flags, print) {
  if (sub === 'help') return console.log(MAIL_HELP)
  const files = W.mailFiles(paths.data)
  if (sub === 'log') return console.log(W.tailLog(files, 30).join('\n') || 'nothing logged yet')
  // The brakes must work even when the configuration file is broken.
  if (['off', 'stop', 'pause', 'resume'].includes(sub)) return print(controls(W.applyControl(files, null, sub, args)))
  if (sub === 'show') return print(W.showNote(files, args[0]))
  if (sub === 'schedule' || sub === 'unschedule') {
    if (process.platform !== 'win32') throw fail('E_UNSUPPORTED', 'the schedule is Windows only; run "mr mail tick" from your own timer')
    if (sub === 'unschedule') { powershell(`Unregister-ScheduledTask -TaskName ${q(TASK)} -Confirm:$false -ErrorAction Stop`); return print({task: TASK, removed: true}) }
    const script = scheduleScript({entry: join(paths.current, 'mr.mjs')})
    if (!flags.apply) return print({task: TASK, applied: false, script, note: 'dry run: add --apply to create this task'})
    powershell(script); return print({task: TASK, applied: true, every_minutes: 15})
  }
  const cfg = W.loadMailConfig(files)
  if (sub === 'status') return print(W.status(files, cfg))
  if (['on', 'limit', 'lane'].includes(sub)) return print(controls(W.applyControl(files, cfg, sub, args)))
  if (sub === 'retry' || sub === 'skip') { const e = W.setMail(files, args[0], sub)
    if (sub === 'skip' && e.notice != null) await notifier(paths).unnotify(cfg.lanes[e.lane], e.notice).catch(() => {})
    return print({ref: e.ref, status: e.status}) }
  if (sub === 'run' || sub === 'tick') {
    const dry = sub === 'run' && !!flags.dry
    const deps = {connect: () => connect(serverSpec(cfg.server)), runClaude, freeMem: freemem, ...notifier(paths)}
    let r
    try { r = await W.tick({files, cfg, deps, dry}) } catch (e) { if (sub === 'tick' && e.code === 'E_BUSY') return; throw e }
    if (sub === 'run' || r.error) print(r)
    if (r.error) process.exitCode = 1
    return
  }
  console.log(MAIL_HELP); process.exitCode = 2
}
const controls = c => ({on: c.enabled, ...(c.paused_until > Date.now() ? {paused_until: new Date(c.paused_until).toLocaleString()} : {}), daily_limit: c.limit, lanes_off: c.lanes_off})
