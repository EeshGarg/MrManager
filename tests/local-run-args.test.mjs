// Argument splitting for `mr local-run`: PowerShell drops a bare '--' before it reaches mr.cmd, so the child must also be
// found without one; a '--' inside the child's own arguments must never be taken as the separator.
import test from 'node:test'
import assert from 'node:assert/strict'
import {localRunSplit} from '../lib/argsplit.mjs'

const split = a => { const d = localRunSplit(a); return d < 0 ? null : {mr: a.slice(0, a[d] === '--' ? d : d + 1), child: a.slice(d + 1)} }

test('local-run split: with and without the -- separator', () => {
  assert.deepEqual(split(['local-run', '--kind', 'smoke', '--', 'node', '-e', 'x']), {mr: ['local-run', '--kind', 'smoke'], child: ['node', '-e', 'x']})
  assert.deepEqual(split(['local-run', '--kind', 'smoke', 'node', '-e', 'x']), {mr: ['local-run', '--kind', 'smoke'], child: ['node', '-e', 'x']})
  assert.deepEqual(split(['local-run', '--json', '--label=a1', '--root', 'R', 'npm.cmd', 'test']), {mr: ['local-run', '--json', '--label=a1', '--root', 'R'], child: ['npm.cmd', 'test']})
  assert.deepEqual(split(['local-run', 'node', 'x']), {mr: ['local-run'], child: ['node', 'x']})
})

test('local-run split: a later -- belongs to the child; no child means usage', () => {
  assert.deepEqual(split(['local-run', '--kind', 'test', 'node', 'run.mjs', '--', '--grep', 'a']), {mr: ['local-run', '--kind', 'test'], child: ['node', 'run.mjs', '--', '--grep', 'a']})
  assert.deepEqual(split(['local-run', 'node', '--kind', 'x']), {mr: ['local-run'], child: ['node', '--kind', 'x']})   // flags after the program are the child's
  assert.equal(split(['local-run']), null)
  assert.equal(split(['local-run', '--kind', 'smoke']), null)
  assert.deepEqual(split(['local-run', '--', ]), {mr: ['local-run'], child: []})
})
