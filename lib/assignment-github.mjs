// GitHub transport for assignments, behind an explicit adapter. DISABLED BY DEFAULT: every method refuses until the owner enables it,
// and nothing in the daemon, CLI or ops constructs an enabled adapter. All commands run through an injected executor (tests use a fake);
// arguments are passed as an array (never through a shell) and validated first. No other network path exists in this module.
import {coded} from './schema.mjs'

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
export const MAX_BODY = 60000

// exec: async (file, args[]) => ({code, stdout, stderr}). The default (real gh) is only built when the adapter is enabled and no executor is given.
export function createGithubAdapter({enabled = false, exec = null} = {}) {
  const on = () => { if (enabled !== true) throw coded('E_UNAVAILABLE', 'GitHub transport is disabled'); return exec ?? defaultExec() }
  const repo = r => { if (typeof r !== 'string' || !REPO.test(r)) throw coded('E_INVALID', 'invalid repo'); return r }
  const num = n => { if (!Number.isSafeInteger(n) || n < 1 || n > 1e9) throw coded('E_INVALID', 'invalid issue number'); return String(n) }
  const text = (t, what, max) => { if (typeof t !== 'string' || !t.length || t.length > max || t.includes('\0')) throw coded('E_INVALID', 'invalid ' + what); return t }
  async function run(args) {
    const r = await on()('gh', args)
    if (r.code !== 0) throw coded('E_UNAVAILABLE', 'gh failed with code ' + r.code)
    return r.stdout
  }
  return {
    get enabled() { return enabled === true },
    createIssue: async (r, title, body) => run(['issue', 'create', '--repo', repo(r), '--title', text(title, 'title', 200), '--body', text(body, 'body', MAX_BODY)]),
    comment: async (r, n, body) => run(['issue', 'comment', num(n), '--repo', repo(r), '--body', text(body, 'body', MAX_BODY)]),
    readComments: async (r, n) => {
      const out = await run(['issue', 'view', num(n), '--repo', repo(r), '--json', 'comments'])
      try { return (JSON.parse(out).comments ?? []).map(c => String(c.body ?? '')) } catch { throw coded('E_INVALID', 'unreadable gh output') }
    },
  }
}

function defaultExec() {
  return (file, args) => import('node:child_process').then(({execFile}) => new Promise(res => {
    execFile(file, args, {timeout: 30000, maxBuffer: 4 << 20, windowsHide: true}, (e, stdout, stderr) => res({code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout: String(stdout), stderr: String(stderr)}))
  }))
}
