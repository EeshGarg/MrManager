# MrManager: next architecture (one page)

Goal: more verified work per unit of time and silicon, with less code to keep alive.

## What changes

1. **Code identity by tree, not commit.** Members record the commit they run. A message-only history rewrite (as on 2027-01-01) changes every commit id
   while the code stays the same, and `mr fed sync` then refuses. Record and compare the tree id as well; accept a commit whose tree equals the running tree.
2. **One work queue for all machines.** Today the governing daemon, the federation ledger and MrLAN each know part of the work. Make the federation ledger the
   one queue: jobs are entries, leases are entries, results carry execution evidence. The daemon keeps policy (who may run what), MrLAN keeps transport.
3. **Fill idle silicon by default, within limits.** Each member publishes free threads, RAM above its floor and encoders it has proved with a short test.
   The scheduler places queued jobs on any member with room, so no core sits idle while work waits. Classified repositories and media rules stay opt-in per project.
4. **Verification as a job kind.** Test suites run on whichever member is free, not on the coordinator. A change is "verified" only with a test run recorded in the ledger.
5. **One command, one parser.** Flag parsing in `mr.mjs` treats `--range --all` as two flags. Move every command to one argument parser with typed options and tests.
6. **Hooks from one place.** `mr commit-check --install` is the pattern: generated from the same rules as the audit, self-contained, no path into this install.

## Tech debt to remove

- Dozens of stale local branches and worktrees left by finished agents: prune those whose commits are already on main.
- `.bak-*` copies next to sources: version control replaces them.
- Duplicate release notes between CHANGELOG.md and docs: CHANGELOG is the record, docs describe current behaviour only.
- Long prose docs: keep each to what an operator needs, move history to the changelog.

## Order

1 and 5 first (small, unblock updates and tooling), then 3 with 4 (largest throughput gain), then 2.
