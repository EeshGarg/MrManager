// Accelerated offline council. No access to the live database or user profiles.
import {start,apply} from './council.mjs'
const roster={alpha:{weight:60,floor:15},beta:{weight:25,floor:5},gamma:{weight:15,floor:5}}
const s=start(roster,0)
function step(seconds,actor,op,args){
  apply(s,roster,actor,op,{...args,epoch:0},seconds)
  console.log({actor,op,args,passed:s.passed,shares:s.shares})
}
step(60,'beta','propose',{shares:{alpha:35,beta:50,gamma:15},reason:'Release needs capacity'})
step(1300,'beta','propose',{shares:{alpha:45,beta:40,gamma:15},reason:'Reduced after discussion'})
for(const actor of ['beta','gamma','alpha'])step(2460,actor,'vote',{choice:'beta'})
step(2700,'gamma','request',{from:'beta',points:3})
step(2701,'beta','respond',{id:'1',points:2})
