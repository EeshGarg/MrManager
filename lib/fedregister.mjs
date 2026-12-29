// One registration in a worker thread for the federation member (daemonBridge in fedcli.mjs): registerHere blocks on git and the credential store.
import {parentPort, workerData} from 'node:worker_threads'
import {registerHere} from './client.mjs'

registerHere(workerData.paths, workerData.args).then(data => parentPort.postMessage({data}), e => parentPort.postMessage({error: {code: e.code, message: e.message}}))
