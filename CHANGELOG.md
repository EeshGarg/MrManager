# Changelog

## Unreleased
- New: `mr commit-check` refuses commit messages with an AI co-author trailer, AI provider branding or an AI session link, and keeps human co-authors, license notices and `[skip ci]`. `--install [--repo DIR]` writes a self-contained POSIX sh `commit-msg` hook (no node needed; an existing hook that is not ours is left alone and reported), `--range A..B` audits history read-only, `--file MSG` checks one message. Tests in `tests/commitcheck.test.mjs`.
- New (federation, changed addresses): a member whose network address changed is found again on the local network by its verified SSH host key, and the link follows it without owner action. Tests in `tests/fedaddress.test.mjs`.
- Security (federation): `mr fed sync` installs only a release whose tag is signed with an SSH key that the owner of this machine allowed (`mr fed signer add|list|remove`). A `Signed-off-by:` line is no longer enough, and with no signer allowed nothing is installed (`E_NO_SIGNER`). The list is kept in this member's own configuration. Tests in `tests/fedsync.test.mjs`.
- Fix (federation): `fed-update.ps1` installs the newest signed release through `mr fed sync --apply`, with the update lock, the quorum check, the scheduling check and the way back. It installed the newest commit of the branch, tagged or not. It runs no downloaded code before the signature is checked. Test in `tests/fednode.test.mjs`.
- Fix (federation): when an updated member hangs, going back to the previous version ends that member and goes on. It gave up when the member did not answer the request to stop. Waiting for a started member now takes 30 s, not up to 3.5 minutes.
- New (federation): an update that is cut off is recorded and settled by the supervisor, the next `mr fed start` or `sync --apply`: finished when the release runs, otherwise taken back. One process at a time changes the installed version, also with `mr fed install` (`E_BUSY`). `status` and `doctor` name it. A mark "updating" from before a restart of the computer no longer keeps the member from starting. Tests in `tests/fedsync.test.mjs` and `tests/fedrecover.test.mjs`.
- Fix (federation): a member installed from a copied folder takes over the recorded commit only if the files are still the ones it was recorded for. Otherwise the commit is unknown.
- Fix (federation): `mr fed doctor` measures a peer's clock from its signed reply. A time from an answer without a signature is shown as not confirmed. Tests in `tests/fedview.test.mjs`.
- Fix (federation): `mr fed doctor` looks at what the boot task or the sign-in entry starts. One that starts another folder, or a Node that is gone, is a problem and no longer "OK".
- Federation: when the update lock is held, `mr fed sync` names the task that holds it and how its owner frees it, also when the lock was asked for and never taken.

## 0.19.0 - 2026-12-29
- Fix (federation, lost ledger): a follower whose log ends before what it had confirmed (a restored or deleted ledger) could be rejected forever, stopping scheduling with two of three machines up. The scheduler now counts only what it still has and sends it a snapshot, logs `follower_lost_entries` at error level and lists it under `alerts` in `mr fed status`; `mr fed board`, `mr fed doctor` and the hourly report there show it too. For an older follower, which does not report where its log ends, the end named in a rejection is used when it is more than one entry short of what was asked.
- Fix (federation, stalled and slow links): one unanswered request no longer blocks the heartbeats and entries behind it, so the scheduler keeps its role through a lost or slow request; a failed election is retried in seconds. A follower on a link slower than the heartbeat now gets the snapshot it needs, and a snapshot is never sent where installing it would drop entries that follower has confirmed. Tests in `tests/fedraft.test.mjs` and `tests/fednode.test.mjs`.
- Fix (federation, responsiveness): requests to the governing daemon no longer block the member while a credential is read, and registration runs in a worker thread. Overlapping unlocks of one secret share one command (nothing is cached), and a project root has one registration at a time.
- Fix (secrets): a credential read that fails, times out or prints nothing is an error, never an empty key, and the error carries nothing the command printed. A stale project key with no enrollment key is refused instead of being sent without a key.
- New (federation logs): `slow_request`, `slow_commit` and `loop_lag` lines, with no text a peer chooses. Repeats are limited (a lag of 5 s or more is always logged), and a constant clock difference between two members is not reported as a slow request. See "Logs" in docs/FEDERATION.md.
- Docs: `docs/HOURLY-RELEASES.md` says how the hourly releases of the federation are made, installed and rolled back.
- New (federation): `mr fed sync` compares this checkout and the running member with the newest signed-off release tag (`fed-vX.Y.Z`) of the shared branch; `--apply` fast-forwards, installs it, verifies the running commit and goes back to the previous version if that fails. One member at a time. It refuses local changes, anything that is not a fast-forward, untagged commits, a running member whose commit is unknown, running work and a cluster without quorum. Tests in `tests/fedsync.test.mjs`.
- New (federation): `mr fed install` records the installed commit; `mr fed status` and the node record show it, and `version_warning` says when members run different code.
- New (federation): `mr fed board` shows one row per member and link (status, since when, version, last contact, waiting messages, running work). `up` is said only of a member in direct contact; for others it says when they were last heard. `--watch` prints a row again only when it changed, with the time. Tests in `tests/fedview.test.mjs`.
- New (federation): `mr fed doctor` checks links, scheduler, trust, voter flags, startup, disk, memory, clock difference and unanswered messages, and names a fix for each problem. It changes nothing. Members now also report when they started. Tests in `tests/fedview.test.mjs`.
- Change (federation): a member that ended by itself is back after at most 15 s (was 60 s), and a run of one minute (was five) resets the wait to 2 s. The log states how long it ran, how many short runs came in a row and when the next start is due; `mr fed status` says the same while the member is down and shows `last_restart` afterwards. A supervisor that was waiting no longer starts the old version during an update.
- Fix (federation): `fed-update.ps1` keeps the machine's own limits (it reset `max_threads` and the job kinds) and reports `UPDATED` only when the running member itself names the downloaded commit, without local changes. `mr fed limits` without options only shows the limits.
- Fix (federation): `mr fed inbox --wait` no longer ends with an error when its member restarts, reads the member key once instead of starting PowerShell every 3 s, and leaves a message unread if the answer was lost on the way.
- Fix (federation): a learner that no longer hears a scheduler reports none; before, `mr fed status` there went on naming the lost one.
- Fix (federation): when the link to the CONGRESS host is down, `mr fed daemon` says so (`E_UNREACHABLE`) instead of reporting that the local member is not running.
- New (federation): each member's hourly report now also has CPU, RAM, disk space, network traffic, active, completed and pending work, errors and recovery actions. It is the same ledger entry as before, so members of older versions keep working; at most 4096 characters each and 240 in total. A restart, or a clock set back or forth, no longer replaces the full report of an hour with an almost empty one, and a clock that was once far ahead does not stop the reports.
- New (federation): `fetch_tree` copies files between members over the signed channel (only roots shared with that member, SHA-256 checked, resumes, never overwrites); `--limit` and `--largest` for every job kind; `mr fed tell` and `inbox`; `mr fed daemon` and `allow` let members use the one governing daemon with project rights (never owner operations); `mr fed limits`; `mr fed tunnel-key`; `init --machine-key` and `install --headless` for machines nobody logs in to.
- Fix (federation, security review): only voters or peers marked `mr fed trust ... --voter` may send consensus messages, and promotion needs every voter's acceptance; directives and messages can be changed only by their publisher; the ledger refuses new entries at 24 MiB; a file that appears during a job is never replaced, an output folder cannot lead outside its root through a junction, and free space is checked for every chunk; a request to the governing daemon cannot be replayed after a restart; a member pauses 5 minutes after low memory; one autostart and one supervisor per member; the machine key file is restricted by SID, so non-ASCII computer names work.
- Change (federation limits): members work 24/7 unless a window is set; the fixed CPU cap (half, 24 threads) is replaced by at most 90% of the logical CPUs, counting current other load; memory use is 70% preferred and 90% at most. Machines with more than 64 logical CPUs are now detected in full.
- New (federation, opt-in, off until `mr fed init`): machines join one management system with a replicated task ledger, atomic claims, renewable fenced leases, an elected global scheduler, a durable outbox for work done while disconnected, node, repository, directive and per-minute operation records, and three fixed job kinds (`hash_tree`, `verify_tree`, `compress_tree`). `mr daemon` refuses to run on a member that does not host CONGRESS. Automatic failover needs three voters; with two, losing one stops global scheduling. See docs/FEDERATION.md. Tests in `tests/fedraft.test.mjs` and `tests/fednode.test.mjs`.

## 0.18.9 - 2026-12-28
- Fix (client): every request to the daemon now uses its own connection (CLI/MCP client and keeper). A caller that blocked for seconds between requests (git, DPAPI through PowerShell) could reuse a pooled socket the daemon had already closed as idle, and the request failed as "daemon not reachable" (ECONNRESET).
- Change (slow hosts): `register` may now take up to 60 s before the client gives up (was 10 s); the daemon runs several git processes for it. A started daemon that is still running may take up to 60 s to answer before `daemon start` reports failure (was about 10 s); a daemon that exits is still reported as soon as it exits.
- New (repo health): `repo_health.scan_budget_ms` sets the time budget of the generated-directory scan (default 2500, unchanged).
- Fix (tests): the suite passes when several copies run at once on a loaded host. Hang guards are generous and event-based, ports are OS-assigned and followed if the daemon had to fall back, the bad-token flood no longer fails when it straddles a minute boundary, and the unbindable-port test counts "immediately" from the daemon's failure instead of from the start of two Node processes. That test also never reached the bind: its daemon exited on a missing auth file first, which it now provides, so the port conflict it holds is what is tested. No assertion was removed or loosened; two were added to that test.

## 0.18.8 - 2026-12-28
- Change (`mr lease-run`): a lease denied only for a passing condition, `telemetry_unknown` (no measurement yet, for example just after a daemon restart) or `memory_floor`, is requested again every poll interval until `--wait` is spent, instead of ending at once. The daemon still decides each request; unknown telemetry is never treated as free capacity, and any other denial still ends the run immediately. Test in `tests/lease-run.test.mjs`.

## 0.18.7 - 2026-12-28
- Change (declared liveness, Q0037): the largest `ttl_s` a `heartbeat` (and `mr beat --ttl`) accepts is now 900 s, down from 3600 s; larger values are rejected. `mr lease-run` with a longer lease ttl declares 900 s of liveness and renews at least every 300 s. Resource-lease and compute-lease ttl limits are unchanged.
- Change (remote jobs, Q0086): a job result keeps the last 50 redacted output lines, up from 15. The scheduler's diagnosis item takes its failing test names from this tail (still at most 8).
- Change (leases, Q0047): lease admission on the coordinator now keeps a fixed amount of RAM free, `leases.min_free_mib` (default 2048 MiB; lower values are raised to no less than 1024), in place of the 70% preferred and 90% hard ceilings. A new heavy `lease_request` that would leave less is denied (`memory_floor`) at every priority, `lease_admit` answers not ok for heavy work below it, and queued heavy leases are not promoted. Leases already granted are not revoked. The worker-role reserve and remote dispatch gates are unchanged.
- Change (`mr local-run`, owner 12-28): on the coordinator the local-run memory gate now uses the same free-memory floor as lease admission (`leases.min_free_mib`) in place of the 70%/90% rule; `local_run_gate` reports `reason: memory_floor`, `min_free_mib` and the `max_used_pct` the floor implies. The worker role keeps its existing reserve.
- Fix (mail worker): stopping or timing out a Claude or Gmail child no longer leaves it running when `taskkill /T` is refused ("Access denied"), as it is in a non-interactive SSH logon on a worker; the direct child is then ended with TerminateProcess. This made the full suite hang after the local-run tests on both workers. `taskkill` is started by its System32 path. Test in `tests/mailworker.test.mjs`.
- Fix (daemon startup): the `sessions_eff` view is now recreated only when its stored definition differs, inside one `BEGIN IMMEDIATE` transaction. When several processes opened one database at once (daemon, CLI cores, tests), the unguarded DROP + CREATE could fail with "view sessions_eff already exists". It also left a window in which another process's session-liveness queries saw no view. This was the cause of the intermittent `concurrency-daemon` failure (a child exiting with code 1 during setup): it reproduced 2 times in 15 rounds before the fix and 0 in 15 after.

## 0.18.6 - 2026-12-28
- New (mail worker, opt-in, default off): `mr mail` drafts replies to labelled Gmail mail with one locked-down Claude run per email and saves them as drafts. It cannot send, label or delete. Owner controls: on, off, stop, pause, lanes, daily limit, retry, skip, dry run, plus automatic stop after repeated failures. The daemon is unchanged. See docs/MAIL.md.

## 0.18.5 - 2026-12-28
- Fix (compute scheduler, safety): automatic dispatch no longer sends a project whose `max_classification` is L2 or above, even to an L2 worker. That matches docs/MRLAN.md ("L2+ is never dispatched automatically") and the owner's rule against auto-dispatching classified repositories. Manual sends are unchanged. Automatic dispatch was and stays off by default, so no job had gone out under the old rule. Test in `tests/compute-scheduler.test.mjs`.
- Change (org propagation): the `org_directives` requirement is also met by a current block in the untracked `CLAUDE.local.md`, which sessions read too, so public repositories can keep it out of tracked files. Repair still targets `CLAUDE.md` and only with `--apply`. Test in `tests/org-propagation.test.mjs`.

## 0.18.4 - 2026-12-28
- New (browser hold): per-project, expiring, owner-only exemptions from the global browser hold (`browser_hold_exempt_set {project, on, reason, ttl_s?}`; default 24 h, max 7 d). The global hold stays on for every other project, and the one-browser and no-fresh-profile rules still apply. Switching the hold on, an authentication-breaker trip, or a breaker restored open at startup revokes every exemption; a new exemption is refused while the breaker is not closed. `browser_hold` and `status` list exemptions; `browser_hold` reports `held_for_caller`. Schema 13 adds the `browser_hold_exempt` table (a backup is taken before migration). Tests in `tests/leases.test.mjs` and `tests/incident-wiring.test.mjs`; docs in `docs/LEASES.md`.

## 0.18.3 - 2026-12-27
- New (tooling): `tools/testcache.mjs`, the Node side of the shared `rapidfire.testcache/1` test-result cache (bill 2026-12-27T07:00Z/major#1). A test file whose inputs hash to a recorded pass is skipped; anything untraceable fails closed and runs; files run one at a time behind a 1.5 GiB RAM floor; environment values are stored as hashes only. Tests in `tests/testcache.test.mjs`; usage in DevOps.md.
- Fix (CLI): `mr beat` and `mr lease-run` failed with E_INTERNAL "cli is not defined" whenever no `--session` (or `MRM_REP_SESSION`) was given: the default session id lost its string quotes. Regression test in `tests/regression-cli.test.mjs`.
- Fix (client): a request the daemon accepts but does not answer in time is now reported as "daemon did not answer <op> within N s" (`E_UNAVAILABLE`, `timed_out`), not "daemon not reachable", and is not repeated on the fallback port. Ops that walk every repository or call `gh` (`org_reconcile`, `org_reconcile_ack`, `repo_health`, `ci_usage`, `blockers_rollup`) get a longer default timeout. Tests in `tests/client-timeout.test.mjs`.
- New (compute scheduler, opt-in, default off): `mrlan.network_gate: true` holds automatic dispatch until Rapid Auto VPN's `ravpn ready` reports the network ready. Unknown, a timeout or an error means wait (`skipped: 'network_not_ready'`). The check is lazy: it runs only when a job is due, at most one at a time, and is cached for 60 s and stale after 180 s. `compute_autodispatch` reports `network_gate`. Tests in `tests/compute-scheduler.test.mjs`; docs in `docs/MRLAN.md`.
- New (library, not wired): `lib/workerproto.mjs`, building blocks from the worker protocol v1 draft that MrLAN did not already have: capability claims and job requirement matching (an unknown capability means the requirement is unmet), the provider adapter contract with a deterministic mock adapter, archive entry safety (traversal, absolute and drive paths, NTFS streams, case-folded duplicates, escaping symlinks, special files, size and count caps), infrastructure-vs-job failure classification with an owner-cleared quarantine, and a clock-skew policy (unknown skew drains). After review from the Linux-worker side: admin status fails closed (absent, or any reported admin path such as passwordless sudo or the docker/libvirt groups, means admin), app-control failures carry a reason, CPU model classes are a closed list, GPU VRAM may be unknown (never meets a requirement), privileged jobs run only in a per-job disposable VM with root inside it, and archives reject writes through a symlink in the same archive (link-chain escapes) and hardlinks that do not name a file in the archive, while setuid/setgid bits are listed for the extractor to strip. Nothing dispatches through it yet, and automatic dispatch stays off. Tests in `tests/workerproto.test.mjs`.

## 0.18.2 - 2026-12-25
- Fix (CLI): the 0.18.1 blockers rollup command was shadowed by the existing `mr blockers` (work_blockers) and could not be reached. It is now `mr blockers-rollup [--json] [--max-age S]`; `mr blockers` is unchanged.

## 0.18.1 - 2026-12-25

- Forecast persistence and accuracy: the daemon stores at most one burn-rate forecast snapshot per pool and window per 15 minutes (additive table `forecast_snapshots`, 30-day retention, no schema bump). New read-only op `forecast_accuracy` and CLI `mr forecast-accuracy` score stored forecasts against the final value of each reset window: MAE and bias by lead-time bucket (0-1h, 1-6h, 6-24h, 1-3d, 3-7d). Estimates, not provider-reported.
- `usage` forecasts gain a weekly pace view (required %/h to end at `pacing.weekly_target_pct`, default 95, versus the current rate) and a session view (projected end-of-window utilization and headroom). Pure functions in `lib/forecastacc.mjs`; tests in `tests/forecastacc.test.mjs`.

- New (legislature analytics): op `legislature_analytics` (read-only over the hash chain; owner sees everything, a project sees its own seat plus aggregates) and CLI `mr legislature-analytics [--days N]`: per-seat sessions on roster, present, missed, inferred and documented (`legislature_explain`) causes, attendance %, current streak, last present; per-proposal lifecycle timestamps, votes, turnout and threshold result; and decision implementation verification. New op `legislature_implemented {proposal, evidence}` (owner or the proposing project) appends an advisory `implementation` record to the chain (append-only, max 5 per decision); a passed decision without one is reported `unverified`. Existing records are never rewritten. Code: `lib/leganalytics.mjs`; tests: `tests/leganalytics.test.mjs`.
- New (blockers rollup): owner-only op `blockers_rollup` (never on MCP) and CLI `mr blockers [--json] [--max-age S]`: parses the Blockers section (heading or bold label) of the newest valid, non-stale hourly report of each eligible non-classified project, groups similar items across projects (token-set similarity >= 0.6), flags owner/approval-dependent items, and returns JSON plus markdown. Classified directories are never opened. Code: `lib/blockers.mjs` (pure parsing); fixture tests in `tests/blockers.test.mjs`. `lib/orgprop.mjs` now exports `reportFiles`, `eligibleProjects` and a few helpers (no behaviour change).

## 0.18.0 - 2026-12-25
- Fix (errors): `E_CONFIG` is now a registered error code (HTTP 503). `org_reconcile` failing closed on a missing `reconcile.classified` previously surfaced as an internal error; found by the adversarial op fuzz.

- New (MCP propagation): MCP servers older than the installed version no longer silently miss new tools. `register` and `heartbeat` accept an optional `client_version` (old clients still work); the daemon records it per live session and `health` (`stale_clients`) plus the hourly self-evaluation list sessions below the installed version (counts and project ids, compartment-redacted) as "stale client: restart the AI session to load vX". New MCP tool `mrm_call` {op, input} forwards any operation that is MCP-eligible in the daemon's current registry (daemon-side auth, schema and eligibility checks; owner operations refused). `tools/list` and `initialize` carry an upgrade note when the daemon is newer (checked at most every 10 min). See docs/MCP-VERSIONING.md. Free-form object inputs (`additionalProperties: true`) are now bounded to 4 levels of nesting by the validator. Tests: `tests/client-version.test.mjs`.
- Security (tiers): new pure `tierPatternHealth`: every strict/elevated pattern that matches no registered project is reported as a loud warning in `health` (owner sees the pattern, others a count), `classification_tiers` (owner), `mr verify` (warning, never a failure) and the hourly self-evaluation (count only). Prevents a project meant to be strict silently resolving to standard.
- Security (org propagation): `org_reconcile` now fails closed with `E_CONFIG` unless `reconcile.classified` is explicitly configured (may be `[]`; the default no longer supplies it); the hourly dry run records a skipped state and reads no folders. A dir whose matched database row resolves to strict is classified too.
- Fix (org propagation): hourly-report validation now matches the org collector: at least 2 of done/tests/blockers/next (headings or list items, case-insensitive), UTC-timestamped file name, README/template files never count. `org/templates/REPORTING.md` recommends all four.
- New (CI cost): `linux.yml` ignores report-only pushes and pull requests (`**/*.md`, `reports/`, `competitors/`, `docs/`) and cancels superseded runs. New owner-only `ci_usage` op and `mr ci-usage [--days 7]`: read-only estimate of GitHub Actions runs, wall minutes (not billed minutes), failures and report-only runs per eligible non-classified repo via an already-authenticated `gh` (`gh_unavailable` / `gh_unauthenticated` otherwise; never logs in). Org doctrine 1.1.0 adds the report-only `ci_report_filter` requirement. DevOps.md documents the local CI fallback via offload. Tests: `tests/ciusage.test.mjs`, `tests/org-propagation.test.mjs`.
- New (repo health): owner-only op `repo_health` and `mr repo-health [--project NAME] [--json]`, a report-only check of every eligible, non-classified project repository: abandoned worktree candidates, merged-but-undeleted branches, object-store size and gc advice, large generated directories, detached HEAD, stashes, last fetch and ahead/behind, with a suggested command list that MrManager never runs. Read-only git via execFile with timeouts, 2 at a time; classified projects are never read. `repo_health.stale_days` (default 3). Logic in `lib/repohealth.mjs`; docs in `docs/REPO-HEALTH.md`. Tests: `tests/repohealth.test.mjs`.

- New (decisions): centralized owner decision queue. Ops `decision_request` (project, live session required; title<=120, detail<=2000, <=6 options, urgency low|normal|high|blocking, blocks, optional expires_at; identical open title per project is deduped; 25 open per project), `decision_list` (owner: all, filterable; project: own only, including resolved outcomes), `decision_resolve` (owner) and `decision_withdraw` (requester). Every state change is audited (ids only). Non-owner output passes the existing compartment viewer. CLI: `mr decisions`, `mr decide ID --option N [--note]`. Logic in `lib/decisions.mjs`; the table is created lazily (no schema migration). Tests: `tests/decisions.test.mjs`.
- New (briefings): deterministic owner briefings written by the daemon to `reports.dir` as `briefing-<morning|evening>-<UTC>.md` at 07:30 and 21:00 local (config `briefings.morning|evening|tz|enabled`; on by default only when `reports.dir` is set; a briefing more than 6 h late is skipped and audited; write failures are audited, once per kind per day). Contents: open owner decisions by urgency, pacing and usage with the burn-rate forecast (labelled estimate), legislature attendance (12 h), stale clients, workers, self-reported event coverage, active leases. No model calls. Owner op `briefing_now` and `mr briefing --now [--kind morning|evening]` print one to stdout (unscrubbed, not written). Logic in `lib/ownerbrief.mjs` (`lib/briefing.mjs` is the pre-existing operational report). Tests: `tests/ownerbrief.test.mjs`.
## 0.17.0 - 2026-12-24

- New (usage): `usage` now includes a per-pool, per-window `forecast` (five-hour and weekly): burn rate over the last 60 minutes and since window start, projected usage at reset and projected time-to-limit. It is an estimate computed by the pure `lib/burnrate.mjs` from samples MrManager recorded, labelled `provider_reported: false`, with a `basis` (sample count, span); with fewer than 2 samples or too short a span it is `null` with a `reason`. `mr usage` also prints a one-line estimate summary per window to stderr. No model calls, no network. Tests: `tests/burnrate.test.mjs`.
- Fix (legislature): the hash chain now has an external head anchor (<data>/legislature-head.json, written atomically after commits). legislature_verify fails if the newest records were deleted, the chain was rewritten behind the anchor, or the anchor file is corrupt. Deleting the anchor file itself is still not detected (it is re-created); an anchor on separate storage is future work.
- Fix (SQLite): a write lock held by another process past `busy_timeout` surfaced as an uncoded `database is locked` error; it is now a retryable `E_UNAVAILABLE` (HTTP 503).
- Fix (compartments): the pseudonym secret file is written atomically (tmp + rename), so a crash cannot leave a truncated secret that rotates every pseudonym.
- Tests: `tests/adversarial-locks-state.test.mjs`; the tail-truncation test is no longer a `todo`.
- New (org propagation): versioned distribution manifest (`org/manifest.json` + templates) and ops `org_reconcile` (owner; dry run by default, `apply` for safe repairs only) and `org_reconcile_ack` (project). Checks registration, legislature seat, `reports/` + `REPORTING.md`, `competitors/`, `.mrm/testdeps.json`, the marked org-directives block in CLAUDE.md (also in the session start folder of nested layouts) and the mrmanager MCP server (report only). Never reads classified projects, never commits or deletes, refuses files with uncommitted changes. Hourly drift summary in the self-evaluation; `reconcile.autoApply` (default false). CLI: `mr org-reconcile`, `mr reconcile-ack`. See docs/ORG-PROPAGATION.md.

## 0.16.9 - 2026-12-24

- New (doctrine): `AI_OPS.md` and corporation-wide rules in AGENTS.md, CLAUDE.md and DevOps.md. Optional `reports.dir` (absolute path, off by default) also writes the hourly self-evaluation report there.
- New (CI): `.github/workflows/linux.yml` verifies native Linux on x86_64 and ARM64 runners on every push.
- New (docs): `docs/DISPATCH-ACCEPTANCE.md`, proposed acceptance gates for automatic remote dispatch (activation remains the owner's decision).
- Fix (install): `install`, `uninstall`, `rollback` and `repair` take a cross-process lock (`state/install.lock`, `E_INSTALL_BUSY` on timeout). Two concurrent upgrades could delete each other's version folder on Linux. CLI errors are now also printed to stderr.
- Fix (POSIX shim): the node path is single-quoted, so `$`, backticks, quotes and backslashes in the path no longer break the shim.
- Fix (MCP): a JSON line that is not an object (`null`, a number) crashed the server; it now answers -32600 and stays up. Batch requests get -32600 instead of silence.
- Fix (legislature): non-canonical session ids such as `T24:00Z` or `02-31` are refused instead of filing proposals under a slot that never opens.
- Known gap: deleting the newest legislative records with direct database access is not detected (no external chain-head anchor). Tracked in docs/KNOWN-ISSUES.md.
- New (Linux, verified on GitHub-hosted Ubuntu 24.04 x86_64 and ARM64, see docs/LINUX.md): XDG base directories, `/proc/meminfo` and sysfs probes, a POSIX install (`~/.local/bin` shim, generated systemd user units that are never enabled) and `secret-tool` credential storage. With no credential store, secret writes are refused with `E_NO_CREDENTIAL_STORE`; the plaintext `file` backend is now sandbox-only on every platform (it was reachable on non-Windows hosts before). Windows behaviour is unchanged.
- New (representative): `tools/representative.mjs` and `lib/representative.mjs`, a deterministic no-model helper that files a measured no-business `legislature_ack` for this repository when a live non-keeper AI session supplies its id. It never ballots, registers sessions or acts for another project; without a session it records the unmet obligation (see docs/LEGISLATURE.md section 12).

## 0.16.8 - 2026-12-23

- Fix (`mr local-run`): PowerShell drops a bare `--` before it reaches `mr.cmd`, so `mr local-run --kind smoke -- node ...` from PowerShell failed with a usage error (seen on the 0.16.7 install). The child command now also starts at the first token that is not one of local-run's own flags (`--kind`, `--root`, `--label`, `--json`). A `--` counts as the separator only directly after those flags, so a `--` in the child's own arguments is passed through. The parser lives in `lib/argsplit.mjs`, tested in `tests/local-run-args.test.mjs`.

## 0.16.7 - 2026-12-23

- Fix (single instance): before taking a fallback port the daemon probes its configured port and the next nine ports for a running MrManager daemon. A daemon of a different install there (another state directory, such as a parallel test sandbox on a neighbouring port) counted as a second instance, so the fallback daemon exited. `version` now reports `instance`, an opaque 12-hex hash of the state directory, and the probe only counts a daemon whose instance matches. A daemon that reports no instance (older versions) still counts, so the check stays fail-closed. This was the cause of the intermittent `blocked configured port` failure on the worker.
- New owner CLI `mr local-run [--kind K] [--root DIR] [--label L] [--json] -- <program> [args...]`: runs a program here without a shell, inherits its output, exits with its code, refuses to start above the coordinator memory limit (70%, or 90% when every worker is verified full) and records one ledger row (worker alias `local`, wall time, exit status; peak memory is reported as not measured). New owner-only ops `local_run_gate` and `local_job_record` (never on MCP). `exec_telemetry` now reports real `local` counts; local rows are excluded from remote counts, duration estimates, `jobStats` and compute utilization, and `local` is a reserved worker alias. See docs/MRLAN.md.

## 0.16.6 - 2026-12-23

- Fix (exec telemetry): a job record without a `wall_s`, `peak_cpu_pct`, `peak_mem_mib` or `dispatch_latency_s` figure (such as an older result file) made `exec_telemetry` throw a `TypeError`. A missing figure now counts as unmeasured.
- Fix (MrLAN probe): overlapping `refresh()` calls (the daemon tick does not await it) started duplicate `fleet.mjs status` calls and raced the backoff state. Concurrent refreshes now share one in-flight promise, and a worker's next-probe time is set before its status call is awaited.
- Fix (secrets): secret files were written in place, so a concurrent reader could parse a partial file and throw an uncoded `SyntaxError` out of registration and MCP calls. Writes are now temp file plus rename, and `readSecret` returns `null` for an unparseable file.
- Fix (MrLAN admission): on workers without configured volumes, admission ignored disk already budgeted by active leases and held snapshot bytes, and `disk_mb` defaulted to 0. Both are now subtracted, and a lease that states no `disk_mb` is charged a default per job kind (`JOB_DISK_MB`: smoke/demo 256, check/validate 512, test 1024, build/install 2048 MB; budgets, not measurements).
- Fix (MrLAN cleanup): held snapshots whose volume or dir was removed from config were never planned and counted against quotas forever. They are now planned record-only (`path: null`); no file outside a configured root is ever addressed.
- Fix (privacy): `compute_usage` per-worker rows aggregated every project's jobs for a project caller. They now cover only the caller's jobs, plus an `other_projects` counts-only summary. `compute_status.active_total` stays a fleet-wide count: aggregate, non-identifying fleet telemetry (totals, availability, capacity, congestion) is visible to all projects by owner decision.
- Fix (legislature): a `priority_bump` without `from_priority` skipped the P0 ceiling. The caller's best live lease priority is now looked up server-side (a supplied value can only be stricter), and an unknown priority is not routine (`priority_unknown_bounds_unverifiable`). Strict-tier `worker_allocation` no longer returns a distinctive `E_FORBIDDEN`; it gets the same refusal as an incomplete legislative request.
- Fix (exec telemetry): the result-directory cap kept the last N names in alphabetical order and could drop the newest; it now keeps the newest by mtime. Worker aliases such as `constructor` no longer collide with `Object.prototype` in `by_worker`.
- Fix (MrLAN schedule): `estimateMinutes` included fast failures in the median; it now uses successful runs (exit 0 or unknown) only and never goes below the 10 minute default.
- Fix (daemon): bad-token requests failed authentication before rate limiting and left no audit record. They now count against their own `anon:auth` rate bucket (`E_RATE_LIMIT` past the limit) and are audited as `auth.error` at most once per minute, with no token material.
- Tests: `tests/audit2-minors.test.mjs`; `tests/leg-resources.test.mjs` and `tests/mrlan.test.mjs` assertions that encoded the old behavior (routine bump with unknown priority, `E_FORBIDDEN` for strict, unfloored estimate) were updated; a complete strict-tier `worker_allocation` is tested to be refused with nothing filed.

## 0.16.5 - 2026-12-23

- Fix: the daemon could fail to start (exit code 1, seen on the 0.16.4 upgrade) when Windows refused the atomic rename of `discovery.json` because another process (another session or an MCP server) had it open (`EPERM`). `writeJsonAtomic` now retries `EPERM`/`EACCES`/`EBUSY` renames with a short bounded backoff (about 2 s) before raising.

## 0.16.4 - 2026-12-23

- Fix: `exec_telemetry` reported 0 remote jobs on real data because worker result files are written by PowerShell with a UTF-8 byte-order mark, which made every file fail to parse and count as no evidence. The mark is now stripped before parsing. Jobs run directly through MrLAN (not the daemon ledger) appear with worker `unknown`.

## 0.16.3 - 2026-12-23

## 0.16.2 - 2026-12-23

- Gated per-user provisioning executor (`lib/provision.mjs`, `docs/PROVISION.md`). New owner-only ops (never on MCP) `provision_plan_steps` (read-only: the fully pinned step list and its confirm token for one owner-allowlist tool) and `provision_execute` (`dryRun` defaults to true; a real run needs `dryRun:false` and the confirm token of the exact step list). Local Windows target only, under `%LOCALAPPDATA%\Programs\MrmTools`; no elevation, no shell, no free-form command strings. SHA-256 is verified before extraction or running anything; redirects are refused; zip extraction is defensive (no traversal, symlinks, zip64 or encryption). Every step is recorded in the audit log. Remote worker execution is not implemented: the step list is plain data for a future worker-side runner.
- `mrm-installers/1` entries accept an optional `verify` (`{exe, args}`, the post-install version check). `provision_*` refuses entries without it; `provisioning_plan` itself is unchanged and still `executes: false`.

- Fix (legislature): a missed-participation cause of `authentication_failure` is now inferred only from genuine credential failures. Audit rows for failed legislature calls carry `credential: true` only for `E_AUTH` or an unknown or ended representative session; "not on roster" and keeper-session refusals (also `E_FORBIDDEN`) no longer count.
- Fix (legislature): `append` mapped every UNIQUE violation to `E_CONFLICT` ("already recorded"). Only the idempotency indexes do now; a `seq` or `hash` collision from a concurrent writer is retried against the new chain head (up to 3 attempts) and, if still colliding, surfaces as retryable `E_UNAVAILABLE`.
- Fix (legislature): the default constitutional review now derives review flags from the decision's content (an `owner_config` implementation is owner-reserved authority under Article XV, so it is a violation without owner approval; nothing else is invented), and an unknown proposer is a `reviewer_not_independent` violation instead of skipping the check. Results stay advisory. Constitution text and rules are unchanged.
- Fix (work queue): the tier classification floor is applied inside `enqueue` (new `floor` option), so the scheduler's diagnosis work item can no longer be stored below the project's tier floor. No other op writes or lowers a classification (`work_update` has no such field and rejects it).

## 0.16.1 - 2026-12-23

- Fix (coordinator memory rule): a worker counted as "full" when it was merely busy (one active lease, no idle CPU, or a disk shortfall), which could lift the coordinator to the 90% ceiling while workers still had RAM. "Full" now means measured available memory minus the worker's reserve is below the smallest job budget; anything else keeps the strict 70%.
- Fix: a worker probe without a total memory figure (or with available above total) counted as `ok` and was admitted against the 2 GiB floor only. It is now `unknown_capacity` with zero admissible capacity.
- Fix: a worker `last_seen` in the future (clock stepped back) counted as fresh; it is now stale.
- Fix: volume free-space floors (25 GiB nvme, 10 GiB hdd) could be lowered by config; they can now only be raised.
- Fix: a config file that exists but is corrupt or half-written silently fell back to the defaults, which have no classification tiers. Loading now keeps the last good config of the process, or fails with `E_CONFIG`; only a missing file means defaults.
- Test: `every alternate blocked` assumed a port it could not bind itself stayed blocked; an ephemeral-range port held briefly by another process could come free and be taken by the daemon (seen once on the worker). The test now holds all ten ports itself, retrying with a fresh sandbox port.

## 0.16.0 - 2026-12-23

- Pacing policy: new owner config keys `pacing.seven_day_mode` (`pace` default, or `lead`) and `pacing.seven_day_hard_stop` (default 97, percent of the weekly window actually used). In `lead` mode the 5-hour window steers and a weekly projection above 100% alone no longer decelerates or pauses; actual weekly use at or above the hard stop pauses new work in every mode, with no acceleration within 5 points of it. Advisory only; documented in `docs/REPORTING.md` 7b.
- Coordinator memory rule (owner): on the coordinator, local lease admission keeps 30% of RAM free (at most 70% in use) while the worker machines have room. The 90% ceiling (10% reserve) applies only when every configured MrLAN worker is verifiably out of room (measured with no admissible slot) or outside its availability window; unknown, stale or missing worker telemetry keeps the strict 70%. `cfg.role: "worker"` keeps the 90% rule. `leases.coordinatorReserve`, `reserveFor(total, fraction)` (never below 10%); `lease_list` reports `effective_reserve_fraction`. Offload sends keep the 10% reserve, since sending is what relieves the coordinator.
- Fix: `mr fleet-run` admitted jobs against the 2 GiB floor only, because the status snapshot dropped the worker's total memory and the 10% reserve was computed from 0. The total is now passed through, and a missing total is refused as `memory_unknown`.
- Fix: a database error while recording a finished scheduler dispatch could surface as an unhandled promise rejection and stop the daemon, leaving the item `dispatching`. It is now caught, and the item goes back to the queue with `last_error: settle_failed`.
- New owner-only read op `exec_telemetry` (`mr exec_telemetry`, never on MCP; `lib/exectelemetry.mjs`): distributed-execution telemetry over a window. Counts local vs remote jobs (local is `null`/unknown, since local jobs are not recorded), remote pass/fail, dispatch latency p50/p95, and coordinator memory avoided as two separate buckets, `measured_mib` (only results that carry a measured `peak_mem_mib`) and `estimated_mib` (per-kind job budgets), never added together. A remote job is completed only with execution evidence (exit code plus a result file in state `done`, agreeing with the ledger exit status); otherwise it is `unverified` with a reason. Unknown measurements are `null`, never 0. Workers appear as aliases only; no path, host, user or IP is output.
- Result schema (backward compatible): `run-<job>.json` may carry `peak_mem_mib`, `peak_cpu_pct`, `wall_s` and `dispatch_latency_s`, each as `{value, measured}` (or a bare number plus `<field>_measured`). Old results without them parse as unknown. The worker-side wrapper is not part of this repository, so nothing here samples yet; see `docs/MRLAN.md`.
- Tests: `tests/exectelemetry.test.mjs` (synthetic fixtures only).
- Resource requests in the legislature (`lib/legresources.mjs`, `docs/LEGISLATURE.md` section 11). Every session record now carries a read-only `resource_docket` (shown by `legislature_session`): allowance pacing (state, class, action, binding constraint) and anonymous compute-queue totals (queued/running), built deterministically from `pacing` and `compute_queue`; no project names and no tiers are stored, unknown pacing stays `unknown`. New ops `resource_docket` (any caller; the owner also sees counts by classification tier with names only for standard projects; projects see their own counts and organization totals) and `resource_request` (registered project). A pure classifier splits requests into `routine` (concurrency lower, or raise within the pacing delta, one-level priority bump, one worker: recorded as an append-only `resource_routine` record, no ballot, no vote, no effect) and `legislative` (policy, threshold, tier or reserve changes, or anything beyond pacing or priority bounds: filed only through the existing proposal path with `rep_session` and a rationale). Nothing is generated from telemetry. Strict-tier worker allocation is refused. Optional config `legislature_resources` (`max_priority_step`, `max_workers`, `best_priority`). Constitution text and rules are unchanged. Tests: `tests/leg-resources.test.mjs`.

- Assignment hardening (schema 12 adds `paid_usage_flags`). Re-creating an assignment whose deterministic id belongs to a terminal row (cancelled, expired, accepted, rejected) now yields a new generation-salted id instead of returning the dead row. Projects can set only dispatched/acknowledged/in_progress/pr_open/cancelled; verifying/accepted/rejected moved to the owner-only, never-on-MCP `assignment_review`, so a project can no longer stamp its own result as MrManager-verified. A project-reported paid-usage signal is now recorded as a per-assignment flag (audited, owner-visible as `owner_review_needed`) that suspends new assignments and dispatch for that provider for every project (the allowance is one account; owner mandate: suspend on detected or reasonably suspected paid usage) without naming the reporter and without setting the provider-wide paid_usage level; the owner clears or confirms it with the new owner-only `paid_usage_review` (confirming suspends the provider for everyone). The dispatch lease is keyed to the authenticated project, not a caller-chosen name. Foreign id/branch/scope conflicts answer with one generic error; `provider_status` shows non-owners only their own active count and hides provider-wide communication/activity timestamps. Tier is re-checked on `assignment_update` and `assignment_ingest_status` (a project made strict after dispatch can only cancel).
- `compute_enqueue` refuses strict projects and elevated projects without `elevated_auto` (`E_FORBIDDEN`) instead of queueing items that can never dispatch.
- Testing-dependency manifest reader: `lstat` and regular-file/no-symlink/size checks before opening, and a generic JSON parse error with no engine message (no FIFO hang, no snippet leak through a symlink).

## 0.15.0 - 2026-12-23

Schema 9 (migration adds `leg_records` and `leg_inbox`) and schema 10 (migration adds `compute_queue` and `compute_settings`); both back up first.

- New read op `pacing` (`mr pacing`, HTTP, MCP; any registered caller, no project names): deterministic allowance pacing (`lib/pacing.mjs`). Projects consumption at reset from rolling velocities (`lib/forecast.mjs`) plus the measured workload rate, with a low/high band, and classifies it `dragging` (<90), `sweet_spot` (90-100), `pushing` (100-110) or `overheating` (>110), leaning toward the hotter class. Hysteresis (2-point margin, 3 consecutive ticks or 15 minutes) prevents oscillation. The binding constraint (five_hour, seven_day, promo, provider_limit:<window>, reserve) is named. Advice: `accelerate|hold|decelerate|pause_new_work` plus a bounded concurrency delta from `concurrency_advice`. Projections stay labeled `estimated`; unknown telemetry is `unknown` and holds. Summarized in the briefing and `ops_metrics`. Config: `pacing` (target 96.5, margin, hysteresis_n, dwell_s, step_max, reserve_pts, provider_limits). Documented in `docs/REPORTING.md` 7b.

- Automatic dispatch (default off): deterministic compute scheduler on the daemon tick (`lib/computesched.mjs`). New ops `compute_enqueue`, `compute_queue_list`, `compute_cancel` (project) and owner-only `compute_autodispatch` (never on MCP); new per-project MrLAN flag `auto_dispatch` and `mrlan.autodispatch_max`. Honors the project classification tier (strict is never dispatched; elevated only with `elevated_auto` and only to `trusted_ip` workers) and the 90% RAM rule (reserve max(2 GiB, 10% of RAM) on this machine and on the worker). Dispatches via the `mr fleet-run` path to available workers with known memory, one job in flight per worker, bounded kinds only on window-scheduled workers, 2 GiB free-memory reserve checked on this machine too; transient failures re-queue with backoff, a genuine test failure enqueues one deduplicated diagnosis work item, closing windows re-queue to an always-on worker. `fleetrun` now honors dated exceptions and the ledger median for the stop margin. See docs/MRLAN.md, Automatic dispatch.
- Memory reserve is now the larger of 2 GiB or 10% of a machine's measured RAM (at most 90% in use) for local leases, MrLAN worker admission and `mr fleet-run`. Never lower than before.
- Constitution 1.0.0 (owner approved 2026-12-23). `docs/CONSTITUTION.md`: the Usha Corporation Constitution (19 articles: authority order, member rights, representation, voting, mini/major/extraordinary sessions, resources, separation of powers, review, amendment, confidentiality tiers, owner-reserved authority, emergencies, audit, ratification status) with an Interpretation notes appendix on how each borrowed U.S. principle is adapted and what does not apply. `docs/constitution/US-CONSTITUTION.md`: verbatim U.S. Constitution and all 27 amendments from the National Archives transcriptions (sources and retrieval date recorded). New `lib/constitution.mjs`: `RULES`, `threshold(kind, {headcountRoster, weightRoster, yesHeads, yesWeight})` with exact BigInt rational math against the entire eligible roster, `review(decision, context)` against the immutable list and owner-reserved authority, and `sessionAt(ms)`. Tests: `tests/constitution.test.mjs` (exact boundaries, brute-force cross-check to roster 100, review violations, cadence, and a docs/rules divergence check).
- Owner-directed classification tiers (`strict` / `elevated` / `standard`), configured only in the owner's local config as `classification_tiers` (project-id prefixes or repo-basename globs; no project names in the repository). Enforced: strict is always restricted (public refused even for the owner), excluded from org-shared knowledge, limited to the `priority`/`blocked_on` council basis fields, never dispatched remotely and floored to workqueue class L4; elevated needs an audited `override_tier` for public disclosure, remote dispatch only to `trusted_ip` workers (never automatic without `elevated_auto`) and floors to L3. Standard is unchanged.
- New owner-only op `classification_tiers` (`mr classification_tiers`; never on MCP, no write op). `mr verify` reports a strict project that is public, remote-enabled, leased or org-shared.
- 15-minute legislature (`lib/legislature.mjs`, `docs/LEGISLATURE.md`). Sessions every UTC quarter hour: major at :00, mini at :15/:30/:45 (96 per day), plus extraordinary sessions opened at once by a passed escalation motion. Cadence, whole-roster denominators, thresholds (ordinary 1/2 strict; escalation and amendment proposal 2/3; amendment ratification 3/4; both head count and weight) and missed-participation causes are read from `lib/constitution-rules.json`.
- Roster and owner-policy weights frozen per constitution 4.2: at the session's first recorded proposal (a filed agenda counts at open), ballot, acknowledgment or escalation motion, else at close; one append-only `roster_freeze` record. Drawn from every pool's eligible roster (keepers never seat). Deliberation T+0..8 min, ballots T+8..13, tally at T+13, decisions effective from the next slot; never retroactive.
- Structured proposals (type, scope, duration, effective time, implementation, terms, basis, 150-word rationale). Major-only types are refused for mini sessions. Amendments pass a proposal stage and a separately recorded ratification stage at the next major session; ratified amendments stay pending owner approval.
- Ballots are final (one per representative per item; `E_CONFLICT` on any second ballot). Representatives must name a live non-keeper AI session; enrollment, owner and keeper credentials cannot vote. Attendance = a ballot on every item, or a no-business acknowledgment with a structured capacity assessment. Every absent roster member gets a missed record with a conservatively inferred, labeled cause; `legislature_explain` appends a documented cause without changing attendance.
- Append-only, hash-chained records: `sha256(prev_hash + canonical JSON)`; SQLite triggers refuse UPDATE and DELETE; `legislature_verify` (owner) checks the chain. Restart catch-up closes overdue sessions with their real close time, records never-opened slots as `not_held` (`scheduling_failure`, no invented roster) and never backdates a ballot.
- Durable cursor-based notification inbox per project; only major/extraordinary results are published to the shared channel, as counts and outcomes. The daemon adds a timer aligned to legislative boundaries next to its 60-second tick.
- New ops: `legislature_agenda`, `legislature_propose`, `legislature_ballot`, `legislature_ack`, `legislature_escalate`, `legislature_explain`, `legislature_session`, `legislature_history`, `legislature_attendance`, `legislature_inbox` (MCP), `legislature_verify` (owner only). All non-owner output passes compartment redaction (`redactLegislature`); the compartments leak scan covers them.
- Mandatory testing and build dependency manifest `.mrm/testdeps.json` (`mrm-testdeps/1`; `docs/TESTDEPS.md`, `lib/testdeps.mjs`). Strict validator (unknown fields rejected, size limits, argv arrays only with no shell metacharacters or shell interpreters, env NAMES only with secret-looking names refused, `source` pointers to package.json/.nvmrc/CMakeLists/pyproject), minimal semver matcher, worker capability report (`mrm-worker-caps/1`, `parseCapabilities`; unverified capability is never available), `eligibility(manifest, workload, inventory)` honouring portable/os_specific/arch_specific/gpu/hardware/interactive/production_sensitive/local_only (a remote pass is never evidence for another OS or hardware), and a pure `provisioning_plan` that yields steps only from an owner-local pinned, checksum-verified installer allowlist (`mrm-installers/1`); everything else is `needs_owner_approval`. Nothing installs or runs anything.
- New ops `testdeps_validate` (project, MCP), `testdeps_status` (any, MCP; non-owner output redacted per compartments) and `worker_eligibility` (owner only, never on MCP). A project that registers without a manifest is not refused: non-compliance is audited (`testdeps.noncompliant`) and listed in briefing blockers. MrManager ships its own manifest (`npm test` portable; installer tests os_specific windows).
- Tests: `tests/testdeps.test.mjs`.
- The hourly council keeps running unchanged and still decides per-pool allocation plans and transfers (`docs/COUNCIL.md`).
- Thresholds and constitutional review come from `lib/constitution.mjs` (`threshold`, `review`); decisions are mapped onto constitution decision kinds and a ratification counts as having a recorded proposal stage only when its stage-1 item passed. Legislative decisions are advisory records; nothing executes them automatically.
- Tests: `tests/legislature-unit.test.mjs`, `tests/legislature.test.mjs`; exact schema assertions updated to 9 / 10 migration slots.

Schema 11 (self-contained migration `MIGRATION_SQL_ASSIGNMENTS` in `lib/assignments.mjs`).

- Remote-engineering provider registry (first provider: `duet`) and durable assignment registry, advisory only and separate from the claude/codex usage pools. Provider facts (allowance with a source of `provider_reported`, `owner_entered` or `unknown`, per-repository authorization with evidence, concurrency limit, auth status, last communication, last verified activity, paid usage) default to unknown and nothing is hard-coded. Paid usage `suspected` or `detected` suspends the provider: new assignments and dispatch are refused, only the owner clears it, and there is no fallback to another provider.
- Assignments have deterministic ids (`asg-` plus SHA-256 over canonical JSON), idempotent create, a validated state machine, one owner per branch per repository (unique index), scope-overlap and stale-base refusal, expiry, a single-holder dispatch lease, and `draft_pr_only` release restrictions.
- `mrm-assignment/1` manifests (JSON in a fenced block after a stable marker, rendered as an issue body) and a strict `mrm-assignment-status/1` report parser (size limited, no unknown keys, workers may report only acknowledged, in_progress or pr_open). The `gh` transport adapter is disabled by default, has no network path outside an injected executor, and is not wired to any op.
- Classification tiers apply to assignments: strict projects are refused for remote providers (`tier_strict`); elevated ones need the owner-set provider flag `trusted_for_elevated` (default false).
- New ops: owner-only `provider_register`, `provider_update` (never on MCP); `provider_status`, `assignment_create`, `assignment_get`, `assignment_list`, `assignment_update`, `assignment_cancel`, `assignment_manifest`, `assignment_ingest_status`. Assignments follow compartment rules: other projects get `E_NOT_FOUND`, and provider repository authorization is shown to non-owners only for their own repositories. See `docs/PROVIDERS.md`.

## 0.14.0 - 2026-12-23

Schema 8: migration 7 adds `worker_exceptions`; migration 8 scopes active compute-lease uniqueness to (project, job_key). Both back up first. Anonymous project names widen to 12 hex characters, so existing ones change once.


- Fleet plan wired into the daemon tick (advisory, deterministic, no model calls, no network). Each tick computes per-worker phases (`available`, `draining`, `offline_expected`, `unknown`), worker alerts and drain plans from the stored worker telemetry and persists them in the daemon state file. A worker inside its stop margin or in scheduled downtime gets a drain plan: leases to checkpoint and the always-on worker to redistribute to. Nothing is stopped or moved. Unknown CPU, memory or disk telemetry is `unknown`, never `available`; scheduled downtime is never an alert.
- New project-readable op `fleet_plan`: the last tick's plan. Other projects' leases are counted, never named.
- A sanitized channel notice (no names, hosts or paths) is published only when a worker's phase changes, not every tick.
- AuthWatch: explicit validated `restore(saved)` on the breaker replaces the daemon's synthetic lockout-event replay. Persisted `state/authwatch.json` is now versioned (`version: 1`; unversioned legacy files still load if valid). A corrupt, malformed or unknown-version file fails safe to `open` with reason `restore_invalid`; restore never weakens an open breaker, preserves `tripped_at` and never auto-closes. Breaker semantics are otherwise unchanged.
- New owner-side CLI `mr fleet-run --worker W --root REPO --job KIND`: refuses outside the schedule window or stop margin, on unknown or insufficient worker memory, for unregistered repositories and for classifications that forbid remote dispatch; otherwise runs fleet send then run, parses test counts and records a ledger row. Output is redacted. Not exposed on MCP.
- New owner-only op `compute_job_record` (never on MCP) that appends one `compute_jobs` ledger row; first caller of `recordJob`.

- Dated one-time availability exceptions for MrLAN workers. New owner-only op `worker_exception` (`add` / `list` / `remove`; never on MCP): `{worker, start, end, kind: 'available'|'unavailable', reason}`, ISO times with offset, at most 12 h, end must be in the future, expired exceptions ignored and pruned. The permanent schedule (bessie always; precision 08:00-22:00 America/Detroit) is unchanged outside an exception, and precision is never woken overnight without one.
- `availabilityC` honors exceptions (stop margin included); probing, lease admission, drain planning and dispatch plans use it.
- Fleet monitor now uses MrLAN's availability instead of its own duplicate schedule table (the `SCHEDULES` export is removed; `scheduleState(name, nowMs, exceptions)`), and shows an excepted worker as scheduled.
- `mr fleet-monitor`'s op caller now passes arguments.
- Tests: `tests/schedule-exceptions.test.mjs`; exact schema-version assertions updated to 7 / 8 migration slots.
- Daemon port fallback. If the configured port (default 48740, 127.0.0.1) cannot be bound (`EACCES`, e.g. a Windows excluded port range, or `EADDRINUSE` held by another program), the daemon tries configured+1..+9, then an OS-assigned port. The live port is written atomically to discovery.json (`api.endpoint`, `daemon.port`, `daemon.fallback`, `daemon.configured_port`) and daemon.json. `status` reports `port`, `configured_port`, `fallback_port`.
- Single instance is preserved: before using any alternate the daemon probes the configured port, the alternates, and the ports in discovery/daemon.json; if a MrManager daemon answers it exits with code 3. It never takes a port held by a live MrManager daemon.
- `mr verify`/`mr doctor` add a "daemon port" check and a `notes` entry when running on a fallback port. `mr repair` no longer overwrites discovery while a current daemon is running.
- `port_fallback: false` in config.json disables the fallback. All clients already resolve the port through discovery first.
- Install edge-case tests (`tests/install-edge-*.test.mjs`): awkward paths (spaces, unicode, apostrophes, `%`/`&`, long), shim quoting and execution, read-only files, `current` as junction vs copied folder across upgrade/rollback/repair/uninstall, interrupted upgrades, data reuse after uninstall, newer-schema refusal, concurrent upgrades.
- Fix: `mr repair` now restores a half-copied version folder from the running source (an interrupted upgrade left `current` without `mr.mjs`) and no longer throws when the daemon cannot start; it reports the failure in its steps instead.
- Property and fuzz tests (`tests/property-*.test.mjs`, seeded, replay with `MR_PROP_SEED`): schema validation over every op, basis, compartment scrub, channel sanitizer and council invariants. Fix found by them: `makeViewer` now scrubs upper-case hidden ids and paths with mixed or doubled separators, and replaces paths before bare ids even when the path pattern is shorter.
- Crash-recovery tests (`tests/crash-*.test.mjs`): SIGKILL of a sandbox daemon mid-write-loop (integrity, atomic result+idempotency, exact replay, stale `discovery.json` recovery); failure injected between and inside migration steps (data intact, pre-migration backup, `install` leaves the manifest untouched); torn `authwatch.json`, `compartment.key`, `discovery.json`, keeper lock/state files, council JSON, daemon state; SQLITE_FULL, read-only database and blocked atomic-write targets; keeper backoff 5→60 s and recovery on an injected clock.
- Fix: the enrollment keeper's client used whatever endpoint `discovery.json` named, so a torn or tampered file could redirect the project key off-loopback. It now accepts only `http://127.0.0.1:<port>/v1`, as `lib/client.mjs` already did.
- Concurrency/race suites (`tests/concurrency-*.test.mjs`, real child processes on one shared DB / daemon): work-queue claims, lease capacity and the browser single-holder rule, idempotency keys, council ballots, keeper lock, heartbeat vs reaper. Two defects found and fixed: keeper takeover could crash with EPERM or let two keepers both acquire the lock (takeovers now serialised by a takeover mutex), and an idempotent call racing another process on the same DB could fail with "database is locked" or repeat its effect (the key is now re-checked under the write lock).
Compartment-isolation fixes from an independent review.

- Fix (high): `keepers` leaked a restricted project's repository path to other projects (the username redaction ran before the viewer scrub, so the scrub no longer matched). Non-owner callers now get only pseudonym, alive, registered and kind for hidden projects (no root, pid, last_result), and the viewer scrub runs on raw values before any redaction.
- Fix (medium): linked-worktree paths (session worktrees) of hidden projects are now scrubbed in every non-owner output.
- Fix (medium): `compute_lease` no longer answers `duplicate_job` across projects: active-lease uniqueness is per (project, job_key), so a project cannot probe or collide with another project's job keys. `duplicate_job` is no longer returned.
- Pseudonyms are now 12 hex chars (`member-xxxxxxxxxxxx`), so existing pseudonyms change once on upgrade (stable afterwards). A pseudonym collision fails closed (E_INTERNAL).
- Non-owner council/reconcile output is ordered by the shown value (pseudonym or public id), not by real id or recency.
- Known follow-ups are listed in docs/KNOWN-ISSUES.md.

## 0.13.0 - 2026-12-23

Schema 6 (migration adds `council_metadata_policy`; backs up first).

- Compartment-safe council deliberation. A statement and/or proposal may carry a structured `basis`: closed enums and bounded numbers only (`priority` P0-P5, `workload`, `demand_pph` 0-100, `deadline`, `release_gate`, `blocked_on`, `confidence`). Unknown keys and free text are rejected with E_INVALID. A statement may consist of a basis alone.
- New op `council_metadata_policy` (owner for any project, a project only for itself; no `fields` reads): the project authorizes which basis fields other projects may see. Default is none, so the view stays `{stage, shares, at}`. Revoke with `fields: []`. The policy applies equally to public projects, never reveals identity, and the author and owner always see the full basis.
- Basis is kept out of audit details; restricted projects need no disclosure change to register, be seated, deliberate, propose and vote.
- CLI: `--basis '<json>'` on `mr statement` and `mr propose`.
- Fleet monitor: one `fleet.mjs status <worker>` per scheduled worker, run concurrently. A worker in scheduled downtime is never contacted. A failure on one worker no longer hides the others.
- Fix the intermittent sandbox-test failure (see docs/KNOWN-ISSUES.md):
  - The test drew random ports, and about 9% of that range is a Windows excluded port range here. The test port now comes from the OS.
  - `startDaemon` now reports an early daemon exit with its reason instead of a silent `running: false`.
  - A git timeout now reports `E_UNAVAILABLE` (deadline 30 s, `MR_GIT_TIMEOUT_MS`) instead of a false "not registered".
- docs/PRIVACY.md records the historical privacy exposure and its remediation.

## 0.12.2 - 2026-12-23

- Fix (found by running the suite on a remote worker): in an SSH network-logon session Windows lets you create a junction but will not follow it, so the installed current folder was unreachable. The installer now checks that current\mr.mjs is reachable and otherwise copies the version folder instead. The full suite passes on the remote worker.

## 0.12.1 - 2026-12-23

Schema 5 (remote job evidence ledger).

- Schedule-aware MrLAN dispatch: per-worker availability windows in America/Detroit time, aware of daylight saving. Defaults: bessie always, precision 08:00-22:00. No new work is started within 5 minutes of a window closing, or when a job's expected duration (the median from the ledger) would cross it. A worker in its scheduled downtime is never probed or woken, and it shows as offline_expected, not as an alert.
- A worker status of disk 0 with CPU null is a known probe defect. Disk is treated as unknown, never as available or full, and disk-dependent leases are refused. Memory admission keeps the 2 GiB reserve.
- Evidence ledger (compute_jobs): worker, job kind, transfer and execution time, exit status, test counts, and time saved against a local baseline. drainPlan proposes let-finish, redistribute or run-local before a window closes. It is planning only.
- `mr fleet-monitor [--interval 60] [--once] [--plain]`: a live console dashboard the owner runs in their own window. It shows workers, RAM, CPU and disk (unknown when not measured), leases, browser hold, auth watch and usage pace. It makes one status probe per refresh (at least 30 s apart) and redacts addresses, hostnames and paths.

## 0.12.0 - 2026-12-23

Schema 4 (browser hold; migration backs up first).

P0 incident response (Windows account lockouts from automated Chromium):
- Browser hold (enforced inside MrManager's own admission): `class: "browser"` lease requests and `lease_admit` are denied with `browser_hold` at every priority, including P0, while the hold is on. The hold is ON after migration, and if its table is missing it is treated as ON. Only the owner can lift it (`browser_hold_set`). Launchers that do not call MrManager are not blocked by it; the channel suspension notice covers them.
- When the hold is off: one browser lease machine-wide; requests must declare browser reuse and at most one browser, so fresh profile per test is refused.
- Authentication watch (`auth_watch`, `auth_watch_reset` owner-only): a circuit breaker that trips on correlated failed logons or lockouts from automated Chromium, or, when the Security log is unreadable (non-elevated), on a high Playwright browser launch rate. A trip sets the browser hold and posts a notice. It never closes by itself; reset needs the cooldown plus the owner. Its state survives restarts. It never reports "no failures" when the log cannot be read.
- docs/BROWSER-TESTING.md and docs/AUTHWATCH.md: incident policy, preferred launch pattern, isolated environments, resume procedure.

Knowledge authorization (owner doctrine):
- Each project is `public` or `restricted` (default restricted; owner sets it with `project_disclosure` or `approve --disclosure`). Non-owner callers see restricted projects only as stable pseudonyms (`member-xxxxxxxx`), in every op and in posts to the shared channel. Restricted authors' council text is withheld from others.
- Responding to or cancelling a transfer request you are not party to returns E_NOT_FOUND, the same as a missing one.
- `knowledge` returns the caller's own rows plus approved organization-shared contributions (`knowledge_publish`, owner `org_approve`, `knowledge_revoke`; expiring and audited).
- MrManager holds no credential for any other service's knowledge, and the owner token is not a knowledge clearance.
- A test scans every non-owner op over real HTTP for restricted identities.

## 0.11.1 - 2026-12-23

- Fix: the HTTP router accepted only letters in op names, so every op with an underscore (`lease_*`, `work_*`, `compute_*`, `lease_observations`) returned 404 over HTTP and MCP since 0.10.0. Handler-level tests passed, which hid it. A new test calls every registered op over real HTTP.

## 0.11.0 - 2026-12-23

Schema 3 (lease observations; migration backs up first).

Operational:
- Provider exhaustion and recovery detection per pool (available / exhausted / recovering / unknown), shown in `status` and `utilization`. Recovery is confirmed only by a fresh provider reading, never by the clock alone. On recovery, resumable queued work is announced (counts only).
- While a pool is exhausted, `work_claim` offers only deterministic work.
- Retention: ended sessions (14 d), terminal leases and work items (30 d), audit (90 d; error rows 7 d), lease observations (30 d).
- `mr mcp-config --root . [--provider claude|codex] [--write] [--force]`: prints, or merges into `.mcp.json`, a project-level MCP entry that points at the stable install path.
- Briefing reports the install commit and branches when available. Failed reminders are retried, and scheduling follows the daemon clock.

Advisory:
- Lease observation mode: every admit and request decision is recorded. `lease_observations` reports would-block counts, false-positive candidates, decisions on unknown telemetry, and an `enforcement_ready` verdict. Enforcement stays off.

Security:
- Keeper autostart value names are unique per repository root (folder name plus a hash), so one repository can no longer overwrite another's login entry. A drive-root path no longer breaks quoting.
- Lease ids owned by another project return E_NOT_FOUND, the same as missing ids (no enumeration oracle).
- `work_update` on a claimed item requires the claimant session.
- Briefing text from projects is flattened to one line, so it cannot forge report sections.
- Hardware bottleneck names are allow-listed in self-evaluation text.

Docs: COUNCIL.md (how to take part genuinely), ONBOARDING.md (10-step checklist).

## 0.10.0 - 2026-12-22

Schema 2 (migration backs up the database first; v1 data preserved, covered by a test).

Enforced (deterministic behaviour of the daemon):
- Session kinds: `sessions.kind` (NULL = AI, `keeper`). Keeper registrations/heartbeats (client `keeper`, session `keeper-*`, or `kind:'keeper'`) never bump `last_active`, never seat a project, give no weight, and are excluded from `projects`, `health` and `diagnostics` active counts. Existing keeper rows are tagged by the migration.
- `last_active` is marked only for validated non-keeper calls and is rolled back if the call fails, so failed calls no longer keep a project eligible (the mark is provisional so the call itself still sees the caller seated).
- Heartbeat revives a session that exists and was not ended, however long ago it was seen. Session ttl is 300 s; `tick` ends sessions silent for 4 x ttl.
- Council roster = approved AND (fresh non-keeper session OR AI activity inside the eligibility window).
- Failed project calls are audited as `<op>.error` with the error code only.
- `lease_request` and `compute_lease` are refused (`E_FORBIDDEN`/`E_CONFLICT`) for keeper sessions or projects with no AI activity.
- Tests changed on purpose: the enrollment restart and silent-agent tests now expect a session to be revived until 4 x ttl and ended after; the version assertion is 0.10.0. The `(2b)` discovery-port test is no longer marked todo and passes.

Advisory (recommendations only, nothing is enforced, spent or redeemed):
- Read-only ops `forecast`, `selfeval`, `utilization` (plan state advances once per 60 s tick, persisted in `daemon-state.json`; promo targets from `utilization.promo`, redemption is never automatic), `reconcile` (council counts come only from recorded council state; none recorded = unavailable), `keepers`, `briefing`.
- Local execution leases (`lease_*`, enforcement off), persistent work queue (`work_*`, `mr blockers`).
- Daemon tick (60 s, no model calls): lease expiry/promotion, forecast recording (at most every 5 min per pool and window) and settlement, utilization plan. With `channel.dir` configured: lease notifications, an hourly sanitized self-evaluation and health report, the 08:00 America/Detroit briefing and promo reminders (state in `schedule.json`). `planned_manual_reset` is a notice only.
- Enrollment keeper CLI: `mr keeper run|status|autostart [--apply]`.

Experimental / disabled by default: MrLAN compute pool (`compute_*`, `mrlan.enabled` false, never dispatches).

Not implemented: enforcement of leases or allocations, automatic remote dispatch, automatic reset redemption or paid spending, automatic knowledge contribution.
## 0.9.1 - 2026-12-22

- Fix: `report` and `error` rejected `<role>.<model>.` event ids, so every live productivity report failed with E_INVALID. Dots are now allowed.
- Fix: calling `mr.cmd` by its quoted full path from Git Bash, with quoted arguments and a profile path containing a space, broke in cmd.exe. Discovery now publishes `cli.sh` with usage guidance.
- Regression tests for both (`tests/regression-cli.test.mjs`).

## 0.9.0 - 2026-12-22

- Staffing advice uses measured productivity samples (`lib/productivity.mjs`): pool-level, tasks self-reported, usage provider-measured.
- The daemon watches the coordination channel every minute (`lib/channelwatch.mjs`). `mr channel [--addressed]` returns metadata only and flags unsafe posts.
- Passed plans adapt across roster changes (`carried:adapted`) instead of resetting to baseline.
- `status` degrades gracefully under clock skew.
- Upstream ledger audited: 8 repos, all MIT or Apache-2.0. Ideas adopted, no code copied.

## 0.8.1 - 2026-12-22

Fixes from a 34-case adversarial council suite (tests/council-adversarial.test.mjs, 85 tests total).
- A 0-byte database, or a database with foreign tables and no schema version, now fails closed instead of being silently re-initialised.
- Once any ballot exists, the ballot stays frozen even if the clock steps back inside the hour.
- `additionalProperties:false` can no longer be bypassed with inherited names (constructor, toString).
- Prototype names (valueOf and similar) no longer resolve as transfer request ids.
- Knowledge export rows carry `final` (the hour has closed) and `source`, as MrsKnowledge requested.

## 0.8.0 - 2026-12-22

Rapid Fire staffing, hardware telemetry and coordination-channel tooling. Still advisory.
- `staffing` (API, CLI and MCP): per-role admission advice for development, testing, sharpening, mrsk_historian and git_historian.
  - Ceilings at 1x, 3x and 4x are 34, 102 and 136 per group. The owner's authorized level sits in `config.rapid_fire.authorized_level`.
  - Advice is bounded by provider telemetry (5-hour and weekly windows independently), reserves, burn-rate forecast, expiring capacity and hardware limits.
  - Stale telemetry holds staffing; unknown telemetry degrades it. A throughput regression steps staffing back, and growth comes in increments. A checkpoint warning precedes exhaustion.
  - Outside the policy window (ends 2026-12-25 02:59 ET) staffing falls back to 1x. The holiday multiplier is informational only and never applied.
- `hardware`: measured CPU load, memory and power state, cached for 30 s, with bounded backoff on the power probe. A summary appears in `status`.
- `lib/channel.mjs`: atomic, never-overwriting publishing with unique IDs and UTC names; a sanitizer that blocks tokens, keys, emails, user-profile paths and private keys; and a deterministic reader. The reader's cursor is a seen-set, so same-second messages are never skipped.
- 51 automated tests: core integration plus the staffing, hardware and channel suites.

## 0.7.1 - 2026-12-22

Security and reliability fixes from an independent review.
- The `shutdown` operation was declared but had no handler, so every stop fell back to a hard kill after 10 s. Daemons now stop gracefully.
- An enrollment token can no longer rotate an existing project key; doing so allowed any local holder to take over a project. Rotation now needs the owner: `mr approve <project> --rotate`. Concurrent first starts get `KEY_EXISTS` and pick up the key the other session wrote.
- Idempotency keys are bound to the operation and its arguments, and are recorded in the same transaction as the mutation.
- Backups use `VACUUM INTO`, which includes committed WAL content, so rollback cannot lose recent writes. A failed rollback now restarts the daemon.
- Register accepts only absolute local drive paths; UNC and relative paths are rejected.
- The daemon binds its port before touching state, so a losing second instance writes nothing.
- MCP keeps a heartbeat running while pending, so approval takes effect without agent action. It re-registers on E_AUTH and E_NOT_REGISTERED, rejects non-object arguments, and sanitizes idempotency keys.
- Each project may open at most 20 transfer requests per hour. The roster is capped at the 100 most recently active projects. `report` checks pool membership. Uninstall refuses to run when data or configuration overlaps the application folder.

## 0.7.0 - 2026-12-22

Canonical installation, startup, registration and onboarding. Still advisory: nothing is enforced.

- Canonical per-user paths: application `%LOCALAPPDATA%\Programs\MrManager` (versioned, `current` junction), configuration
  `%APPDATA%\MrManager`, cache `%LOCALAPPDATA%\MrManager\Cache`, operational data `<Desktop known folder>\projects\MrManager data`.
- Installer: `install`, `upgrade`, `uninstall` (keeps configuration and data), `repair`, `verify`/`doctor`, `rollback`, `migrate`.
- `mr` and `mrmanager` aliases (cmd, PowerShell, sh) on the user PATH; HKCU Run autostart through headless conhost; single daemon instance.
- Credentials (owner, enrollment, per-project keys) are protected with Windows DPAPI; the daemon stores only SHA-256 hashes.
- Versioned API `/v1/<operation>` with typed schemas, deterministic error codes, request IDs, idempotency keys,
  rate limiting, bounded requests and responses, audit log, and capability and version discovery.
- `discovery.json` in `%LOCALAPPDATA%\MrManager` (no secrets).
- Registration by Git identity (one project across worktrees), with the statuses REGISTERED, PENDING_APPROVAL, QUEUED, DENIED and DEGRADED.
  The owner approves a root, and repositories under it are approved automatically.
- The MCP server registers itself, sends a heartbeat every 60 s and deregisters on exit. Owner operations are never exposed over MCP.
- Councils per provider pool (claude, codex) with dynamic rosters. The roster stays open until the first proposal, vote or request.
  A passed plan governs the next full hour and carries over. Statements are capped at 150 words. Markdown and JSON transcripts go to the data folder.
- Transfer lifecycle: REQUEST, COUNTEROFFER, ACCEPT, REJECT, CANCEL, EXPIRE. No debt, no transfers across pools, floors protected.
- Telemetry: Claude reuses the existing monitor (cache file plus the owner's reader, run by the daemon only).
  Codex reads the rate_limits that Codex logs locally. Account-level measurements are never attributed to one repository.
- Checkpoints, self-reported economics, and a private knowledge export (format `mrmanager.knowledge.v1`).

Breaking changes from 0.6: the API moved to `/v1`, the default port changed to 48740, and `owner.json` was replaced by
the canonical configuration. A winning plan now governs the following hour instead of the remainder of the current one.

## 0.6.0

Advisory prototype: monitor, hourly dual-majority council, transfers, and CLI, API and MCP.
