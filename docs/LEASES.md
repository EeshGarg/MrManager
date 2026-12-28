# Protected execution leases (advisory)

`lib/leases.mjs` lets repos reserve local machine resources before heavy work (builds, test suites, indexing) so a
release gate is not starved by concurrent workloads. It is **advisory**: enforcement is off (`ENFORCEMENT = false`).
Nothing is ever killed, paused or launched. Higher-priority requests only *ask* lower leases to yield.
Remote workers remain in `lib/mrlan.mjs` (`compute_leases`); this module is local-machine only.

## Priorities
P0 critical (release gates, production verification) … P3 normal … P5 background/opportunistic. Lower number wins.

## Request
`lease_request {session?, priority 0-5, purpose (<=128), cpu_pct 0-100, mem_mib, disk_mib, io low|med|high, ttl_s 10-3600 (default 300)}`

Coordinator memory floor: on the coordinator, lease admission keeps `leases.min_free_mib` of measured RAM free (default 2048; values below 1024 are raised to 1024) instead of the fraction-based reserve. A heavy request that would leave less is denied with `memory_floor` at every priority (`lease_admit` answers the same for heavy work while free memory is below it) and queued heavy leases are not promoted. Granted leases are not revoked.
→ `{ok, decision: granted|queued|denied, reasons[], lease?, position?, notifications[], mode:'advisory', enforced:false}`.
Heavy = `cpu_pct>=25 || mem_mib>=1024 || disk_mib>=1024 || io:'high'`.

Admission uses a **measured** `hardware.mjs` sample (`cpu_load`, `mem_total_bytes`, `mem_free_bytes`) plus `disk_free_mib`
(not yet in hardware.mjs; supply it from `fs.statfsSync`). Rules:
- A memory reserve is always preserved: `sum(live mem) + request + reserve <= measured total` and `request + reserve <= measured free`. The reserve is the memory floor on the coordinator, and max(2 GiB, 10% of total) in the worker role.
- CPU: `sum(live cpu_pct) + request <= 100` and `request <= measured idle %`. Disk: `sum(live disk) + request <= disk_free_mib`.
- Only the new request is compared with measured free, reservations are compared with measured totals, so nothing is counted twice.
- Missing telemetry is never capacity: memory unknown → `denied` (`telemetry_unknown`); heavy request with unknown CPU, or disk request >= 1 GiB with unknown disk → `denied` (`telemetry_unknown`). Light requests need only memory telemetry.
- `exceeds_capacity` (can never fit) → denied. `insufficient_memory|cpu|disk` → **queued**. `queue_ahead`: an equal-or-higher-priority request is already waiting. `queue_full`: 20 queued per project.

Queued requests are promoted strict priority → FIFO (the head blocks, so a small P5 cannot starve a waiting P0) on every
release, expiry, reclaim, renew, list and admit, and when `tick` runs. A queued request that waits longer than its `ttl_s` is cancelled.

## Lifecycle
States: `queued → active ⇄ yield_requested → released | expired | reclaimed`.
- `lease_renew {id, ttl_s?}` extends the ttl (own leases only).
- `lease_release {id}` is idempotent; a second call is a no-op and reports the final state. Returns `promoted[]`.
- Expiry: live lease past `expires` → `expired`.
- Crash reclaim: when a session list is supplied, a lease whose owning session ended, or whose heartbeat is older than `2 × GRACE_S` (360 s), is `reclaimed` (also applies to queued requests). Session missing from the list is treated as stale once the lease itself is older than that.

## Yield (advisory)
When a request queues, strictly lower-priority live leases (P5 first, newest first) are marked `yield_requested` — the
minimal set whose release would let the request fit; if even all of them would not suffice, none are marked. Each newly
marked lease yields one notification `{to_project, kind:'yield', lease_id, reason:'higher_priority_work_pending'}`;
promotions yield `{kind:'granted', reason:'capacity_available'}`. Notifications contain no paths, purposes or other detail.
The coordinator publishes them on the shared channel; a `yield_requested` lease still counts as reserved until released.

## Admit (what repos consult before heavy work)
`lease_admit {priority, heavy?}` → `{ok, reason, blocking_lease:{id,project,priority}|null}`. Not ok when `heavy` and priority >= 3
while an active/yield_requested P0/P1 lease of **another** project exists (`higher_priority_lease_active`). Queued P0/P1 do not block.
Light work and P0-P2 callers are never gated. Callers should poll or wait for the `granted`/release signal; the answer is advice.

## Exports
`MIGRATION_SQL`, `OPS_FRAGMENT`, `createHandlers({db, now, tx, hw})`, `request/renew/release/list/admit/expire/promote/tick(db, opts)`,
`fit`, `capacityOf`, `isHeavy`, constants `RESERVE_MIB, GRACE_S, PRIORITIES, MODE, ENFORCEMENT`.
`hw: (nowSeconds) => sample`; handlers read `sessions(project,id,seen,ended)` from the DB for crash reclaim, and treat a throwing/absent `hw` as unknown telemetry (deny).

## Integration steps (not done in this change)
1. `lib/paths.mjs`: bump `SCHEMA_VERSION` by one; `lib/store.mjs`: push `MIGRATION_SQL` from `lib/leases.mjs` onto `MIGRATIONS` (same pattern as mrlan's).
2. `lib/ops.mjs`: spread `OPS_FRAGMENT` into `OPS` (all `auth:'project'`, none owner; they appear over MCP automatically).
3. Daemon: build `hw = now => ({...hardwareSampler().sample(now), disk_free_mib: <fs.statfsSync(dataDir) bavail*bsize/1048576>})`, merge `createHandlers({db, now, tx, hw})` into the handler table, and run `tick(db,{now, sample, sessions})` on the existing maintenance timer so expiry/promotion occurs without a request.
4. Publish returned `notifications` on the shared channel (coordinator); keep any enforcement flag off.
5. Repos call `lease_admit` before heavy work and `lease_request`/`lease_release` around it; add CLI/doc generation entries if docs derive from `OPS`.
6. Add `tests/leases.test.mjs` to the test run; run `node --disable-warning=ExperimentalWarning --test tests/leases.test.mjs`.

## Observation layer (enforcement gate)
Policy: enforcement may only be activated after observation-mode evidence passes. `ENFORCEMENT` stays `false`; nothing here flips it.
- `MIGRATION_SQL_V3` creates `observations(t, kind 'request'|'admit', project, priority, heavy, decision, would_block, blocking_lease, reason, measured_mem_free, measured_cpu_idle)`. Unknown measurements are NULL.
- `admit()` and `request()` record one row per decision **only if the table exists** (feature-detected per call); recording is best-effort, never throws and never alters a decision. `admit(db, {project, priority, heavy, now?, sample?})` — `now`/`sample` are for recording only (the handler passes them; without a sample the row has NULL telemetry).
- `would_block`: admit → not ok; request → any decision other than `granted`.
- `observeReport(db, {since=0, minObservations=200, minSpanS=86400, maxWouldBlockRate=0.25, fpWindowS=60})` → `{total, span_s, would_block, would_block_rate, would_block_by_priority:{'P4<-P0':n}, false_positive_candidates:[{...released_after_s}], unknown_telemetry:{decisions, grants}, enforcement_ready, reasons[]}`.
  `enforcement_ready` is true only with ≥N observations spanning ≥24 h, **zero grants on unknown telemetry** (mem free unmeasured, or heavy with cpu idle unmeasured), and would-block rate below the threshold. Reasons: `insufficient_observations`, `insufficient_span`, `grants_on_unknown_telemetry`, `would_block_rate_too_high`. Table absent → `{available:false, enforcement_ready:false, reasons:['observations_table_missing']}`. The 0.25 rate threshold is a placeholder: set the real policy value.
- False-positive candidate: a would-block whose `blocking_lease` ended within `fpWindowS` after the decision (request rows carry no blocking lease, so only admit rows can qualify).

## Security / retention
- `owned()` returns `E_NOT_FOUND` ("lease not found") for both missing and other-project leases (no id-enumeration oracle).
- `prune(db, {now, keep_s = 7*86400})` → `{leases, observations}` deletes released/expired/reclaimed/cancelled leases with `ended < now-keep_s` and observations with `t < now-keep_s`; live/queued leases are never deleted. Call from the maintenance timer.

### Observation wiring (coordinator)
1. Append `MIGRATION_SQL_V3` to `MIGRATIONS` in `lib/store.mjs` after the leases migration; bump `SCHEMA_VERSION`.
2. Daemon maintenance timer: also call `prune(db, {now})`.
3. Expose `observeReport` read-only (e.g. an owner-auth op or CLI); review it before any enforcement change.


## Browser-test scheduling (P0 Windows lockout incident)
Chromium automation on Windows caused account lockouts, so browser tests are coordinated centrally and **held by default**. Advisory like the rest of this module: nothing launches or kills a browser.
- Lease field `class`: `'general'` (default) | `'browser'`. Browser leases must declare `browser_reuse` (boolean) and `max_browsers` (1..4); non-browser leases may not carry them (`E_INVALID`).
- **Global hold.** `browserHold(db)` → `{on, reason, by, t, source:'table'|'default'}`; `setBrowserHold(db, {on, reason, by, now})` (owner op). Stored in `browser_hold` (`MIGRATION_SQL_V4`, seeded ON). If the table/row is missing or unreadable the hold is **ON** (`BROWSER_HOLD_DEFAULT = true`). V4 applied without the hold table's lease columns → `browser_schema_missing`.
- **Hold ON:** every `class:'browser'` `request` is denied (`reasons:['browser_hold']`, nothing inserted) and `admit({class:'browser'})` returns `{ok:false, reason:'browser_hold'}`, at every priority including P0. A release gate that needs a browser is blocked, never waived; record it as blocked. Turning the hold on does not revoke live leases: `setBrowserHold` returns `live_browser_leases`, and queued browser leases stay queued (not promoted) until the hold is off.
- **Hold OFF** (checked in this order): undeclared/out-of-range fields → `E_INVALID`; `browser_reuse:false` or `max_browsers>1` → denied `fresh_profile_per_test_disallowed` unless `policy.allow_fresh_profiles` is true (default false); more than `policy.max_browser_leases` (default 1) live browser leases machine-wide → queued with reason `browser_concurrency`, promoted by priority then FIFO on release/expiry. A queued browser lease never blocks general work, and no yield is requested for a browser-slot wait.
- Observations record `class` (`observations.class`, V4) for requests and admits.
- Ops: `lease_request` / `lease_admit` gain `class`; `lease_request` also `browser_reuse`, `max_browsers`. New `browser_hold` (auth any, read-only) and `browser_hold_set` (auth owner, mutation; input `{on, reason}`).
- Policy: `createHandlers({db, now, hw, policy:{max_browser_leases, allow_fresh_profiles}})`.
- **Per-project exemptions** (`MIGRATION_SQL_V5`, schema 13). `browser_hold_exempt_set {project, on, reason, ttl_s?}` (owner only) exempts one project from the global hold until it expires (default 24 h, at most 7 d), or removes the exemption. `browserHeldFor(db, project, now)` is what `request`, `admit` and `promote` check: hold off means not held; hold on means held unless that project has an unexpired exemption. Every other rule still applies to an exempt project (one browser machine-wide, no fresh profiles). Switching or re-asserting the hold on (`browser_hold_set {on:true}`, an authentication-breaker trip, or a breaker restored open at startup) deletes every exemption and reports them as `revoked_exemptions`. A new exemption is refused (`E_CONFLICT`) while the breaker is not closed; removing one is always allowed. A missing table or any read error means no exemption. `browser_hold` and `status` list the unexpired exemptions, and `browser_hold` adds `held_for_caller` for a project caller. Grants and removals are audited.

### Browser wiring (coordinator)
1. Append `MIGRATION_SQL_V4` to `MIGRATIONS` in `lib/store.mjs` after V3 (it ALTERs `leases` and `observations`); bump `SCHEMA_VERSION`. Until then the hold is ON by default.
2. Merge `OPS_FRAGMENT` (now incl. `browser_hold`, `browser_hold_set`) into the ops table and `createHandlers(...)` into the dispatcher (`browser_hold_set` handler uses `ctx.project || 'owner'` as `by`).
3. Browser launchers must call `lease_request {class:'browser', browser_reuse:true, max_browsers:1}` (or `lease_admit {class:'browser'}`) and not start a browser unless granted/ok; release the lease when done.
4. Lifting the hold (`browser_hold_set {on:false}`) is an owner decision after remediation is verified in a disposable environment.
## One-line wrapper: `mr lease-run`

```
mr lease-run [--session ID] [--priority 3] [--purpose TEXT] [--mem-mib N] [--cpu-pct N] [--disk-mib N] [--io low|med|high] [--ttl 120] [--wait 60] [--json] -- <program> [args...]
```

It beats the session (a lease needs a live non-keeper AI session), requests the lease, and runs the program only when it is granted. A queued lease is renewed and polled for up to `--wait` seconds, then cancelled. A denied lease (including unknown telemetry, insufficient memory or the browser hold) is refused with exit 3 and the program does not run; the daemon's RAM and resource rules are not bypassed. While the program runs the lease and the session are renewed every ttl/3 s; the lease is always released afterwards. The exit code is the program's own; a one-line result (or `--json`) reports lease id, wall time, exit status, renewals and whether the release succeeded. A yield request from a higher-priority lease is logged and stays advisory. Name `npm.cmd`, not `npm` on Windows (same rules as `mr local-run`). This wrapper writes to the DB lease table only; file-based request/response leases are not mirrored.
