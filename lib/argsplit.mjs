// Kept dependency-free so the CLI does not load the ledger code just to parse arguments.
// local-run: returns the index of the last mr token (a '--' separator or local-run's last own flag); everything after it is the
// child command line and is never parsed as mr flags. -1 means no child command was given.
// PowerShell drops a bare '--' before it reaches mr.cmd, so without one the child starts at the first token that is not
// one of local-run's own flags (--kind/--root/--label take a value, --json does not).
// A '--' counts as the separator only directly after those flags; a later '--' belongs to the child's own arguments.
export const localRunSplit = a => {
  let i = 1
  while (i < a.length) {
    const m = /^--(kind|root|label|json)(=.*)?$/s.exec(a[i])
    if (!m) break
    i += m[1] === 'json' || m[2] !== undefined ? 1 : 2
  }
  if (a[i] === '--') return i
  return i < a.length ? i - 1 : -1
}
