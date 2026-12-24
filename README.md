# Mr. Manager 0.10.0 (Usha Corporation of America)

Local, deterministic, multi-project coordination of AI subscription capacity: provider telemetry, project registration,
an hourly "Shimmy" council with dual-majority voting, and voluntary transfers between projects. **Advisory mode:** the
daemon records decisions and never sends model prompts, changes provider permissions, stops sessions or moves real
credits. Node.js 22.13 or later (24 recommended), no npm dependencies.

## Install (Windows, per user, no elevation)

    node mr.mjs install            # or scripts\install.ps1

| What | Where |
|---|---|
| Application (versioned; `current` is a junction) | `%LOCALAPPDATA%\Programs\MrManager\` |
| Configuration and DPAPI-protected credentials | `%APPDATA%\MrManager\` |
| Discovery contract, daemon state, logs, cache | `%LOCALAPPDATA%\MrManager\` (`discovery.json`, `Cache\`) |
| Persistent operational data (database, transcripts, checkpoints, backups) | `<Desktop known folder>\projects\MrManager data\` |

The installer adds `mr` and `mrmanager` to the user PATH (new terminals), registers the daemon to start at login through an
HKCU Run entry, and starts it on `127.0.0.1:48740`. `upgrade`, `repair`, `verify` (or `doctor`), `rollback`, `migrate` and
`uninstall` are `mr` subcommands with matching `scripts\*.ps1`. Uninstall keeps the configuration, credentials and all
operational data. The source checkout stays portable: no local data, credentials or allocations are ever written into it.

## Onboard an agent

    mr register --root . --provider claude     # or --provider codex
    mr onboard --provider claude               # prints the MCP configuration

See [docs/ONBOARDING.md](docs/ONBOARDING.md). The MCP server registers the session, sends heartbeats and deregisters
on exit without any LLM involvement. Repositories under the owner-approved root (by default `<Desktop>\projects`)
are approved automatically. Others wait for `mr approve <project>`.

## Commands

    mr status | health | usage | refresh | allocation | council | economics | diagnostics | version
    mr statement | propose | vote | request | respond | cancel | checkpoint | report | error
    mr daemon start|stop|restart|status        mr doctor | repair | verify | rollback | uninstall
    mr projects | approve | deny                (owner only, never exposed over MCP)
    mr <operation> '<json>'                     mr tools

## Interface contract

A single registry ([lib/ops.mjs](lib/ops.mjs)) defines every operation for the CLI, `POST /v1/<op>` and MCP (stdio,
protocol versions 2024-11-05 to 2025-06-18). Every response carries a `request_id` and `protocol`, and either `ok:true,data` or
`ok:false,error:{code,message}`. The error codes are deterministic (`E_AUTH`, `E_NOT_REGISTERED`, `E_PHASE`, `E_RATE_LIMIT` and others).
Mutations accept an `Idempotency-Key` header. `GET /v1/version` needs no token, and `capabilities` lists schemas and limits.
Only loopback is served. Requests with an `Origin` header or a non-exact `Host` header are refused.

## Council rules (per provider pool, UTC hours)

Debate runs from minute 00 to 19, revision from 20 to 39, and voting from 40 to 59. Each eligible project gets one
150-word statement and one plan per round, and one ballot. A plan must win a strict majority of the full roster both
by headcount and by owner weight. It then **governs the next full hour** and carries over until another plan passes
or the roster changes. Without a winner, the governing plan is kept.

The roster is the set of approved projects active in the last 60 minutes. It stays open until the first proposal,
vote or request of the hour.

Transfers within an hour follow REQUEST, COUNTEROFFER, ACCEPT, REJECT, CANCEL and EXPIRE. They need donor
acceptance, never cross pools, never breach a floor and never create debt.

Transcripts are written as Markdown and JSON to the data folder.

## Telemetry

The daemon is the only collector. For Claude it reads the existing monitor cache (`~/.claude/state/usage.json`) every
60 s. If the owner's monitor reader is installed (`~/.claude/usage-read.mjs`), the daemon runs it, relying on the
reader's own 5-minute cache and 60-second refresh floor, and backs off on failure. Agent refreshes are coalesced.

For Codex it reads the `rate_limits` that Codex records in its local session logs.

No artificial model requests are made, and credentials are never handed to agents. Readings older than 300 s are
`stale`. Invalid or expired readings are `unknown`. Account-level usage is never attributed to one repository.

## Tests

    node --disable-warning=ExperimentalWarning --test test.mjs
    node demo.mjs

The integration test installs into a temporary sandbox (`MR_ROOT`) with synthetic Git repositories and a controllable
clock. It cannot reach the live configuration or allocations.

## Boundaries

Every process running as the same Windows user can read the DPAPI-protected credentials, so this is not isolation
from malicious local code. Do not expose the port.

Not yet built: enforcement, leases, autonomous debate, provider failover and Mrs. Knowledge sync. The roadmap is
0.8 (telemetry hardening), 0.9 (council at scale), 0.10 (leases and validated enforcement), 0.11 (economics) and
1.0. See [CHANGELOG.md](CHANGELOG.md) and [UPSTREAM.md](UPSTREAM.md).

## 0.10.0 additions (all advisory unless stated)

- **Keepers.** `mr keeper run --root <repo>` keeps one repository enrolled with deterministic 60 s heartbeats (`kind: keeper`).
  `mr keeper status` lists them; `mr keeper autostart --root <repo>` prints the HKCU Run entry and writes it only with `--apply`.
  Install and upgrade never add keepers. A keeper proves the service is reachable, never an AI session: it cannot seat a
  project, carry weight, hold a lease or receive compute. See [docs/KEEPER.md](docs/KEEPER.md).
- **Reconciliation.** `mr reconcile` separates registered / keeper_reachable / ai_session_active / workload_executing and lists discrepancies.
- **Burn-rate forecast.** `mr usage` adds a `forecast` object per pool and window (`five_hour`, `seven_day`): burn rate over the last 60 min and since window start, projected usage at reset and projected time-to-limit, computed by `lib/burnrate.mjs` from samples MrManager recorded. It is an estimate, never provider-reported; it carries `basis` (sample count, span) and is `null` with a `reason` for fewer than 2 samples, a span under 5 min, stale samples or an elapsed window. The CLI also prints a one-line summary per window to stderr.
- **Forecasting and utilization.** `mr forecast`, `mr selfeval`, `mr utilization` (read-only; unknown telemetry is never zero; no spending or reset redemption).
- **Leases.** `lease_request|renew|release|list|admit`: advisory reservations of local CPU, memory and disk. Enforcement is off.
- **Work queue and briefing.** `work_*` operations and `mr blockers`; `mr briefing` renders the operational report (the daemon publishes it at 08:00 America/Detroit when a channel directory is configured).
- **MrLAN** (`compute_*`) is disabled by default and never dispatches anything. See [docs/MRLAN.md](docs/MRLAN.md).