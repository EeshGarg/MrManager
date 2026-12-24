# Known issues

## Intermittent failures of the sandboxed install/daemon integration test

Test: `test.mjs` -> "sandboxed install, registration, MCP, live council, transfers, restart, uninstall".
A passing rerun was never treated as evidence of a fix. Investigation found **three independent causes**; two are
confirmed, one is confirmed by a captured failure and a deterministic unit test.

### Symptom

The test failed intermittently on a development machine (1 of 326 once; 343 of 344 in a later full run, probably the
same test, unconfirmed), first seen at `assert.equal(disc.daemon.running, true)`, while the machine was busy.
Reruns passed.

### Cause 1 (confirmed): test picked a port inside a Windows excluded port range

The test chose its daemon port at random in 50000-61999. That range overlaps TCP excluded port ranges
(`netsh interface ipv4 show excludedportrange protocol=tcp`; they change over time and covered roughly 9% of it on the
test machine). Binding such a port fails with `listen EACCES`, so the daemon exits before writing `daemon.json` or the
`running: true` discovery file; `mr install` reports `daemon NOT running`, discovery keeps `running: false`, and the
assertion fails. A rerun picks another port and passes.

Evidence: a loaded run failed at exactly this assertion although the test waited 30 s (daemon start window) plus 60 s,
which rules out "daemon merely slow". Deterministic reproduction with no load: `mr install` with `"port": 50300`
gives `daemon exited with code 1: listen EACCES: permission denied 127.0.0.1:50300`. A bare `net` listener gets EACCES
on 50300 and 59100 and succeeds on 50010 and 55000. Not confirmed: that the two historical failures were EACCES (the old
code recorded no reason and the sandbox was deleted). Load is probably coincidence for this cause.

### Cause 2 (confirmed): a git timeout was reported as "not a registered repository"

`discoverProject` ran `git` with a 10 s deadline, and `tryProject` swallowed every error as `null`, which the
client turns into `E_NOT_REGISTERED: run inside a registered Git repository`. On a loaded host a `git` spawn can exceed
10 s (spawns of ~15 s were measured on the test machine). Captured failure: `daemon restart` returned at 08:44:02, the
next call `beta vote` returned at 08:44:12 (10.35 s later) with
`E_NOT_REGISTERED "run inside a registered Git repository or pass --root"` although `beta` is registered.
The same mechanism explains earlier loaded failures at different assertions (status, vote, health, register reply
returning an error object instead of data) that were seen before this diagnostic was added; those individual
responses were not captured, so that attribution is probable, not proven for each.

### Cause 3 (confirmed, secondary): fixed 10 s MCP wait and a leaked MCP child

The MCP step waited at most 10 s for three replies; under load they arrive later. The failing assertion then left the
spawned MCP child running, which kept the sandbox open and made the test **hang for over 15 minutes** (the 240 s test
timeout did not end the process).

### Reproduction method and rates

Method: 40 bounded CPU busy-loop node processes (24-core host, >4 GB RAM kept free), started and stopped by PID, then
`node --test --test-name-pattern="sandboxed install" test.mjs`, repeated.

- Before any fix: loaded attempts hit the `daemon.running` assertion (1 of 4 in one batch), the MCP wait/hang (1 of 1 in
  the first batch), and later mid-test errors.
- After fixing Cause 1 and 3 but before Cause 2, about 60 loaded runs (several batches, two of them accidentally
  overlapping, so counts are approximate) failed roughly 1 in 8, always at a different assertion, always an error
  response from a normal call. The one failure captured with full diagnostics was Cause 2.
- After all fixes: **24 of 24 loaded runs passed** (one batch). That is a lower bound on reliability, not proof;
  at the prior ~12% failure rate the chance of 24 clean runs by luck is about 4%.

### Fixes

- `test.mjs`: daemon port comes from the OS (`listen(0)`); `daemon.running` assertion kept, preceded by a bounded 60 s
  readiness poll with the install steps in its message; MCP wait bounded at 60 s; the MCP child is always killed in
  `finally`; failures print the last 8 calls/responses and daemon-log tail (stderr only); a few assertions gained
  messages carrying the response. No assertion was removed or loosened.
- `lib/client.mjs`: `startDaemon` returns at once when the daemon process exits during start-up, with `exit_code` and
  the last daemon-log line (previously a silent 10 s wait and no reason). `tryProject` returns `null` only for a
  genuine non-Git directory and rethrows `E_UNAVAILABLE`.
- `lib/identity.mjs`: git deadline raised to 30 s (override `MR_GIT_TIMEOUT_MS`); a timeout throws `E_UNAVAILABLE`
  ("git did not answer ... retry") instead of `E_NOT_GIT`.
- Regression tests: `tests/daemon-start-failure.test.mjs` (unbindable port is reported in under 9 s with the reason;
  fails on the old behavior) and `tests/git-timeout.test.mjs` (forced git timeout is `E_UNAVAILABLE`, not `null`;
  fails on the old behavior).

### Open

- Mitigated in 0.14.0 (unreleased): if the configured port cannot be bound (`EACCES` from an excluded range, or
  `EADDRINUSE` from a non-MrManager program) the daemon tries configured+1..+9, then an OS-assigned port, on
  127.0.0.1 only, and publishes the live port in discovery.json and daemon.json; clients, keepers and the MCP server
  follow discovery. `mr verify`/`mr doctor` report "daemon port: FALLBACK ...". It is a mitigation, not a cure: the
  port can differ between starts, anything hard-coded to the configured port (a firewall rule, a script that skips
  discovery) will not follow, and `port_fallback: false` in config.json restores the strict behavior. A second daemon
  still refuses (exit 3) when a MrManager daemon answers on the configured port, a candidate, or the port in
  discovery/daemon.json. Two daemons started at the same instant could in theory both pass that check; not observed,
  not tested. Tests: `tests/port-fallback.test.mjs` (blocked port via a listener, all alternates blocked, a real
  Windows excluded range when the machine has one, second-daemon refusal).
- Git spawn latency of >30 s would still fail the call, but now with an accurate error.
- Intermittent, worker only (2026-12-23): `tests/port-fallback.test.mjs` "blocked configured port" failed once in a
  full-suite run on an always-on worker. The daemon printed a normal start on the configured port and no fallback
  line, although the test's listener had been started on that port. Not reproduced: the same file passed 8/8 alone on
  the coordinator, and the test passed in the other full-suite runs on the same worker that day. The daemon sets no
  address-reuse option, so a true double bind on 127.0.0.1 is not expected on Windows. Leading hypotheses (unproven):
  the listener was not yet or no longer bound when the daemon bound, or the port was taken over between the sandbox's
  free-port probe and the listener under full-suite concurrency. The test now asserts the listener is bound before the
  daemon starts and prints the configured port, listener port and state, daemon.json and the daemon's output on
  failure, so the next occurrence identifies the cause. Not treated as fixed by a passing rerun.
  Diagnosed (0.16.2): the diagnostics then showed the daemon HAD fallen back correctly (daemon.json port = configured
  + 1, ready line on that port); only the fallback notice was missing from the captured output. The ready line and the
  notice were two writes, and the test read the pipe between them. The daemon now emits both in one write and the test
  waits briefly for the notice. A second, separate cause in "every alternate blocked": the test treated a port it could
  not bind as blocked, but a port in the ephemeral range held briefly by another process can come free before the daemon
  starts; the test now holds all ten ports itself. The earlier "normal start on the configured port" observation was
  not seen again and is not explained by either cause; the bound-listener assertion stays in place for it.

## Compartment follow-ups (open, from the 0.14.0 isolation review)

- Registration path oracle: an enrollment-token caller can learn whether a repository path is already registered from the register response. The machine-wide enrollment token is the root cause; to be replaced with project-scoped enrollment.
- Global counts and sequence ids (for example totals and audit/work-queue sequence numbers) are shared across projects and can reveal that other projects exist or how active they are. Not yet scoped per project.
- On-disk ACLs: state files (including the pseudonym secret and keeper state) rely on the default per-user profile permissions; no additional ACL hardening is applied. The daemon API is the only enforced boundary between projects.
- Keeper lock and Windows pid reuse (2026-12-23): when a dead keeper's pid is reused by another process, a new keeper
  sees a live pid and waits until the heartbeat is `LOCK_STALE_MS` (5 min) old before taking over. That delay is the
  designed safe path (it never allows two holders). `tests/concurrency-keeper.test.mjs` failed twice on a loaded worker
  because it assumed an immediate dead-pid takeover; it now detects reuse, asserts the designed `running` answer for that
  round, and still requires four genuine dead-pid takeovers.

## Adversarial round 1 (test/adversarial-round1)

Tests: `tests/adversarial-http-mcp.test.mjs`, `tests/adversarial-op-fuzz.test.mjs`, `tests/adversarial-chain-clock.test.mjs`.

Fixed:
- MCP server crashed on any valid JSON that is not an object (`null`, a number, a string). It now answers `-32600`; batch arrays get `-32600` "batch requests are not supported" instead of being dropped silently. (`lib/mcp.mjs`)
- `parseSession` accepted non-canonical session ids that Date normalizes (`...T24:00Z/major`, `2026-02-31T...`). A proposal filed under such a target was recorded under a session id that never opens, so it was never seated and never lapsed. Such ids are now rejected. (`lib/legislature.mjs`)

Open:
- Legislative hash chain tail truncation: deleting the newest records (triggers dropped and recreated by someone with DB file access) leaves a valid shorter chain and `legislature_verify` reports ok. There is no head anchor outside the table. A fix needs an externally stored head (for example the audit log or a signed file); `tests/adversarial-chain-clock.test.mjs` carries the failing assertion as `todo`.

## Intermittent failure: "two concurrent upgrades" on Linux CI (run 51556728739, ubuntu-24.04 x64)

Test: `tests/install-edge-concurrent.test.mjs`. Both racing `mr upgrade` processes exited non-zero (passed on arm64, on a later x64 run, and on Windows).

### Cause (fix landed; the exact errno was not captured, so this is inferred from the code)
`install()` had no cross-process lock. `copyVersion()` does `rmSync(versions/<v>)` then rebuilds it, and `pointCurrent()` removes and recreates `current`.
Two processes interleave: one deletes the folder the other is copying into (ENOENT/ENOTEMPTY), or both race on the `current` symlink (EEXIST, then the
copy fallback fails with a same-path copy error). Windows is slower at deletes and happened to serialise; Linux has no such delay, so the window is hit there.

### Why stderr was empty
`mr.mjs` reported failures only as JSON on **stdout** (`{ok:false,error:{...}}`) and exited 1. The test showed only stderr, so the reason was lost.
`main().catch` now also writes `mr: <code>: <message>` to stderr.

### Fix
`lib/installlock.mjs`: an exclusive-create lock (`state/install.lock`, holder pid) that install, upgrade, repair, rollback and uninstall take; waiters poll
up to 60 s, dead or 10-minute-old holders are taken over, and a timeout fails with `E_INSTALL_BUSY` and the holder's pid. Tests: `tests/install-lock.test.mjs`
(pure decision table, in-process race, stale takeover, timeout reason). The concurrent test is unchanged. Residual: two processes stealing the same stale lock at
the same instant can still both proceed (very narrow; only after a crashed holder). Linux CI confirmation is pending.
