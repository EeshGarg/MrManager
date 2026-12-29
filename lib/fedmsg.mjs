// Messages between members: receipts, reminders and escalation. Pure functions over the ledger state; lib/fednode.mjs calls them.
// A message is one record (`directive/msg.<to>.<uuid>`). A receipt is another record, written only by its receiver. Neither needs a ledger rule, so
// older members keep working: they send no receipts, which is reported as such and never taken for silence of a newer one.
// A reminder rewrites the SAME record with a higher `n`: a reader sees one message, never a second order to act on.
export const MESSAGE_TIMING = {remindMs: 180000, reminders: 2}   // waits of 3, 6 and 12 minutes, then the owner is told
const msgRe = /^msg\.[a-z0-9-]{1,32}\.[0-9a-f-]{36}$/, ORDER = ['sent', 'delivered', 'read', 'answered']
export const isMessage = r => r?.type === 'directive' && msgRe.test(r.key)
export const receiptKey = (node, key) => `ack.${node}.${key.slice(-36)}`
export function receipt(st, key, node) {   // a receipt counts only if the receiver itself wrote it for exactly this message
  const r = st.records['directive/' + receiptKey(node, key)]
  return r && r.node === node && r.body?.m === key ? r.body : null
}
const messages = st => Object.values(st.records).filter(isMessage)
const everyone = st => [...st.members.voters, ...st.members.learners]
const receivers = (st, r) => r.body?.to === 'all' ? everyone(st).filter(x => x !== r.node) : [r.body?.to]
export const addressed = (st, me) => messages(st).filter(r => r.node !== me && ['all', me].includes(r.body?.to))
function stateFor(st, r, node, replies) {
  if (replies.has(node + ' ' + r.key)) return 'answered'
  const s = receipt(st, r.key, node)?.state
  return ORDER.includes(s) ? s : 'sent'
}
const repliesOf = st => new Set(messages(st).filter(r => r.body?.re).map(r => r.node + ' ' + r.body.re))
// This member's own messages that still wait for something: a reading, or an answer when it asked for one.
export function waiting(st, me) {
  const replies = repliesOf(st), out = []
  for (const r of messages(st)) {
    if (r.node !== me || r.body?.receipt !== true) continue
    const goal = ORDER.indexOf(r.body.ask ? 'answered' : 'read')
    for (const to of receivers(st, r)) {
      const state = stateFor(st, r, to, replies)
      if (ORDER.indexOf(state) < goal) out.push({key: r.key, to, state, ask: r.body.ask === true, reminders: r.body.n ?? 0, since: r.body.first ?? r.t, last: r.t, receipts: st.nodes[to]?.receipts === 1})
    }
  }
  return out
}
// What to do now, by the ledger's own clock: reminders to write, and messages whose reminders are used up. `rev` makes a reminder apply once.
export function chase(st, me, timing = {}) {
  const {remindMs, reminders} = {...MESSAGE_TIMING, ...timing}, remind = new Map(), escalate = []
  for (const w of waiting(st, me)) {
    if (st.t - w.last < remindMs * 2 ** w.reminders) continue
    if (w.reminders >= reminders) { escalate.push(w); continue }
    const r = st.records['directive/' + w.key]
    remind.set(w.key, {type: 'directive', key: w.key, cls: r.cls, rev: r.rev, body: {...r.body, n: w.reminders + 1, first: w.since}})
  }
  return {remind: [...remind.values()], escalate}
}
// Deliveries this member has not confirmed yet. rev 0: a late confirmation can never replace "read".
export const undelivered = (st, me) => addressed(st, me).filter(r => r.body?.receipt === true && !receipt(st, r.key, me))
  .map(r => ({type: 'directive', key: receiptKey(me, r.key), cls: 'L1', rev: 0, body: {m: r.key, state: 'delivered'}}))
export const receiptRecord = (me, key, state, note) => ({type: 'directive', key: receiptKey(me, key), cls: 'L1', body: {m: key, state, ...(note ? {note} : {})}})
