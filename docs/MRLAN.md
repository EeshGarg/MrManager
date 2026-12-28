# MrLAN compute-fleet adapter (optional)

`lib/mrlan.mjs` lets Mr. Manager *account for* a LAN compute fleet driven by the standalone MrLAN dispatcher (`fleet.mjs`). It is **disabled by default** and is policy and bookkeeping only: it never dispatches a job, opens SSH, runs a command, changes an ACL or deletes a remote file. The repository is public; host names, addresses, accounts, drive letters and sizes live in runtime config only.

## Purpose

- A separate **compute pool** (`pool: "compute"`). It is never mixed with the `claude`/`codex` token pools, their council points, votes or transfers. Token accounting and compute accounting are measured separately and are only coordinated by the caller.
- Worker inventory and health, capacity, job leases, heartbeats, storage volumes, snapshot records and compute usage.
- Automatic local fallback whenever remote capacity is unknown, refused or lost.

## Configuration

```json
{"mrlan": {
  "enabled": false,
  "fleet": "<path to fleet.mjs>",
  "dispatch": "disabled",
  "verified": false,
  "job_kinds": ["build", "test"],
  "workers": {"<name>": {"allowed_classification": "L1", "cpu_logical": 96, "max_sustained_cpus": 24, "max_jobs": 1,
    "volumes": [{"id": "<id>", "root": "<dir>", "media": "nvme|hdd", "min_free_gib": 25, "max_parallel_io": 1, "max_classification": "L1", "dirs": ["..."]}]}},
  "projects": {"<project-id>": {"remote": true, "max_classification": "L1", "trusted_job_kinds": ["build"]}},
  "quota": {"project_mb": 4096, "global_mb": 16384}, "snapshot_ttl_s": 86400, "job_retention_s": 86400, "stage_dir": "<local staging dir>"}}
```

- `dispatch`: `disabled` (default) | `manual` | `auto`. `auto` is **refused** (effective mode `disabled`, `auto_refused: true`) unless `mrlan.verified === true`. **The owner sets `verified` themselves, only after the checklist below.** Nothing in Mr. Manager sets it.
- With `enabled: false` (default) `compute_status` and `compute_storage` return `{enabled: false, ...}` and every mutation throws `E_UNAVAILABLE`. With `dispatch: disabled` leases are refused with `E_UNAVAILABLE`; `manual` allows reservations that the owner executes by hand.
- `allowed_classification` is each worker's ceiling, `L0`-`L4`, default `L1`.
- `job_kinds` is the owner allow-list; it can only contain the fleet's fixed job names (`smoke demo install test build validate check`). A project may use only the intersection with its own `trusted_job_kinds`.
- `projects[id].remote` must be `true`; without it leases are refused and the caller runs locally. `max_classification` defaults to `L1`.

## Safety model

- **No arbitrary shell.** Leases carry an opaque `job_key`, a `job_kind` from the allow-list, resource sizes, a classification and an optional checkpoint label. All schemas are `additionalProperties: false`; `command`/`script` fields are rejected, as are unknown fields passed to the library. The only subprocess the module can start is `node <fleet> status <worker>` (`fleetRunner`), with a fixed argument shape and no shell.
- **Classification.** `L3` and `L4` are never remote. A lease or snapshot above the project ceiling, the worker ceiling or a volume's `max_classification` is refused. Repositories at `L2` or above are never *automatically* dispatched (`dispatchPlan(...).automatic_eligible` is false). Note that `fleet.mjs send` transfers tracked files, secrets included: review before any transfer.
- **Unknown is not available.** Missing, stale (> 120 s), unreachable or null CPU load, CPU, memory or volume telemetry gives `admissible_slots: 0` and 0 admissible space.
- **Memory reserve.** Admissible memory is `mem_available - 2 GiB` (floored at 0), matching the fleet's own admission check (free >= 2 GiB + job budget; 512 MiB for `smoke`/`demo`, 3 GiB otherwise). The reserve can be raised per worker, never lowered. The requested memory is raised to the job budget.
- **Sustained cap.** CPUs are placed against the **visible** count only, capped at `max_sustained_cpus`, default **50% of visible CPUs**, and by idle CPUs (`1 - cpu_load`). Keep the cap low on a worker with a cooling restriction until it is repaired. Active leases are subtracted, so workers are never oversubscribed. `max_jobs` (default 1) mirrors the fleet's one managed job per worker account.
- **Duplicate prevention.** `acquireLease` runs in one `BEGIN IMMEDIATE` transaction (or a `SAVEPOINT` inside an open one) and a partial unique index allows one active lease per `(project, job_key)` (schema 7). The same project asking again gets the existing lease back. Another project using the same `job_key` is unaffected and learns nothing about it (job keys are scoped per project).
- **Deterministic placement.** The worker/volume with the most admissible headroom (CPUs, then memory, then volume space) wins; ties go to the lowest name.

## Processor groups

Windows splits more than 64 logical processors into processor groups, and a process normally sees one group. A worker can therefore report 96 logical CPUs in hardware but only 48 to processes. The adapter records both (`cpu_logical` from config, `cpu_visible` from fleet status) and places work against `cpu_visible` only. The fleet's status uses `[Environment]::ProcessorCount`, i.e. the visible count. To verify on the worker: run `node -e "console.log(require('os').availableParallelism())"` and compare with `Get-CimInstance Win32_ComputerSystem | select NumberOfLogicalProcessors` and `(Get-CimInstance Win32_Processor).NumberOfLogicalProcessors`. Investigation note: this is the expected symptom of a two-group machine, but it is unconfirmed here; whether processes can be made group-aware (for example by launching with a group affinity) is a question for the fleet, not for this module.

## Worker inventory, probing and health

`createProbe({db, cfg, runner, now})` calls the injected runner with `['status', name]` (`node fleet.mjs status <worker>`, read-only). Results are cached 30 s; after a failure the next probe waits 30, 60, 120, ... seconds, capped at 600 s. Probes run only when `refresh()` is called (the coordinator drives it from its tick); there are no retry loops. fleet.mjs prints the status with `console.log(name, object)`; `parseStatus` accepts that output and plain JSON. Each worker is reported as `{name, reachable, cpu_logical, cpu_visible, mem_total, mem_available, disk_free, last_seen, state}` (MiB), plus `cpu_load`, `allowed_classification`, `max_sustained_cpus`, `admissible_slots`, `admissible` and `volumes`. States: `ok`, `unknown_capacity`, `unreachable`, `stale`, `unknown`.

## Storage volumes

Policy only; the fleet and the owner create directories and apply permissions.

Per worker, `volumes` is a list of `{id, root, media, min_free_gib, dirs, max_parallel_io?, max_classification?, local?}`. A typical layout is an NVMe volume for active work (`jobs snapshots builds dependencies cache indexing temporary artifacts`, floor 25 GiB) and an HDD volume for sequential and inactive data (`archives compressed-history completed-jobs historical-indexes`, floor 10 GiB, `max_parallel_io: 1`), each under a dedicated directory. A volume named `C` is ignored: the profile drive is never used for active job storage once volumes are configured.

| workload class | media | directory |
|---|---|---|
| `compile` | NVMe | `builds` |
| `extract` | NVMe | `snapshots` |
| `dependency_install` | NVMe | `dependencies` |
| `temporary` | NVMe | `temporary` |
| `live_index` | NVMe | `indexing` |
| `archive` | HDD | `archives` |
| `compressed_history` | HDD | `compressed-history` |
| `completed_job` | HDD | `completed-jobs` |
| `historical_index` | HDD | `historical-indexes` |

A lease may pass `io_class` and `disk_mb`; the default class comes from the job kind (`install` -> `dependency_install`, `build` -> `compile`, else `temporary`). Each volume is monitored independently. Admissible space is `free - min_free - disk already leased on that volume`; unknown free space is 0 admissible and refuses placement, and so does any placement that would breach a floor (`volume_unknown`, `volume_floor`). HDD volumes allow at most `max_parallel_io` concurrent active leases (`hdd_io_limit`). Other media is used only when no volume of the preferred media is configured, and then the target directory must exist in that volume's `dirs`.

Free space comes from fleet status (`Volumes: [{Id, FreeGiB}]`) or, for `local: true` volumes, from `fs.statfsSync` (`bavail * bsize`). **The fleet status shipped today reports only the profile drive's free space**, so until the fleet reports per-volume free space, volume telemetry stays unknown and storage-routed leases are refused (local fallback). That is the intended safe behavior.

Authoritative repositories and databases stay on the coordinator. Workers hold disposable copies only.

### Snapshots, quotas, retention, cleanup

`compute_snapshot` records a planned transfer `{id, project, classification, bytes, worker, volume, created, expires}`. It is refused above the worker or volume ceiling, for L3/L4, for unauthorized projects, if local staging disk is unknown or short, if the target volume would breach its floor, or past the per-project or global quota. Records expire by age (`snapshot_ttl_s`) or when their lease is released, expired or lost. A snapshot can be bound to one lease at a time.

`compute_cleanup` returns a **plan**: only snapshot and lease records that Mr. Manager itself created, with a recorded volume, past retention, whose target is inside a configured dedicated directory (for example `<root>/snapshots/snap-<id>`, `<root>/builds/lease-<id>`), and never anything with an active lease. Unrecorded or out-of-tree paths cannot appear. Without `ack` it changes nothing; with `ack: true` it marks the records locally so they are not planned again. **The fleet deletes the files, never Mr. Manager.**

### Owner checklist (applied by MrLAN/fleet, not by Mr. Manager)

- [ ] Dedicated directories exist on each volume and nothing else is stored there.
- [ ] The dedicated worker account has Modify only within those dedicated directories and no access to unrelated folders.
- [ ] SCP staging and remote execution use the same configured volume paths (update the fleet staging and job roots together).
- [ ] The fleet reports per-volume free space; `compute_storage` shows known free space for every volume.
- [ ] Floors hold under load (25 GiB NVMe / 10 GiB HDD in the example) and HDD I/O stays serialized.
- [ ] The fleet's cleanup removes only the planned paths.
- [ ] No repository database or authoritative checkout lives on a worker.

## Lease lifecycle

`compute_lease` -> `active` (`ttl` 30-3600 s, default 300) -> `compute_heartbeat` renews and may update the `checkpoint` label -> `compute_release` (idempotent) or expiry. `expireLeases(now)` frees expired leases (`expired`) and marks leases on unreachable, stale or unknown workers `lost`. Releasing, expiring or losing a lease makes its snapshot cleanup-eligible.

## Local fallback

Every refusal (`never_remote`, `remote_not_authorized`, `above_*_ceiling`, `job_kind_not_allowed`, `capacity_unknown`, `insufficient_capacity`, `volume_*`, `hdd_io_limit`, quotas) returns `{granted: false, reason, fallback: {mode: 'local', from_checkpoint}}`. A heartbeat on a `lost` or `expired` lease returns the same hint with the last checkpoint label. The caller then runs the work locally.

## Accounting

`compute_usage` reports per-project and per-worker jobs and cpu-minutes (`cpus * lease duration`), and active CPUs. It contains no token fields.

## Dispatch stays manual

`dispatchPlan(lease, cfg)` returns a description only (`executes: false`) with manual `fleet.mjs send` / `run` steps. Dispatch stays `disabled` or `manual` until verified.

### Verifying before enabling `auto`

1. Probe both workers: `compute_status` shows `state: ok` with known CPU, memory and volume telemetry.
2. Run manual leases end to end; check that a killed worker produces `lost` with a local fallback.
3. Confirm duplicate and oversubscription refusals, floors, HDD serialization, classification refusals and cleanup plans against the real fleet.
4. Confirm the storage checklist above and the sustained-load cap for any worker with a cooling restriction.
5. Only then set `mrlan.verified: true` and `dispatch: "auto"`. Even then, `L2`+ is never dispatched automatically and `L3`/`L4` never run remotely.

## Availability schedule

`mrlan.schedule` maps a worker to `{"always": true}` or `{"windows": [{"start": "08:00", "end": "22:00"}], "tz": "America/Detroit"}` (DST aware; `end <= start` wraps past midnight). Defaults: `bessie` always, `precision` 08:00-22:00 America/Detroit; unlisted workers are always available (the G16 coordinator is local). Invalid entries are ignored and the default applies.

- `availability(worker, now, cfg)` returns `{available, reason: 'always'|'scheduled_window'|'scheduled_downtime', window_end, minutes_left, next_window_start}` (`now`/`window_end` in epoch seconds).
- `acquireLease` and `dispatchPlan(lease, cfg, now, db)` refuse new work on a worker in downtime (`scheduled_downtime`) or when the estimated duration would cross `window_end` minus a 5-minute margin (`window_closing`). The estimate is the median `exec_s` of the last 50 ledger jobs of that kind, default 10 minutes. Other available workers are still considered.
- A worker in scheduled downtime is **not probed** (no SSH, never woken); its state is `offline_expected`, not an error, with no backoff. `workerAlerts()` never reports it.
- `drainPlan(db, cfg, worker, now, {within_min: 30})` is pure planning: per active lease `let_finish`, `checkpoint_and_redistribute` (with an available target) or `checkpoint_and_run_local`, plus held snapshots to `retrieve_artifacts`, and `stop_dispatch_at`.
- Telemetry defect: `DiskFreeGiB` of 0 together with a null `CpuLoadPercent` is parsed as unknown disk (`disk_unknown`), never as free or full; disk-dependent leases are refused with `telemetry_unknown`. The 2 GiB memory reserve stays (stricter than the owner's 1 GB minimum; it can be raised, never lowered).

### Dated one-time exceptions

For a single night (or any short period) the owner can open or close a worker without touching the permanent schedule. An exception is `{worker, start, end, kind: 'available'|'unavailable', reason}`; `start` and `end` are ISO 8601 times with a UTC offset (for example `2026-12-23T01:30:00-05:00`). Rules, all enforced and tested:

- Owner only: op `worker_exception` (`auth: 'owner'`, never on MCP), `action` is `add`, `list` or `remove` (`id`). Example: `mr worker_exception '{"action":"add","worker":"precision","kind":"available","start":"2026-12-23T01:30:00-05:00","end":"2026-12-23T02:00:00-05:00","reason":"owner request"}'`. Every add and remove is audited.
- At most 12 hours long; `end` must be after `start` and in the future when created; `reason` is scrubbed of control characters and sanitizer-flagged text and cut to 80 characters; at most 50 active exceptions.
- Stored in table `worker_exceptions` (schema 7, `MIGRATION_SQL_EXCEPTIONS`; additive, `CREATE TABLE IF NOT EXISTS`). Expired exceptions are ignored immediately and deleted on `add`, `list`, `remove` and each probe refresh.
- `availabilityC` reads `c.exceptions` (`withExceptions(c, loadExceptions(db, now))`; `availability(worker, now, cfg, exceptions)` takes them as an argument). `'available'` adds the interval `[start, end)` to the permanent windows (reason `exception_available`; an adjacent permanent window extends it). `'unavailable'` closes the worker (reason `exception_unavailable`), wins over any open window or available exception, and caps `window_end` of an earlier window at its start. Outside the exception, results are identical to the permanent schedule. The 5-minute stop margin and the job-length estimate apply before an exception's `end` exactly as for a scheduled window.
- `createProbe`, `workerView` (so `acquireLease`, `listWorkers`, `workerAlerts`), `drainPlan` and `dispatchPlan` honor exceptions. A worker the exceptions leave closed is still never probed or woken.
- `mr fleet-monitor` uses the same availability function (its former duplicate schedule table is gone) and reads active exceptions with `worker_exception list`; if that read fails it falls back to the permanent schedule, so it never wakes a worker on a guess.
- Advisory: exceptions change when Mr. Manager will admit or probe work; they do not start, stop or power anything.

### Evidence ledger (`MIGRATION_SQL_V5`)

Table `compute_jobs` (worker, job kind, snapshot id prefix of at most 12 chars, opaque repo label, queued/started/finished, transfer_s, exec_s, exit status, tests pass/fail, peak memory, optional local baseline). `recordJob(db, rec)` and `jobStats(db, {since, worker, job_kind})` (count, failures, failure_rate, median_exec_s, tests, time_saved_s against recorded local baselines) return `{ok: false, reason: 'ledger_unavailable'}` until V5 is applied. Wiring: apply `MIGRATION_SQL_V5` in the store after `MIGRATION_SQL`.
## Running a job: `mr fleet-run`

Owner-side CLI only (not an MCP tool, not an agent surface): `mr fleet-run --worker <name> --root <repo> --job <smoke|demo|install|test|build|validate|check>`. It wraps the external `fleet.mjs` (`status`, `send`, `run`) after these gates; any failure refuses with a closed reason code and nothing is sent or run:

1. Config and registration: `mrlan.enabled`, `dispatch` not `disabled` (`auto` still needs `verified`), the repository is an APPROVED project, the worker is configured.
2. Classification (same rules as `compute_lease`): the project has `remote: true`, its `max_classification` is below L3 and not above the worker's `allowed_classification`, and the job is in both `job_kinds` and the project's `trusted_job_kinds`.
3. Schedule: `scheduleGate` (outside the window, or inside the 5 minute stop margin). A worker in downtime is never contacted.
4. Capacity: one `status` probe. Available memory must be at least the 2 GiB reserve plus the job budget; unknown memory or a failed probe refuses (unknown is not capacity).

Then `send` (fleet refuses tracked changes), `run`, and one ledger row through the owner op `compute_job_record` (daemon database; worker, job kind, snapshot prefix, project id as opaque label, transfer and exec seconds, exit status, test counts). A failed `send` is recorded with its status. Test counts come from `ℹ tests/pass/fail N` (or TAP `# ...`) lines in the output and are omitted, never zero, when absent. The schedule gate uses the default 10 minute estimate (the CLI has no ledger read). Output is JSON with a redacted tail; IPs, host names, user names, tokens and paths are masked. Exit codes: 0 success, 1 dispatched but failed, 3 refused.

## CLI, API and MCP (once wired)

Operations (`OPS_FRAGMENT`) merge into the registry, so CLI, HTTP and MCP derive from them: `compute_status` and `compute_storage` (auth any, read-only), and `compute_lease`, `compute_release`, `compute_heartbeat`, `compute_snapshot`, `compute_cleanup` (project, mutations), `compute_usage` and `fleet_plan` (project, read-only). None accepts a command; MCP exposes only these, never SSH or a shell.

## Fleet plan (advisory, per daemon tick)

Each daemon tick (MrLAN enabled) runs `fleetPlan` over the stored worker telemetry: no probe, no network, no model call. Phases per worker:

- `available`: in its window (or always-on) with known CPU, memory and disk telemetry.
- `draining`: the window closes within 30 minutes (STOP_MARGIN_S applies to new dispatch) or the worker is in downtime but still holds active leases. The drain plan lists each lease as `let_finish`, `checkpoint_and_redistribute` (with an admissible target) or `checkpoint_and_run_local`, plus held snapshots to retrieve.
- `offline_expected`: scheduled downtime. Never an alert.
- `unknown`: scheduled available but unreachable, stale or missing CPU, memory or disk telemetry. Unknown is never reported as available.

The plan is persisted in the daemon state file and read through `fleet_plan` (project auth; other projects' leases appear only as a count). It records advice only and never stops, kills or moves a job. A sanitized notice is published to the channel only when a worker's phase changes; it carries no worker names, hosts, paths or project names. Tests: `tests/fleetplan.test.mjs`.

## Automatic dispatch

A deterministic scheduler (`lib/computesched.mjs`, run on the daemon tick, no model calls) can send queued jobs through the same path as `mr fleet-run` (gates, send, run, ledger row). It is advisory-free policy code but **off by default** and needs three opt-ins: the owner switch, MrLAN enabled with `dispatch` `manual` or `auto`, and per project `remote: true` plus `auto_dispatch: true` in `mrlan.projects.<id>`. `mrlan.autodispatch_max` (default 2, at most 8) caps jobs in flight overall.

Optional network gate (off by default): with `mrlan.network_gate: true` the scheduler dispatches only while Rapid Auto VPN reports the network ready (`python -m ravpn ready` exits 0; set `mrlan.network_gate_python` to use a specific interpreter). Anything else, including a timeout, an error or no result yet, holds dispatch with `skipped: 'network_not_ready'`. The check runs only when the gate is on and a job is due, one at a time, and its result is reused for 60 s and never trusted after 180 s. It only looks and never connects a VPN. Trust the home network in Rapid Auto VPN before turning this on, or every job at home will wait.

- Queue (`compute_queue`, schema 10): projects call `compute_enqueue {repo_ref, job_kind, priority 0-5, max_attempts}` (0 is highest; FIFO within a priority). `repo_ref` is an opaque label; the repository root is read daemon-side from the registered project. `job_kind` must be in the project's `trusted_job_kinds`. An identical active item is returned instead of duplicated. `compute_queue_list` shows a project only its own items (the owner sees all); `compute_cancel` works on own items, and a foreign id answers `E_NOT_FOUND`. An in-flight remote run is not killed by a cancel.
- Owner op `compute_autodispatch {enabled}` (never on MCP; omit `enabled` to read) persists the switch.
- Each pass, per worker, nothing is dispatched unless: the worker is available now (schedule plus dated exceptions) and the job fits before the stop margin using the ledger median duration; stored telemetry is fresh and memory and total RAM are known and the free memory is at least max(2 GiB, 10% of its RAM) plus the job budget (owner rule: at most 90% in use); the worker has no job from the scheduler in flight; the project's classification is at most L2, within the worker's ceiling; and, for workers on a time-window schedule (precision), the job kind is bounded (`smoke`, `demo`, `check`, `validate`, `test`). The machine running the daemon must itself have max(2 GiB, 10% of its RAM) free (`os.freemem`, `reserveFor`) or nothing is sent. The project classification tier applies: `strict` is never dispatched, `elevated` only with `elevated_auto` and only to `trusted_ip` workers. Unknown telemetry is never capacity, and a worker outside its window is never contacted.
- Dispatch is asynchronous (fleetrun's child processes); the tick never waits. States: `queued`, `dispatching` (send), `running` (remote run started), `done`, `failed`, `cancelled`.
- Failures: a transient cause (send failure, ssh exit 255, timeout) re-queues with backoff 60 s x 2^(attempts-1) up to 1 h until `max_attempts`, then fails (`transient_exhausted`). A gate refusal that may pass later (memory, window, probe) re-queues after 2 minutes without using an attempt; a permanent refusal fails with its closed code. A genuine test failure (failing count or failing test names in the output) marks the item `failed` and enqueues exactly one workqueue item for the owning project: objective `Diagnose failing <job_kind> on <snapshot>`, evidence of sanitized failing test names, capability `model:strong`; the same snapshot never creates a second one. Only the last 15 redacted output lines are available, so a long failure list may be truncated.
- Drain: nothing new starts inside a closing window. A running job whose worker is within the stop margin of closing is marked `drain` (an advisory checkpoint request). Once the window has closed the run is considered lost and the item is re-queued, avoiding that worker, so an always-on worker takes it. The remote run is not killed by the scheduler, so a re-run may overlap; jobs are snapshot-based and idempotent. After a daemon restart, items left `dispatching` or `running` return to the queue after 30 s.
- Not implemented: automatic reservation of leases for these jobs, a CLI wrapper for the queue ops, and utilization metrics beyond the ledger.

## Execution telemetry

Owner op `exec_telemetry {window_s?}` (60 s to 30 d, default 24 h; read-only, never on MCP; `lib/exectelemetry.mjs`). Sources: the `compute_jobs` ledger (worker alias, job kind, snapshot prefix, exit status) and the worker result files `results/<snapshot>/run-<job>.json` collected under the local MrLAN data directory (the `.log` files are never read). The two are joined on snapshot prefix and job kind.

- Result schema (all new fields optional): `peak_mem_mib`, `peak_cpu_pct`, `wall_s`, `dispatch_latency_s`, each `{value, measured: true|false}` (a bare number with a sibling `<field>_measured` is also accepted). Absent means unknown (`null`), never 0. A value without `measured: true` is treated as not measured. `wall_s` falls back to `finished - started` and is then labelled `measured: false`.
- Completed means execution evidence: an exit code and a result file in state `done` (and an equal ledger exit status when the ledger has one). Anything else is `unverified` with a reason (`no_result_file`, `no_exit_code`, `not_final`, `exit_mismatch`) and contributes nothing to pass/fail or to memory avoided.
- `coordinator_memory_avoided.measured_mib` counts only completed jobs with a measured `peak_mem_mib`; `estimated_mib` counts the other completed jobs at the per-kind job budget (`JOB_BUDGET_MB`). Each job is in exactly one bucket and there is no combined total. Each bucket reports `jobs`, `sum_mib` (not a concurrent peak) and `max_mib`.
- Latency, wall time and CPU percentiles (nearest rank) use measured values only and report `unmeasured_jobs`.
- Local jobs are the rows written by `mr local-run` (worker alias `local`, see below); they feed `local` as `{jobs, pass, fail}` over the window and are excluded from every remote count, estimate, `jobStats` and compute utilization. `local.jobs` is `null` (unknown) only when the ledger is unreadable; before any run it is 0 because the ledger exists and holds no local rows. Workers appear by configured alias, or `unknown` when a result file has no ledger row.
- Not implemented: the worker wrapper that would write measured peak memory/CPU and queued-to-started latency lives in the installed `fleet.mjs`, outside this repository. Until it writes those fields, the measured buckets stay empty and memory avoided is reported only as an estimate.

## Local runs: `mr local-run`

`mr local-run [--kind test|build|check|validate|smoke|demo|install] [--root DIR] [--label LABEL] [--json] -- <program> [args...]` runs one program on this machine and records the outcome (`lib/localrun.mjs`). Owner only and CLI only: it is not an MCP tool and no HTTP op runs anything. The CLI process starts the child; the daemon only answers the read-only owner op `local_run_gate` and stores the owner op `local_job_record` (neither is on MCP; project tokens are refused). From PowerShell, which drops a bare `--`, write `'--'` or leave it out: the program starts at the first token that is not one of local-run's own flags.

- No shell. The program is started with an argument array and `shell: false`, so `&`, `|`, `>` and similar reach the child literally. Everything after the first `--` belongs to the child, never to `mr`. The child inherits stdin/stdout/stderr and `mr local-run` exits with the child's exit code (an exit ended by a signal is recorded as -1 and exits 1).
- Windows `.cmd`/`.bat`: Node refuses to spawn them directly, so name the file explicitly (`npm.cmd`, not `npm`). Only then is it run as `cmd.exe /d /s /c "<program> <args>"`, and only if no token contains `& | < > ^ % ! " ' `` ` `` ; ( )` or a line break; otherwise the run is refused (`unsafe_cmd_argument`). Run the underlying program directly (for example `node`) when an argument needs those characters.
- Memory gate: before starting, the coordinator reserve is read from the daemon (`max_used_pct`: 70 normally, 90 only when every worker is verified full, leases use a fixed free-memory floor instead, see docs/LEASES.md). The run is refused (`coordinator_memory_limit`, exit 3) when current memory use plus the job kind's budget (`JOB_BUDGET_MB`, a budget not a measurement; default kind `check`) would exceed it. Unknown memory is refused (`memory_unknown`). If the daemon is unreachable the strict 70% limit applies. There is no override flag.
- Record: one `compute_jobs` row with worker `local`, the job kind, an opaque `repo_label` (default: first 12 hex of the SHA-256 of the resolved root; `--label` must match `[a-zA-Z0-9_-]{1,64}`), start and finish epoch seconds, wall seconds (monotonic clock) and the exit status. `peak_mem_mib` is reported `{value: null, measured: false}`: child peak memory is not measured. A program that fails to start is not a job: nothing is recorded (exit 127). If the daemon is unreachable after the run, a warning is printed, nothing is retried or queued, and the exit code is still the child's.
- `local` is a reserved alias: it is ignored as a configured worker and rejected by `compute_job_record`.

## Worker protocol v1 building blocks (`lib/workerproto.mjs`, not wired)
These are pure helpers for the next stage of the fleet. Nothing dispatches through them yet, automatic dispatch stays off, and no worker is marked usable because of them.
- **Capabilities.** `normalizeCaps(raw)` turns an agent's `capabilities.json` into claims: invalid values become `null` and unknown fields are dropped. `matchRequires(caps, requires)` returns `{eligible, unmet}`. An unknown capability counts as unmet, an elevated agent or a failed app-control self-test is never eligible, and toolchain versions are compared numerically. Admin status fails closed: the agent must report `admin: false` with no `admin_paths` (`euid0`, `sudo_nopasswd`, `group_wheel`, `group_docker`, `group_libvirt`, `windows_elevated`, `windows_admin_group`). A failed self-test may carry a reason (`noexec`, `selinux`, `applocker`, `wdac`, `other`). `cpu.model_class` is one of `x86-64-v1` to `x86-64-v4` or `armv8`, and classes compare only within a family. GPU `vram_mb` may be null when it can't be known. A job with `privileged_in_sandbox: true` (for example an image build that needs root) is eligible only on a worker that reports `sandbox: {kind: 'vm', per_job: true, root_inside: true}`; host admin still bars the worker.
- **Adapters.** Every provider implements `reach`, `exec` (argv only, never a shell string), `put`, `get`, `caps` and `lifecycle`, and `checkAdapter()` lists what is missing. `createMockAdapter(script)` is the deterministic adapter used in tests: it supports scripted exits and throws, unreachable workers, transfer failures and hash mismatches.
- **Archives.** `checkArchiveEntries(entries, {maxFiles, maxBytes})` runs before a worker unpacks a snapshot and before the coordinator accepts results. It rejects traversal, absolute and drive paths, `:` (NTFS streams), case-folded duplicates, symlinks that escape the root, any entry written through a symlink in the same archive (a chain of individually harmless links can escape), hardlinks that do not name a regular file in the archive, special files, unknown file sizes, and anything over the caps. Entries with setuid/setgid bits come back in `strip_mode`: extractors always clear those bits and never restore ownership. On Linux, extract with Python's `tarfile` `filter='data'` (3.12+), or pre-scan with `tar -tvf` and refuse every link and special entry.
- **Failures.** `classifyFailure` separates infrastructure failures (retry elsewhere) from job failures (project policy). An unrecognized agent error counts as infrastructure. `nextHealth` quarantines a worker after 3 consecutive infrastructure failures, or immediately when its pinned host key changes. Only the owner clears a quarantine.
- **Clock skew.** `skewAction(ms)` returns `ok` up to 2 min, `warn` up to 5 min, and `drain` beyond that. Unknown skew drains, because leases depend on time.
