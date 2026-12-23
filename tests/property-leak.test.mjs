// Property tests for the leak-control layers: lib/compartments.mjs (makeViewer, redactCouncil) and lib/channel.mjs (sanitize, scrub).
// Deterministic (MR_PROP_SEED replays a failure).
import test from 'node:test'
import assert from 'node:assert/strict'
import {makeViewer, redactCouncil, pseudonym, PSEUDO} from '../lib/compartments.mjs'
import {sanitize, scrub} from '../lib/channel.mjs'
import {BASIS_ENUMS, BASIS_FIELDS} from '../lib/basis.mjs'
import {forAll, ALNUM} from './helpers/prng.mjs'

const hex = (r, n) => r.str('0123456789abcdef', n, n)
const WORDS = ['status', 'build', 'passed', 'the', 'plan', 'for', 'release', 'see', 'note', 'owner', 'tests', 'queue', 'review']
const filler = r => Array.from({length: r.int(0, 4)}, () => r.pick(WORDS)).join(' ')

// ---------- compartments ----------
const STEMS = ['alpha', 'nova', 'delta', 'orbit', 'zeta', 'quark', 'lumen', 'atlas']
function makeProjects(r) {
  const out = [], used = new Set()
  const n = r.int(2, 7)
  while (out.length < n) {
    const id = r.pick(STEMS) + '-' + r.str(ALNUM, 3, 6)
    if ([...used].some(u => u.includes(id) || id.includes(u))) continue
    used.add(id)
    const user = r.str(ALNUM, 3, 8), host = r.str(ALNUM, 3, 8), org = r.str(ALNUM, 3, 8)
    const root = r.chance(0.5) ? `C:\\Users\\${user}\\work\\${id}` : `/home/${user}/src/${id}`
    const worktree = r.chance(0.4) ? root + (root.includes('\\') ? '\\.wt\\' : '/.wt/') + r.str(ALNUM, 2, 5) : undefined
    const remote = r.chance(0.6) ? (r.chance(0.5) ? `https://git.${host}.example/${org}/${id}.git` : `git@${host}.example:${org}/${id}.git`) : undefined
    out.push({id, root, worktree, remote})
  }
  return out
}
const caseOf = (r, s) => r.pick([s, s.toUpperCase(), s.toLowerCase(), s.replace(/[a-z]/g, (c, i) => i % 2 ? c.toUpperCase() : c)])
// Every spelling of a hidden project that must not survive a scrub.
function spellings(r, h) {
  const out = []
  for (const p of [h.root, h.worktree].filter(Boolean)) {
    out.push(p, p.replace(/\\/g, '/'), p.replace(/\//g, '\\'), p.replace(/\\/g, '\\\\'), p.replace(/[\\/]/g, () => r.pick(['/', '\\'])))
  }
  if (h.remote) out.push(h.remote)
  return out.map(s => caseOf(r, s))
}
function buildTree(r, leaves, depth = 0) {
  const kind = depth > 3 ? 0 : r.int(0, 3)
  if (kind === 0) return leaves.length ? [filler(r), r.pick(leaves), filler(r)].join(r.pick([' ', ' / ', ': ', '\n', '"'])) : filler(r)
  if (kind === 1) return Array.from({length: r.int(1, 3)}, () => buildTree(r, leaves, depth + 1))
  const o = {}
  for (let i = r.int(1, 3); i > 0; i--) o[(r.chance(0.2) && leaves.length ? r.pick(leaves) : r.pick(WORDS)) + i] = buildTree(r, leaves, depth + 1)
  return o
}
const flatten = (v, out = []) => {
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) v.forEach(x => flatten(x, out))
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); flatten(x, out) }
  return out
}
const norm = s => s.toLowerCase().replace(/[\\/]+/g, "/")
const idRe = id => new RegExp('(?<![A-Za-z0-9])' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9])', 'i')

test('property: scrub removes every hidden id, path (slash and case variants) and remote from random nested output', () => {
  let cases = 0
  cases += forAll('scrub', 1500, r => {
    const projects = makeProjects(r)
    const self = r.chance(0.5) ? r.pick(projects).id : null
    const hidden = projects.filter(p => r.chance(0.7) || p.id === self)
    const v = makeViewer({secret: hex(r, 64), hidden, self})
    const targets = hidden.filter(h => h.id !== self)
    const leaves = projects.flatMap(p => [p.id, caseOf(r, p.id), ...spellings(r, p)])
    const tree = buildTree(r, leaves)
    const snap = JSON.stringify(tree)
    const out = v.scrub(tree)
    assert.equal(JSON.stringify(tree), snap, 'scrub mutated its input')
    const strings = flatten(out)
    const text = strings.join('\n')
    for (const h of targets) {
      for (const s of [h.root, h.worktree, h.remote].filter(Boolean))
        assert.ok(!norm(text).includes(norm(s)), 'path/remote survived: ' + s + '\n' + text)
      assert.ok(!strings.some(s => idRe(h.id).test(s)), 'hidden id survived: ' + h.id + '\n' + text)
    }
    // The caller's own project is never hidden from itself.
    if (self) { assert.ok(!v.hiddenIds.has(self)); assert.equal(v.alias(self), self); assert.equal(v.input(self), self) }
    // Scrub is idempotent: pseudonyms and placeholders are not themselves rewritable.
    assert.deepStrictEqual(v.scrub(out), out, 'scrub not idempotent')
  })
  console.log(`# property-leak scrub: ${cases} cases`)
})

test('property: pseudonyms are stable, distinct, well-formed and independent of the viewer; input() never resolves a hidden real id', () => {
  forAll('pseudonyms', 800, r => {
    const projects = makeProjects(r)
    const secret = hex(r, 64)
    const a = makeViewer({secret, hidden: projects})
    const b = makeViewer({secret, hidden: r.shuffle(projects).slice(0, Math.max(1, projects.length - 1))})
    const seen = new Set()
    for (const p of projects) {
      const ps = pseudonym(secret, p.id)
      assert.match(ps, PSEUDO)
      assert.equal(a.alias(p.id), ps)
      assert.ok(!seen.has(ps), 'pseudonym collision')
      seen.add(ps)
      if (b.hiddenIds.has(p.id)) assert.equal(b.alias(p.id), ps, 'unstable across viewers')
      assert.notEqual(pseudonym(hex(r, 64), p.id), ps, 'secret does not key the pseudonym')
      // a hidden project's real id looks unknown; its pseudonym is the only way in
      const viaReal = a.input(p.id)
      assert.notEqual(viaReal, p.id)
      assert.ok(String(viaReal).startsWith('unknown-'))
      assert.equal(a.input(ps), p.id)
    }
    const stranger = 'visible-' + r.str(ALNUM, 3, 6)
    assert.equal(a.input(stranger), stranger)
    for (const x of [null, undefined, 5, {}, ['x']]) assert.equal(a.input(x), x)
  })
})

test('property: scrub never lets a hidden id or path reach the viewer through a redacted council view', () => {
  const FIELDS = ['stage', 'at']
  forAll('redactCouncil', 800, r => {
    const projects = makeProjects(r)
    const self = r.pick(projects).id
    const hiddenRows = projects.filter(p => p.id !== self && r.chance(0.6))
    const viewer = makeViewer({secret: hex(r, 64), hidden: hiddenRows, self})
    const policy = new Map(projects.map(p => [p.id, r.chance(0.5) ? r.shuffle(BASIS_FIELDS).slice(0, r.int(0, BASIS_FIELDS.length)) : undefined]).filter(([, v]) => v))
    const basis = () => Object.fromEntries(BASIS_FIELDS.filter(() => r.chance(0.6)).map(k =>
      [k, k === 'demand_pph' ? r.int(0, 100) : k === 'release_gate' ? r.chance(0.5) : r.pick(BASIS_ENUMS[k])]))
    const view = {
      statements: Object.fromEntries(projects.map(p => [p.id, {task: 'work in ' + p.root, justification: p.id, stage: 'debate', at: 1, basis: basis()}])),
      proposals: Object.fromEntries(projects.map(p => [p.id, [{stage: 'debate', shares: {[p.id]: 100}, reason: 'reason ' + p.root, at: 2, basis: basis()}]])),
      requests: {1: {from: self, to: r.pick(projects).id, points: 3, note: 'secret note', status: 'REQUESTED'}},
    }
    const snap = JSON.stringify(view)
    const out = redactCouncil(view, viewer, policy)
    assert.equal(JSON.stringify(view), snap, 'redactCouncil mutated its input')
    for (const p of projects) {
      const hid = viewer.hiddenIds.has(p.id)
      const st = out.statements[p.id]
      if (hid) {
        assert.ok(Object.keys(st).every(k => FIELDS.includes(k) || k === 'basis'), 'free text from hidden author: ' + JSON.stringify(st))
        assert.ok(!('reason' in out.proposals[p.id][0]))
      }
      if (p.id !== self) {
        const allowed = new Set(policy.get(p.id) ?? [])
        for (const b of [st.basis, out.proposals[p.id][0].basis]) for (const k of Object.keys(b ?? {})) assert.ok(allowed.has(k), `basis field ${k} shown without authorization`)
      } else assert.deepStrictEqual(st.basis, view.statements[p.id].basis, 'author must see own full basis')
    }
    for (const [k, req] of Object.entries(out.requests)) if (viewer.hiddenIds.has(view.requests[k].to)) assert.equal(req.note, null)
    const text = JSON.stringify(viewer.scrub(out))
    for (const h of hiddenRows) assert.ok(!text.includes(h.root) && !text.includes(h.root.replace(/\\/g, '\\\\')), 'root leaked through council view')
  })
})

// ---------- channel sanitize / scrub ----------
const seg = (r, lo = 3, hi = 10) => r.str(ALNUM, lo, hi)
const octet = r => r.int(0, 255)
const ipv4 = r => `${octet(r)}.${octet(r)}.${octet(r)}.${octet(r)}`
const group = r => r.str('0123456789abcdef', 1, 4)
const ipv6 = r => r.pick([
  () => Array.from({length: 8}, () => group(r)).join(':'),
  () => `${group(r)}:${group(r)}::${group(r)}`,
  () => `fe80::${group(r)}`,
  () => `::${group(r)}`,
  () => `${group(r)}:${group(r)}:${group(r)}::`,
])()
const TLDS = ['com', 'net', 'org', 'io', 'dev', 'ai', 'app', 'cloud', 'local', 'lan', 'internal']
// Each generator returns {text, gone: substrings that must not survive scrub}.
const SECRETS = {
  keyvalue: r => { const v = r.str(ALNUM + '+/=_-', 4, 24); return {text: `${r.pick(['password', 'secret', 'token', 'api_key', 'API-KEY', 'Token'])}${r.pick(['=', ': ', ' = ', ':'])}${v}`, gone: [v]} },
  bearer: r => { const v = r.str(ALNUM + '._~+/-', 8, 40); return {text: 'Authorization: Bearer ' + v, gone: [v]} },
  sk: r => { const t = 'sk-' + r.str(ALNUM + '_-', 8, 40); return {text: t, gone: [t]} },
  ghp: r => { const t = 'ghp_' + r.str(ALNUM, 8, 40); return {text: t, gone: [t]} },
  hex64: r => { const t = hex(r, r.int(64, 128)); return {text: t, gone: [t]} },
  ipv4: r => { const t = ipv4(r); return {text: t, gone: [t]} },
  ipv6: r => { const t = ipv6(r); return {text: t, gone: [t]} },
  unc: r => { const h = seg(r), s = seg(r); return {text: `\\\\${h}\\${s}\\${seg(r)}`, gone: [h, s]} },
  winprofile: r => { const u = seg(r, 3, 12); return {text: `C:\\Users\\${u}\\Documents\\${seg(r)}.txt`, gone: ['Users\\' + u] } },
  posix: r => { const parts = Array.from({length: r.int(2, 4)}, () => seg(r, 2, 8)); const t = '/' + r.pick(['home', 'var', 'opt', 'srv']) + '/' + parts.join('/'); return {text: t, gone: [t]} },
  hostname: r => { const t = Array.from({length: r.int(2, 3)}, () => seg(r, 2, 8)).join('.') + '.' + r.pick(TLDS); return {text: t, gone: [t]} },
  email: r => { const u = seg(r), d = seg(r) + '.com'; return {text: `${u}@${d}`, gone: [`${u}@${d}`]} },
  privkey: r => ({text: '-----BEGIN ' + r.pick(['RSA ', 'EC ', 'OPENSSH ', '']) + 'PRIVATE KEY-----', gone: ['PRIVATE KEY']}),
}

test('property: every generated secret is flagged by sanitize and removed by scrub, wherever it sits in the text', () => {
  const names = Object.keys(SECRETS)
  const counts = Object.fromEntries(names.map(n => [n, 0]))
  let cases = 0
  cases += forAll('channel', 4000, r => {
    const kind = r.pick(names)
    const s = SECRETS[kind](r)
    const text = [filler(r), r.pick([' ', '\n', ' (', ' "', ': ']), s.text, r.pick(['', ' ', '\n', ')', '"', '.', ',']), r.chance(0.5) ? ' ' + filler(r) : ''].join('')
    const verdict = sanitize(text)
    assert.equal(verdict.ok, false, `${kind} not flagged: ${JSON.stringify(text)}`)
    const out = scrub(text)
    for (const g of s.gone) assert.ok(!out.includes(g), `${kind} survived scrub (${JSON.stringify(g)}): ${JSON.stringify(out)}`)
    assert.equal(sanitize(out).ok, true, `${kind}: scrubbed text still flagged: ${JSON.stringify(out)} -> ${sanitize(out).problems}`)
    counts[kind]++
  })
  for (const n of names) assert.ok(counts[n] > 100, `generator ${n} under-sampled`)
  console.log(`# property-leak channel: ${cases} cases over ${names.length} secret kinds`)
})

test('property: benign filler text is never flagged and scrub leaves it unchanged', () => {
  forAll('benign', 1500, r => {
    const t = Array.from({length: r.int(0, 12)}, () => r.pick(WORDS)).join(r.pick([' ', '\n', ', ']))
    assert.equal(sanitize(t).ok, true)
    assert.equal(scrub(t), t)
  })
})

// Regression: found by the properties above. An upper-cased project id and a path written with mixed or doubled
// separators used to pass through scrub unchanged (paths were only matched in four fixed slash spellings).
test('regression: scrub catches upper-case ids and mixed-separator paths', () => {
  const v = makeViewer({secret: 'a'.repeat(64), hidden: [{id: 'alpha-x1', root: 'C:\\Users\\bob\\alpha-x1'}]})
  assert.ok(!/alpha-x1/i.test(v.text('ALPHA-X1 status')))
  for (const t of ['C:/Users\\bob/alpha-x1/f', 'C:\\Users/bob\\alpha-x1', 'c:\\\\users\\\\bob\\\\alpha-x1'])
    assert.ok(!/bob/i.test(v.text(t)) && !/alpha-x1/i.test(v.text(t)), t + ' -> ' + v.text(t))
})
