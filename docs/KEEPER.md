# MrManager enrollment keeper

A small per-repository process that keeps a repository enrolled with MrManager. Pure deterministic
timers; it never calls a model.

    mr keeper run --root <repo>      # long-running; one per project id
    mr keeper status                 # list keepers (also exposed over API and MCP)

## What it does
Every 60 s (`lib/keeper.mjs` `cycle()`):
1. Re-read `discovery.json` (port, endpoint, version may change after an upgrade; nothing is cached).
2. Ping the daemon. If down: back off 5 s, 10 s, 20 s, 40 s, then 60 s (cap) until it returns.
3. If not registered, or the version/endpoint changed since last cycle: register.
4. Otherwise heartbeat with `kind: "keeper"`. `E_NOT_REGISTERED` or `E_AUTH` triggers register.

Survives daemon restarts, upgrades and port changes with no operator action.

## Single instance
`<lockDir>/keeper-<projectId>.lock` is created with `open(path,'wx')` and holds
`{pid, started, version, root}`. A lock is stale when its pid is dead, it is unreadable, or the pid is
alive but `keeper-<projectId>.json` shows no cycle for 5 minutes (wedged or pid reuse). Takeover writes
a temp file and renames it over the stale lock, then reads back to confirm ownership; a loser exits.
A keeper that finds its lock replaced steps aside.

## Migration from the legacy keeper
The earlier ad-hoc tool wrote `<LOCALAPPDATA>/<Name>/keeper/mrm-keeper.pid` (bare pid) and
`mrm-keeper.json` (`{session, project}`). `detectLegacyKeepers(root, {projectId})` finds such files
whose state names this project or whose directory name equals the repo folder name. `run()` refuses to
start while one is alive (`reason: 'legacy-keeper-running'`). Migrate by stopping the legacy keeper,
then running the official one; the legacy keeper's own pid file is never modified.

## Four distinct states
`classify({project, sessions, keeper, workloads, now})` returns separate booleans with reasons:

| state | evidence |
|---|---|
| registered repository | project row is registered/approved |
| reachable keeper service | fresh keeper heartbeat (<= 180 s) |
| active AI session | fresh non-keeper session (MCP/CLI heartbeat) |
| executing workload | active workload report from a live AI session |

**A keeper heartbeat is never an AI session.** `councilEligible()`, `votingWeight()` and
`computeGrant()` require a registered project plus a live non-keeper session; keeper-only projects get
false / 0. Records are treated as keeper records if `kind` or `client` is `keeper` or the id starts
with `keeper-`.

## Windows login recovery
`autostartEntry(root)` returns `{key, name, command}` for the HKCU Run key:
`conhost.exe --headless node "<app>\mr.mjs" keeper run --root "<root>"`. The installer writes it;
the library does not touch the registry.

## Visibility
`status(lockDir)` returns `{keepers:[{project, root, pid, alive, last_cycle, last_cycle_age_s,
last_result, registered, version, backoff_ms, kind}]}`.

## Testing
`node --disable-warning=ExperimentalWarning --test tests/keeper.test.mjs` uses a fake clock, temp
dirs and a fake client; no daemon is started.
