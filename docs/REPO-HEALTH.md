# Repository health (report only)

`mr repo-health [--project NAME] [--json]` (op `repo_health`, owner only, never on MCP) reports on the git repositories of every eligible, non-classified project. It reuses the org-propagation listing (`docs/ORG-PROPAGATION.md`): excluded and classified projects are never read, and classified projects appear only as a count.

**Report only.** Every git call is read-only (`worktree list`, `status`, `log`, `merge-base --is-ancestor`, `for-each-ref`, `count-objects`, `rev-list`, `stash list`, `ls-files`, `check-ignore`), runs through `execFile` (no shell) with a 15 s timeout and `--no-optional-locks`, and at most 2 git processes run at once. Nothing is fetched, pruned, collected, deleted or modified. The suggested commands are text for the owner or project to run.

## What it reports per repository
- Worktrees: branch, last commit age, dirty, merged into the default branch (origin or local), locked, prunable. **Abandoned candidate** = not the main worktree, not locked, and (prunable, or clean + merged + last commit at least `repo_health.stale_days` old, default 3).
- Branches merged into the default branch but not deleted (never the default branch, never one checked out in a worktree).
- Object store size, loose object count, pack count, and whether `git gc` is advisable (git's own auto-gc thresholds, or garbage files).
- Largest untracked or ignored generated directories (`node_modules`, `target`, `dist`, `build`, `.venv`) with sizes. Traversal is bounded (depth 3, entry and 2.5 s budgets); a size marked "lower bound" was cut short. Tracked directories are skipped.
- Detached HEAD, stash count, last fetch age (`FETCH_HEAD` mtime) and ahead/behind versus upstream.

## Config
`repo_health.stale_days` (default 3) in the owner's config file. Nothing else is configurable.

## Daemon
Not wired into the hourly self-evaluation: a scan spawns many git processes and walks directories, so it is run on demand rather than from the daemon tick. `summaryMarkdown()` in `lib/repohealth.mjs` renders a counts-only section for a future scheduled use.