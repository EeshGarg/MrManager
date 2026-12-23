// Accelerated offline council. No access to the live database, credentials or user profiles.
import {start, apply, close, transcript} from './council.mjs'
const roster = {alpha: {weight: 60, floor: 15}, beta: {weight: 25, floor: 5}, gamma: {weight: 15, floor: 5}}
let s = start(roster, 0)
function step(seconds, actor, op, args) {
  apply(s, actor, op, {...args, epoch: s.epoch}, s.epoch * 3600 + seconds)
  console.log({actor, op, passed: s.passed, shares: s.shares, next: s.next})
}
step(30, 'beta', 'statement', {task: 'Release candidate', remaining: 'integration tests', requested: '45', minimum: '30', deadline: '21:00 ET'})
step(60, 'beta', 'propose', {shares: {alpha: 35, beta: 50, gamma: 15}, reason: 'Release needs capacity'})
step(1300, 'beta', 'propose', {shares: {alpha: 45, beta: 40, gamma: 15}, reason: 'Reduced after discussion'})
for (const actor of ['beta', 'gamma', 'alpha']) step(2460, actor, 'vote', {choice: 'beta'})
step(2700, 'gamma', 'request', {from: 'beta', points: 3})
step(2701, 'beta', 'respond', {id: '1', action: 'COUNTER', points: 2})
step(2702, 'gamma', 'respond', {id: '1', action: 'ACCEPT'})
console.log(transcript(s, 'demo'))
s = start(roster, 1, close(s))
console.log('next hour governed by the passed plan:', s.shares, s.source)
