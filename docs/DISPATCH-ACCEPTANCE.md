# Automatic remote dispatch: acceptance gates

Status of this document: **proposal**. It lists the gates that must ALL pass, each with recorded evidence, before MrLAN automatic remote dispatch is activated.
**Activation is the owner's decision.** Owner rule: *do not activate automatic remote dispatch until authorized acceptance gates are satisfied.*
Nothing here sets `mrlan.verified`, switches `dispatch` to `auto` or enables `compute_autodispatch`; the owner does that, after reviewing the evidence.

Assessed at 0.16.8 from code, tests and docs only ([MRLAN.md](MRLAN.md), [TESTDEPS.md](TESTDEPS.md), [PROVISION.md](PROVISION.md), [CONSTITUTION.md](CONSTITUTION.md), [KNOWN-ISSUES.md](KNOWN-ISSUES.md), `lib/computesched.mjs`, `lib/fleetrun.mjs`, `lib/mrlan.mjs`, `lib/exectelemetry.mjs`).
Labels are generic: *coordinator* (the machine running the daemon), *worker A* (always on), *worker B* (time-window schedule).

Legend: **met** = enforced in code and covered by a test; **not met** = the gap is visible in code or docs; **unknown** = depends on a run, a machine or an external tool outside this repository that has no recorded evidence.
"Met" shows the control exists. It is not a live-fleet result; live evidence is gate G17.

## Gates

| # | Gate | Status | Evidence / gap |
|---|---|---|---|
| G1 | Verified capability check per worker before dispatch | **not met** | `lib/testdeps.mjs` has `parseCapabilities` and `eligibility` (unverified or stale inventory = every tool absent), exposed only through the owner op `worker_eligibility`. The scheduler (`computesched.step`) and `fleetRun` never call it; they check only memory telemetry. Needs: scheduler requires a fresh verified inventory and an `eligible: true` result for the job's workload. |
| G2 | OS and hardware compatibility; a remote pass is no evidence for another OS or hardware | **not met** | `eligibility` implements `os_specific`, `arch_specific`, `gpu`, `hardware` and `evidence_scope` (`applies_to_other_platforms: false`), but it is not wired into dispatch (see G1). The ledger row (`compute_jobs`) records no OS, arch or hardware scope, so a remote pass cannot yet be tied to the platform it ran on. |
| G3 | Memory reserve max(2 GiB, 10% of RAM), on worker and coordinator | **met** | Worker: `checkMemory` (fleetrun) and the scheduler pick require `mem_available >= max(2 GiB, per-worker reserve, 10% of mem_total) + job budget`; unknown total is a refusal. Coordinator: `reserveFor(total)` vs `freemem()` before any send. Tests: `compute-scheduler.test.mjs` "G16 low free memory...", "owner 90% rule...", "unknown, stale or insufficient worker memory is not capacity". |
| G4 | Worker B curfew 08:00-22:00 America/Detroit | **met** | `availability` (DST-aware windows), `scheduleGate` with 5 min stop margin and ledger-median duration, drain and re-queue on window close, no probe or contact in downtime. Tests: "precision is not used at 03:00 or inside the stop margin...", "the stop margin uses the ledger median duration", "drain: ...", dated exceptions test. Bounded job kinds only on window-scheduled workers. |
| G5 | Disk floors: D: 25 GiB, E: 10 GiB (worker B), HDD I/O serialized | **not met** | Floors are enforced on the manual `compute_lease`/`compute_snapshot` path (`volume_floor`, `volume_unknown`, `hdd_io_limit`). The auto path (`computesched.step` + `fleetRun`) checks memory only, never volumes. [MRLAN.md](MRLAN.md) states the fleet status shipped today reports only the profile drive's free space, so per-volume telemetry is unknown and storage-routed leases are refused. Needs: per-volume free space from the fleet AND the auto path applying the floors. |
| G6 | No secrets or classified repositories dispatched | **not met** | `L3`/`L4` and `strict`-tier projects are never dispatched (`cn(max_classification) >= 3`, `tier === 'strict'`; tests "classification gate", "classification tiers"). Gaps: [MRLAN.md](MRLAN.md) says `L2`+ is never *automatically* dispatched, but the scheduler allows `L2` (up to the worker ceiling) and a test asserts it. Also `fleet.mjs send` transfers tracked files "secrets included" and nothing scans them. Needs: owner decision on `L2` (fix code or doc) and a pre-send secret check. |
| G7 | No snapshot of a strict-tier project without explicit owner approval | **met** (by refusal) | A strict-tier project is refused at enqueue (`tier_strict`) and at pick; there is no approval path, so no such snapshot is created automatically. Test: "compute_enqueue refuses projects the scheduler can never dispatch". Any future approval flow would be a new gate. |
| G8 | No arbitrary shell | **met** | Queue items carry `repo_ref`, `job_kind`, `priority`; schemas reject unknown fields and `command`/`script`. The only executables are `node <fleet> status\|send\|run` through `execFile` with fixed argument shapes; `job_kind` must be in both `job_kinds` and the project's `trusted_job_kinds`. Test: "opt-out project and untrusted job kinds are never dispatched; callers cannot name a path or an untrusted kind". |
| G9 | No unrestricted SSH | **unknown** | This repository never opens SSH itself (the adapter only calls the external `fleet.mjs`). Whether the worker account is confined to its dedicated directories, and whether the fleet tool exposes no free-form command, is in the owner checklist ([MRLAN.md](MRLAN.md) "Owner checklist") and has no recorded verification. |
| G10 | Execution evidence required before a job is marked complete | **not met** | `exectelemetry` classifies a job as completed only with an exit code plus a result file in state `done` (else `unverified`). The queue does not use that rule: `settle` marks an item `done` on `res.ok` (exit status 0) alone. The worker-side wrapper that writes result files and measured fields lives in the external `fleet.mjs` and is not implemented here ([MRLAN.md](MRLAN.md) "Execution telemetry"). Needs: `done` only when the result-file evidence exists. |
| G11 | Missing telemetry never counts as capacity | **met** | Missing, stale (> 120 s), unreachable or null CPU/memory/volume telemetry gives 0 admissible slots; `DiskFreeGiB` 0 with null CPU is parsed as unknown disk; unknown worker memory or total is a refusal; unknown coordinator memory is refused. Tests: "unknown, stale or insufficient worker memory is not capacity", `mrlan.test.mjs`, `exectelemetry.test.mjs`. |
| G12 | Audit trail | **not met** | Present: the append-only daemon audit table records `compute_autodispatch` toggles, `compute.dispatch.done`, worker exceptions and provisioning steps; the `compute_jobs` ledger records each run. Missing: no audit entry when a dispatch is *started* or *refused*, so a refusal or a crash before `settle` leaves no audit record. Needs: audit on dispatch start, refusal reason and failure. |
| G13 | Kill switch | **met** (new dispatch only) | Three independent stops: `mrlan.enabled`, `dispatch: disabled`, owner op `compute_autodispatch {enabled:false}` (default off, persisted, owner only, not on MCP; test "owner-only op is never on MCP..."). Each makes `step()` return without sending. Limit: it does not stop a run already in flight (see G14). |
| G14 | Rollback and in-flight stop | **not met** | `compute_cancel` and the switch do not kill a remote run; drain only marks `drain` and a re-queued job may overlap its earlier run. Cleanup is a plan; the fleet deletes files. Local fallback exists for refusals and lost leases. No documented procedure restores the pre-activation state or stops a running remote job. Needs: written rollback runbook plus a tested stop path (owner or fleet side). |
| G15 | Authoritative repositories and DBs stay on the coordinator | **met** (design) / **unknown** (worker side) | Dispatch sends a committed HEAD snapshot (`send` refuses tracked changes); nothing is pulled back into the repository; `repo_ref` is opaque and the root is read daemon-side. [MRLAN.md](MRLAN.md): "Authoritative repositories and databases stay on the coordinator." Whether a worker ever holds an authoritative checkout is an owner-checklist item with no recorded check. |
| G16 | Default-off and the `verified` flag are owner-only | **met** | `auto` is refused unless `mrlan.verified === true` (`auto_refused`); nothing in the code sets it; the scheduler is off by default and needs `remote: true` plus `auto_dispatch: true` per project; `autodispatch_max` caps in-flight jobs (default 2, max 8). |
| G17 | Live-fleet verification recorded | **unknown** | [MRLAN.md](MRLAN.md) "Verifying before enabling `auto`" steps 1-5 (probe both workers; manual leases end to end; a killed worker yields `lost` plus local fallback; floors, HDD serialization and classification refusals against the real fleet; storage checklist and sustained-load cap) have no recorded results in the repository. Unit tests use injected fakes. |

## Summary

| Status | Count | Gates |
|---|---|---|
| met | 7 | G3, G4, G7, G8, G11, G13, G16 |
| met (design) with unknown worker side | 1 | G15 |
| not met | 7 | G1, G2, G5, G6, G10, G12, G14 |
| unknown | 2 | G9, G17 |

Activation requires every gate met, so today the answer is **do not activate**.

## Blockers (in order)

1. **Capability and platform checks are not in the dispatch path (G1, G2).** The matcher exists but is unused by the scheduler, and the ledger cannot scope a pass to an OS or hardware.
2. **No execution evidence before `done` (G10), and no live-fleet evidence (G17).** A queue item completes on exit status alone; the worker wrapper that would write result files is outside this repository; the verification run has no record.
3. **Disk floors (G5) and secret/classification handling (G6).** The auto path ignores volume floors and per-volume telemetry is unavailable; `L2` handling contradicts the docs; tracked files, secrets included, are sent unscanned.

Also open: audit coverage (G12) and rollback/in-flight stop (G14).

## Evidence record

For each gate, before the owner activates, record: date, who ran it, the command or test, the result, and the commit it ran against. Evidence from a worker applies only to that worker's OS, architecture and hardware. Re-run after any change to the gate's code. A passing rerun is not a fix for an intermittent failure ([KNOWN-ISSUES.md](KNOWN-ISSUES.md)).

| Gate | Date | Run by | Command / test | Result | Commit |
|---|---|---|---|---|---|
| | | | | | |
