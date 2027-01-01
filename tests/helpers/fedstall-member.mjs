// One federation member on its own thread, so that a test can block its event loop without blocking the other members. Used by fedstall.test.mjs.
import {parentPort, workerData as w} from 'node:worker_threads'
const {FedNode} = await import(w.lib + 'fednode.mjs')
const n = new FedNode({cfg: w.cfg, priv: w.priv, dir: w.dir, opts: {free: () => 64000, memTotal: 64000, logical: 8, load: 0, net: async () => null, log: () => {}}})   // production timing: nothing about time is overridden
const say = () => parentPort.postMessage({at: Date.now(), role: n.raft.role, leader: n.raft.leader, term: n.raft.term, last: n.raft.last})
const own = n.raft.onChange; n.raft.onChange = () => { own(); say() }
parentPort.on('message', async m => {
  if (m.block) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, m.block)
  if (m.stand) n.raft.deadline = 0   // stand for election now instead of after the usual wait
  if (m.submit) n.raft.propose({op: 'submit', id: m.submit, node: w.cfg.id, task: {id: m.submit, kind: 'none', cls: 'L1'}}).then(() => {}, () => {})
  if (m.stop) { await n.stop(); parentPort.close() }
})
await n.start(); parentPort.postMessage({up: true}); say()
