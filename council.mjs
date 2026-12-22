// A single local owner configures voting weights and minimum shares.
// Shares are points in a planning budget, never provider credits.
export function check(ok, message) { if (!ok) throw Error(message) }
const sum = list => list.reduce((a,b)=>a+b,0)
export function validate(projects) {
  const ids = Object.keys(projects)
  check(ids.length && ids.length <= 100, 'invalid roster size')
  for (const id of ids) {
    const {weight, floor} = projects[id]
    check(/^[a-z][a-z0-9-]{0,39}$/.test(id) && id!=='abstain' && !(id in Object.prototype), 'invalid id')
    check(Number.isInteger(weight) && weight > 0 && weight <= 100 &&
      Number.isInteger(floor) && floor >= 0 && floor <= weight, 'invalid weight or floor')
  }
  check(sum(ids.map(id=>projects[id].weight))===100, 'weights must total 100')
}
export function start(projects,epoch) {
  validate(projects)
  return {epoch, proposals:{}, votes:{}, shares:Object.fromEntries(
    Object.entries(projects).map(([id,p])=>[id,p.weight])), transfers:[], requests:{}, passed:null}
}
export function phase(seconds) {
  return ['debate','revision','vote'][Math.floor(seconds%3600/1200)]
}
export function apply(s, roster, actor, op, a, now) {
  const ids=Object.keys(roster)
  check(ids.includes(actor),'unknown project')
  check(a.epoch===s.epoch && s.epoch===Math.floor(now/3600),'stale epoch')
  const stage=phase(now)
  if(op==='propose') {
    check(stage!=='vote','ballot frozen')
    const {shares,reason}=a
    check(shares && Object.keys(shares).length===ids.length &&
      ids.every(id=>Number.isInteger(shares[id]) && shares[id]>=roster[id].floor) &&
      sum(Object.values(shares))===100,'invalid allocation')
    check(typeof reason==='string' && reason.trim() && reason.length<=1600 &&
      reason.trim().split(/\s+/).length<=150,'reason must be 1-150 words')
    const rows=s.proposals[actor]??=[]
    check(!rows.some(p=>p.stage===stage),'already submitted this round')
    rows.push({stage,shares,reason})
  } else if(op==='vote') {
    check(stage==='vote' && !s.passed && !s.votes[actor],'vote unavailable')
    const choice=a.choice
    check(choice==='abstain' || (ids.includes(choice) && s.proposals[choice]),'unknown proposal')
    s.votes[actor]=choice
    const yes=ids.filter(id=>s.votes[id]===choice)
    if(choice!=='abstain' && yes.length*2>ids.length &&
       sum(yes.map(id=>roster[id].weight))>50) {
      // Preserve previously accepted transfers even if a new plan wins.
      const next={...s.proposals[choice].at(-1).shares}
      for(const {from,to,points} of s.transfers) { next[from]-=points; next[to]+=points }
      if(ids.every(id=>next[id]>=roster[id].floor)) {
        s.shares=next
        s.passed=choice
      } else s.conflict='existing transfers conflict with ballot; retain current shares'
    }
  } else if(op==='request') {
    check(ids.includes(a.from) && a.from!==actor && Number.isInteger(a.points)
      && a.points>0 && a.points<=100,'invalid request')
    const id=String(Object.keys(s.requests).length+1)
    check(Number(id)<=200,'request limit')
    s.requests[id]={from:a.from,to:actor,points:a.points,status:'pending'}
  } else if(op==='respond') {
    const r=s.requests[a.id]
    check(r?.from===actor && r.status==='pending','invalid donor or closed request')
    check(Number.isInteger(a.points) && a.points>=0 && a.points<=r.points,'invalid amount')
    check(s.shares[actor]-a.points>=roster[actor].floor,'protected reserve')
    if(a.points) {
      s.shares[actor]-=a.points
      s.shares[r.to]+=a.points
      s.transfers.push({from:actor,to:r.to,points:a.points})
    }
    r.status=a.points?'accepted':'denied'
    r.granted=a.points
  } else throw Error('unknown operation')
}
