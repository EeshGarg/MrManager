# Reporting productivity to MrManager

A copy-paste guide for any repository's agents (Claude Code, Codex, or any other agent working in a registered repository). It covers when to report, the exact CLI and MCP calls, event id conventions, idempotency, and what must stay out of reports.

Prerequisite: the repository is registered (see `docs/ONBOARDING.md`). Check with `mr health`. Register from the repository root with `mr register --root . --provider claude` (or `--provider codex`).

## 1. The rule

Reports must be truthful. Report only what actually happened, as observed in this repository. Never fabricate, estimate into a result, back-fill events you did not verify, or report work for another project. If you are unsure whether something counts, do not report it.

## 2. What to report

| Kind | Report it when | CLI | Weight in productivity |
|---|---|---|---|
| `verified` | A result is verified: tests passed, or the change was merged | `mr report --event ID --tasks 1 --kind verified` | +1 per task |
| `work` | Substantive progress was made that is not yet verified | `mr report --event ID --tasks 1 --kind work` | +0.5 per task |
| `rework` | You are redoing work that previously failed or was rejected | `mr report --event ID --tasks 1 --kind rework` | -1 per task |
| error | An attempt failed; record a short failure code | `mr error --event ID --code CODE` | not scored (counted as a failure only) |

Notes:
- `--kind` defaults to `work` when omitted, so always pass it explicitly.
- `--tasks` defaults to `0`. A `verified` report without `--tasks 1` contributes nothing to productivity. Pass the number of tasks actually completed.
- Weights are the values in `lib/productivity.mjs` (`verified: 1, work: 0.5, rework: -1`). Tasks are self-reported; usage is provider-measured.
- Errors are recorded as failures and do not enter the productivity score.

## 3. Event ids

Format: `<role>.<model>.<seq>`

- `<role>`: one of `development`, `testing`, `sharpening`, `mrsk_historian`, `git_historian`. Lowercase letters and underscores only.
- `<model>`: letters, digits, `_` or `-` only (no dots). Example: `claude-sonnet-5-5`.
- `<seq>`: your own unique suffix. Letters, digits, `_`, `-` or `.`.
- Whole id: 1 to 64 characters, matching `^[a-zA-Z0-9_.-]{1,64}$`.

If the role is not in the list, or the id does not follow the pattern, the event is attributed to the default role and model. It is still recorded, but it is not attributed correctly.

Examples:

    development.claude-sonnet-5-5.2026-12-22-001
    testing.claude-sonnet-5-5.2026-12-22-002

Rules:
- Each event id must be unique within a repository. Reusing an id is silently ignored (see section 4).
- Reports and errors share the same id namespace. Never use one id for both a report and an error.
- Use a new `<seq>` for every event. A date plus a counter is sufficient.

## 4. Idempotency

- Event ids are unique per repository. Recording the same id a second time returns `recorded: false`. This is not an error; the first record stands.
- The CLI and MCP client send an `Idempotency-Key` automatically on mutations. Retrying the same call inside one invocation is safe. You do not need to supply keys.
- Do not reuse an event id with different values to "correct" it. Choose a new id for a new event.
- Retrying after a timeout is safe as long as the event id is the same: a second attempt is ignored.

## 5. CLI examples

Verified result (tests passed):

    mr report --event development.claude-sonnet-5-5.2026-12-22-001 --tasks 1 --kind verified

Substantive progress, not yet verified:

    mr report --event development.claude-sonnet-5-5.2026-12-22-002 --tasks 1 --kind work

Rework (redoing failed work):

    mr report --event development.claude-sonnet-5-5.2026-12-22-003 --tasks 1 --kind rework

Failure with a short code (the code is a label: letters, digits, `_` or `-`, up to 64 characters; no dots):

    mr error --event testing.claude-sonnet-5-5.2026-12-22-004 --code TESTS_FAILED

Token counts: the CLI accepts `--tokens N` and always sends it, with `0` when omitted. Pass real measured values only. If you do not know the number, do not invent one; a `0` from the CLI means "not reported", not "zero consumed".

Generic form (any operation with JSON arguments):

    mr report '{"event":"development.claude-sonnet-5-5.2026-12-22-005","tasks":1,"kind":"verified"}'

Other useful commands from `mr` help: `mr status`, `mr economics` (your own hourly self-reported totals), `mr heartbeat --session ID`, `mr deregister --session ID`.

## 6. MCP examples

When the repository's MCP server is configured (`claude mcp add mrmanager -- ...`, see `docs/ONBOARDING.md`), the server registers the session and heartbeats automatically. Call the tools by name. The server is named `mrmanager`, so Claude Code exposes these as `mcp__mrmanager__report` and `mcp__mrmanager__error`.

`report` arguments (all optional except `event`):

    {
      "event": "development.claude-sonnet-5-5.2026-12-22-001",
      "tasks": 1,
      "kind": "verified"
    }

`kind` is one of `work`, `rework`, `verified`, `compaction`, `council`, `negotiation`. Only `work`, `rework` and `verified` enter the productivity score. `pool` is optional (`claude` or `codex`); when omitted, the repository's first membership pool is used. Token fields (`tokens`, `input_tokens`, `output_tokens`, `cache_read`, `cache_write`) are optional; omit them if you do not have measured values.

`error` arguments:

    {
      "event": "testing.claude-sonnet-5-5.2026-12-22-004",
      "code": "TESTS_FAILED"
    }

The MCP tools reject unknown fields (`additionalProperties: false`). Use only the fields shown above.

## 7. What NOT to put in reports

Reports are sent to a shared coordinator. Never include:
- Source code, diffs, file contents, or snippets of any kind.
- Credentials, tokens, keys, `.env` values, or anything from `%APPDATA%\MrManager\credentials`. Never read or copy those files.
- Personal data: names, usernames, email addresses, hostnames, or local filesystem paths.
- Sensitive repository identities: private repository names, client names, or unreleased project names. Event ids should use only the role, model and your sequence.
- Free-text explanations. The report and error schemas have no free-text fields; do not try to smuggle notes into ids or codes.

## 7a. Utilization advice and metrics (read-only)

Two read-only ops (any registered caller; advisory, they never start, stop or throttle an agent):

- `concurrency_advice` (`mr` op, optional `pool`): from the utilization controller's target pace, the measured current pace, the forecast projection and the measured points per agent-hour, it returns `direction` (increase, hold, decrease), `recommended_agents` (an integer from 1 to 12 by default; `concurrency.max_agents` and `concurrency.step_max` in the config), `current_agents` (open non-keeper sessions), `reasons` and `limited_by` (ready_work, allowance, deadline or unknown_telemetry). It never plans past the 95% band upper bound, never adds more agents than there are ready work items (a starved queue says `ready_work_low` and recommends a deeper audit, not filler), and holds when any input is unknown. Points per agent-hour is derived from provider-measured usage and measured worker-hours over at least 3 hours; with less, it is unknown and the advice is hold. The promotional deadline is taken from the utilization controller.
- `ops_metrics` (optional `pool`, `window_s`, default 24 h): `agent_idle_s` (gaps over 5 minutes between self-reported events inside open AI sessions), `queue_starvation` (minutes with an open AI session and no queued or claimed work item; reconstructed from item times, so estimated), `compute_utilization` per worker (busy time from the compute job ledger over scheduled availability, so a worker's scheduled downtime is not idle capacity), `tokens` (provider-reported usage and self-reported tokens, kept apart and labeled) and `verified_output` (verified events plus work items completed with evidence; a count of records, not a productivity score).

Every value carries `state`: measured, estimated or unknown. Unknown is `null` and is never shown as 0. Keeper sessions are excluded everywhere. A project caller gets its own row and a count of other projects, never their names. Both appear in a short Utilization section of the daily briefing. Targets (AI allowance 90-95%, eligible compute 80-95%, avoidable idle 0%) are proposed operating targets, not measured utilization.

## 7b. Allowance pacing (read-only)

`pacing` (`mr pacing [--pool claude|codex]`, optional `pool`; any registered caller, advisory, no model calls or network) answers whether the allowance is being consumed at a sustainable rate. Per window it projects consumption at the next reset from rolling velocities (5/15/30/60 minutes for the 5-hour window, 1/6/24 hours for the weekly window; recent samples weigh more) plus the measured agent workload, and reports a low/high band. Every projection is an estimate and says so; it is never presented as a provider-reported number. Because it extrapolates the recent rate rather than the average since the window opened, it differs slightly from a plain used/elapsed figure (56% used at 52% elapsed gives 107.7% by the average; the controller reports about the same when the recent rate is steady, and more or less when the rate has moved).

Classes use the projection leaning halfway toward the high end of the band (conservative for slowing down): below 90% `dragging`, 90-100% `sweet_spot`, 100-110% `pushing`, above 110% `overheating`. The target is 96.5% (configurable `pacing.target`; band 95-98). A class changes only when the value clears the current class's interval by 2 points (`pacing.margin`) and stays there for 3 consecutive daemon ticks (`pacing.hysteresis_n`) or 15 minutes (`pacing.dwell_s`). The state advances once per tick, not per request.

The binding constraint is the hottest of: `five_hour`, `seven_day` (binds even when the 5-hour window is fine), `promo` (weekly projection at a configured promotional deadline), `provider_limit:<window>` (`pacing.provider_limits`) and `reserve` (`pacing.reserve_pts`, default 0). Action: `accelerate` (dragging; held back if the high band exceeds 100% or the weekly window is unverified), `hold`, `decelerate` (pushing or overheating) or `pause_new_work` (overheating with even the low band at or above 110%, or a window at 99% used). `concurrency_delta` reuses `concurrency_advice` (recommended minus current agents, at most `pacing.step_max` up; at least one down when decelerating). Missing or stale telemetry gives state `unknown`, action `hold`, delta 0. A short Pacing line also appears in the daily briefing and in `ops_metrics`.

Weekly policy (owner-configurable, `pacing.seven_day_mode` and `pacing.seven_day_hard_stop`): in `pace` mode (the code default) the weekly projection binds like any other constraint. In `lead` mode the 5-hour window (target 96.5, band 95-98) is the steering constraint; the weekly projection is still computed and listed under `constraints` but never decelerates or pauses on its own (reason `seven_day_lead_mode`; `promo` still binds). In every mode, actual weekly use at or above `seven_day_hard_stop` (default 97) gives `pause_new_work` (reason `seven_day_hard_stop`), from hard_stop minus 5 up to it acceleration is held to `hold`, and unverified weekly telemetry still blocks acceleration. Both values appear in the output `policy` block. The output stays advisory and read-only.
## 8. Checklist for each agent

1. Confirm the repository is registered (`mr health`).
2. When a unit of work completes, decide its kind: verified, work, or rework. If it failed, record an error.
3. Create a new event id: `<role>.<model>.<seq>`, unique in this repository.
4. Send one report or error per event. Pass `--tasks` with the real count.
5. Do not report unverified results as `verified`.
6. Never add source, credentials or personal data.

---

## Rapid Fire announcement (for the coordinator to post)

1. Rapid Fire productivity reporting is now active for registered repositories.
2. Report only what is true. Never fabricate results, votes or numbers.
3. verified: tests passed or merged. Use `mr report --event ID --tasks N --kind verified`.
4. work: substantive progress not yet verified. Use `--kind work`.
5. rework: redoing failed or rejected work. Use `--kind rework`.
6. Failures: `mr error --event ID --code SHORT_CODE`.
7. Event ids: `<role>.<model>.<seq>`, unique per repository, never reused.
8. Pass `--tasks` with the real count. Omitted means 0.
9. Never include source code, credentials, personal data or sensitive repo names.
10. Guide: docs/REPORTING.md. Check registration with `mr health`.

## Burn-rate forecast (`usage` op)

Each pool in `usage` carries `forecast.<window>` for `five_hour` and `seven_day`. It is derived only from the usage samples the daemon already recorded (same reset instance only); there are no model calls and no network. Fields: `estimate: true`, `provider_reported: false`, `unit` (percent points per hour), `basis` (`samples`, `span_s`, `first`, `last`, `age_s`) and `forecast`. When present, `forecast` holds `rate_per_hour` (from the last 60 min when it has at least 2 samples spanning 5 min, otherwise since window start, which assumes zero usage at window start; `rate_basis` says which), both rates under `burn_rate`, `hours_to_reset`, `projected_at_reset` (can exceed 100) and `time_to_limit` (`seconds`, `at`, `before_reset`; `null` with `time_to_limit_reason` when no burn is measured). `forecast` is `null` with `reason` `insufficient_samples` (fewer than 2), `span_too_short`, `stale_samples` (newest older than 15 min), `window_elapsed_or_unknown`, `no_usable_rate` or `now_invalid`. Unavailable is never zero. `mr usage` prints one summary line per window to stderr, labelled as an estimate. Advisory only; it is separate from the `forecast` op and pacing.

## Forecast persistence, accuracy, weekly pace and session view (read-only, estimates)

- The daemon stores at most one burn-rate forecast snapshot per pool and window per 15 minutes (`forecast_snapshots`: window reset, time, used %, rate %/h, projected % at reset, basis samples), retained 30 days. No project data is stored.
- `mr forecast-accuracy` (op `forecast_accuracy`, owner or any project, optional `pool`): once a window has reset and a sample of the next window exists, each stored forecast is scored against the last sample before the reset. Output is per pool and window: count, mean absolute error and bias in percentage points (bias > 0 = projected too high), and the same by lead-time bucket (0-1h, 1-6h, 6-24h, 1-3d, 3-7d). Empty buckets are `unavailable`, never zero.
- `usage` adds `forecast.seven_day.forecast.pace`: the average %/h that would end the week at `pacing.weekly_target_pct` (default 95) against the current rate, with the per-hour and per-day difference. `forecast.five_hour.forecast.session` adds projected end-of-window utilization and headroom now and at reset.
- Every figure is labelled `estimate: true`, `provider_reported: false`; a forecast with too few samples stays `null` with a reason.
