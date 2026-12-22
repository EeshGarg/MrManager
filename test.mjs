import {pathToFileURL} from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import {apply,start} from './council.mjs'
import {snapshot} from './monitor.mjs'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const roster={a:{weight:60,floor:30},b:{weight:25,floor:10},c:{weight:15,floor:5}}
const plan={epoch:0,shares:{a:40,b:40,c:20},reason:'test'}
test('both chambers required, votes frozen, one ballot per project',()=>{
  for(const order of ['abc','bca']){
    const s=start(roster,0)
    apply(s,roster,'b','propose',plan,0)
    assert.throws(()=>apply(s,roster,'b','propose',plan,10))
    apply(s,roster,'b','propose',plan,1200)
    assert.throws(()=>apply(s,roster,'a','propose',plan,2400))
    for(const [index,id] of [...order].entries()){
      const vote=()=>apply(s,roster,id,'vote',{epoch:0,choice:'b'},2550)
      if(!s.passed)vote()
      assert.throws(vote)
      assert.equal(s.passed,index>=(order==='abc'?1:2)?'b':null)
    }
    assert.deepEqual(s.shares,plan.shares)
  }
})
test('invalid floor, total, stale epoch and unknown identity fail',()=>{
  const s=start(roster,0)
  for(const shares of [{a:20,b:60,c:20},{a:50,b:30,c:30}])
    assert.throws(()=>apply(s,roster,'a','propose',{...plan,shares},100))
  assert.throws(()=>apply(s,roster,'z','propose',plan,10))
  assert.throws(()=>apply(s,roster,'a','propose',plan,3600))
})
test('transfers require donor, reject replay and protect floor',()=>{
  const s=start(roster,0)
  apply(s,roster,'b','request',{epoch:0,from:'a',points:40},10)
  const grant=(actor,points)=>apply(s,roster,actor,'respond',{epoch:0,id:'1',points},11)
  assert.throws(()=>grant('b',10))
  assert.throws(()=>grant('a',31))
  grant('a',10)
  assert.throws(()=>grant('a',10))
  assert.deepEqual(s.shares,{a:50,b:35,c:15})
})
test('window age evaluated independently and resets invalidate rate',()=>{
  const w={used_percentage:5,captured_at:900,resets_at:2000}
  const first=snapshot({windows:{five_hour:w,seven_day:w}},1000)
  assert.equal(first.ready,true)
  const next={...w,captured_at:1300,resets_at:3000,used_percentage:10}
  const mixed=snapshot({windows:{five_hour:next,seven_day:w}},1300,first)
  assert.equal(mixed.ready,false)
  assert.equal(mixed.windows.five_hour.pointsPerHour,null)
  assert.equal(snapshot({},10).ready,false)
})
test('isolated HTTP, CLI, MCP, durable state and no provider traffic',async()=>{
  const root=mkdtempSync(join(tmpdir(),'mr-test-'))
  const env={...process.env,HOME:root,USERPROFILE:root,MR_HOME:root,MR_USAGE_READER:'',MR_PORT:String(50000+Math.floor(Math.random()*12000))}
  const cli=(...args)=>execFileSync(process.execPath,['mr.mjs',...args],{env,encoding:'utf8'})
  cli('init')
  const {projects}=JSON.parse(readFileSync(join(root,'owner.json')))
  const clock=join(root,'clock')
  const preload=join(root,'test-time.mjs')
  writeFileSync(clock,'10')
  writeFileSync(preload,`import fs from 'node:fs'; Date.now=()=>1000*Number(fs.readFileSync(${JSON.stringify(clock)},'utf8'))`)
  let server
  async function up(){
    server=spawn(process.execPath,['--import', pathToFileURL(preload).href,'mr.mjs','serve'],{env})
    await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('server exit')})])
  }
  async function down(){const done=once(server,'exit');server.kill();await done}
  try{
    await up()
    env.MR_KEY=projects.alpha.key
    const run=(op,a={})=>JSON.parse(cli(op,JSON.stringify(a)))
    assert.equal((await fetch('http://127.0.0.1:'+env.MR_PORT+'/health')).status,403)
    assert.equal(run('usage').ready,false)
    run('register',{session:'one'})
    assert.equal(run('health').active,1)
    const e={event:'event1',tokens:100,tasks:2}
    assert.equal(run('report',e).recorded,true)
    assert.equal(run('report',e).recorded,false)
    const msg=[{method:'initialize'},{method:'tools/list'},{method:'tools/call',params:{name:'health'}}]
    const reply=execFileSync(process.execPath,['mr.mjs','mcp'],{env,encoding:'utf8',
      input:msg.map((m,id)=>JSON.stringify({...m,id,jsonrpc:'2.0'})).join('\n')+'\n'}).trim().split('\n').map(x=>JSON.parse(x).result)
    assert.equal(reply[1].tools.length,14)
    assert.equal(JSON.parse(reply[2].content[0].text).actor,'alpha')
    const shares={alpha:40,beta:40,gamma:20}
    run('propose',{epoch:0,shares,reason:'release'})
    writeFileSync(clock,'2450')
    assert.equal(run('vote',{epoch:0,choice:'alpha'}).passed,null)
    await down()
    await up()
    assert.equal(run('economics').rows[0].tokensPerTask,50)
    env.MR_KEY=projects.beta.key
    assert.deepEqual(run('knowledge').rows,[])
    assert.equal(run('vote',{epoch:0,choice:'alpha'}).passed,'alpha')
    assert.deepEqual(run('council').shares,shares)
    writeFileSync(clock,'3610')
    assert.equal(run('council').shares.alpha,45)
  }finally{
    if(server?.exitCode===null && !server.killed)await down()
    rmSync(root,{recursive:true,force:true})
  }
})
