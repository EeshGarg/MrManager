# CLAUDE.md

AGENTS.md is the binding operating directive for every AI session in this repository. Read it first; this file
adds nothing that overrides it. Operational procedures (build, test, release, fleet execution) are in DevOps.md.

Quick rules that sessions most often need:

- Run Node and tests from PowerShell on Windows. Git Bash process spawns are very slow on the coordinator.
- `npm test` (or `npm.cmd test` where the PowerShell execution policy blocks `npm.ps1`) runs `test.mjs` and `tests/*.test.mjs`.
- While a suite runs, do independent work. Offload full suites to an always-on worker when G16 is busy (DevOps.md).
- Parallel agents use isolated worktrees and never push; the integrator merges into the release branch.
- Never commit local data, real project names, usernames, hostnames, IP addresses or credentials. Scan the staged
  diff before every commit.
