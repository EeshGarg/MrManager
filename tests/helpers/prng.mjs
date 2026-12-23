// Tiny deterministic generator for property tests (zero deps). Seed with MR_PROP_SEED to replay a failure.
export function rng(seed) {
  let a = seed >>> 0
  const next = () => {   // mulberry32
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1))   // inclusive
  const pick = list => list[int(0, list.length - 1)]
  const chance = p => next() < p
  const str = (alphabet, lo, hi) => Array.from({length: int(lo, hi)}, () => alphabet[int(0, alphabet.length - 1)]).join('')
  const shuffle = list => { const o = [...list]; for (let i = o.length - 1; i > 0; i--) { const j = int(0, i); [o[i], o[j]] = [o[j], o[i]] } return o }
  return {next, int, pick, chance, str, shuffle}
}

export const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789'
export const baseSeed = () => Number(process.env.MR_PROP_SEED ?? 20261224)

// Runs fn(r, i) n times with a per-case seed; on failure rethrows with the seed so the case replays exactly.
export function forAll(name, n, fn, seed = baseSeed()) {
  for (let i = 0; i < n; i++) {
    const caseSeed = (seed + i * 7919) >>> 0
    try { fn(rng(caseSeed), i) } catch (e) {
      e.message = `[property "${name}" failed: MR_PROP_SEED=${seed} case=${i} caseSeed=${caseSeed}] ${e.message}`
      throw e
    }
  }
  return n
}
