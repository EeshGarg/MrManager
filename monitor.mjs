import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {execFile} from 'node:child_process'

export function snapshot(input,now,previous={}) {
  const windows={}
  for(const key of ['five_hour','seven_day']) {
    const {used_percentage:used,captured_at:at,resets_at:reset}=input?.windows?.[key]??{}
    const valid=Number.isFinite(used) && used>=0 && used<=100 &&
      Number.isSafeInteger(at) && at<=now && Number.isSafeInteger(reset) && reset>now
    if(!valid) { windows[key]={state:'unknown'}; continue }
    const old=previous.windows?.[key]
    let rate=null
    if(old?.reset===reset && old.at<=at && old.used<=used) {
      rate=at===old.at ? old.pointsPerHour : (used-old.used)*3600/(at-old.at)
    }
    windows[key]={used,at,reset,pointsPerHour:rate,state:now-at>300?'stale':'current'}
  }
  return {windows,ready:Object.values(windows).every(w=>w.state==='current' && w.used<100)}
}
export function monitor() {
  const file=join(homedir(),'.claude','state','usage.json')
  let last=-Infinity, running=false, state={}, status='cache-only'
  function read() {
    let input
    try { input=JSON.parse(readFileSync(file,'utf8')) } catch {}
    state=snapshot(input,Math.floor(Date.now()/1000),state)
    return {...state,status}
  }
  function refresh() {
    const script=process.env.MR_USAGE_READER
    if(script && !running && performance.now()-last>=60000) {
      last=performance.now()
      running=true
      status='refreshing'
      execFile(process.execPath,[script,'--refresh','--json'],{timeout:15000},(err,out)=>{
        running=false
        try {status=err || JSON.parse(out).note?'degraded':'completed'} catch {status='degraded'}
        read()
      })
    }
    return read()
  }
  refresh()
  setInterval(refresh,60000).unref()
  return {read,refresh}
}
