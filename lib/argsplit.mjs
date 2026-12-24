// Kept dependency-free so the CLI does not load the ledger code just to parse arguments.
// local-run / lease-run: returns the index of the last mr token (a '--' separator or the command's last own flag); everything after it is the
// child command line and is never parsed as mr flags. -1 means no child command was given.
// PowerShell drops a bare '--' before it reaches mr.cmd, so without one the child starts at the first token that is not
// one of the command's own flags (value flags take a value, boolean flags do not).
// A '--' counts as the separator only directly after those flags; a later '--' belongs to the child's own arguments.
const splitter = (valueFlags, boolFlags) => {
  const re = new RegExp(`^--(${[...valueFlags, ...boolFlags].join('|')})(=.*)?$`, 's')
  return a => {
    let i = 1
    while (i < a.length) {
      const m = re.exec(a[i])
      if (!m) break
      i += boolFlags.includes(m[1]) || m[2] !== undefined ? 1 : 2
    }
    if (a[i] === '--') return i
    return i < a.length ? i - 1 : -1
  }
}
export const localRunSplit = splitter(['kind', 'root', 'label'], ['json'])
export const leaseRunSplit = splitter(['session', 'priority', 'purpose', 'cpu-pct', 'mem-mib', 'disk-mib', 'io', 'ttl', 'wait', 'root'], ['json'])
