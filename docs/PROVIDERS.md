# Providers

Mr. Manager tracks two kinds of capacity separately. The `claude` and `codex` usage pools are measured by telemetry (see the
README). A **remote-engineering provider** is an independent environment that does engineering work in a repository on its own
authority; the first one is `duet`. Providers are never part of the usage pools: no authentication, environment, rate limit or
allowance is assumed to be shared with them, and nothing is substituted for one another.

Everything on this page is advisory bookkeeping. The registry records and checks; it does not call any service.

## The duet provider

The owner registers it once with `provider_register` and keeps its facts current with `provider_update` (both owner-only and never
exposed over MCP). Every fact starts `unknown`:

| Field | Meaning |
|---|---|
| `kind`, `environment`, `capabilities` | What it is and where it runs. |
| `allowance` | `amount`, `unit`, `reset_schedule`, `remaining`. Each value carries a `source`: `provider_reported`, `owner_entered` or `unknown`. A figure such as a weekly promotional credit is recorded only as `owner_entered` until the provider reports it. Nothing is hard-coded and an unknown value is never zero. |
| `repo_authorization` | Per repository: `unknown`, `read`, `write` or `pr`, with evidence text and a timestamp. Anything above `unknown` needs evidence. |
| `concurrency_limit` | Unset means unknown, and dispatch is refused until the owner sets it. |
| `auth_status` | `unknown`, `ok`, `expired` or `failed`. Dispatch needs `ok`. |
| `last_communication` | Set when a worker status report is ingested. |
| `last_activity` | Last *verified* engineering activity: set only when MrManager accepts an assignment, never by a worker's own report. |
| `paid_usage` | `none`, `suspected`, `detected` or `unknown`. |

`provider_status` shows the provider (any caller). Non-owners see repository authorization only for repositories of their own
assignments.

**Paid-usage suspension.** `suspected` or `detected` suspends the provider: new assignments are refused (`E_FORBIDDEN`) and dispatch
is refused. A worker report may escalate the signal (never clear it). Only the owner clears it, with evidence text. There is no
automatic fallback, and an assignment never moves to another provider.

## Assignments

An assignment is one bounded piece of remote work: target repository, exact base commit, provider, path scope, an authorized
branch, acceptance criteria, required tests, resource restrictions, an expiry and release restrictions (`draft_pr_only`: no merge,
deploy or release).

- The id is deterministic: `asg-` plus the first 16 hex characters of SHA-256 over canonical JSON of
  `{repo, base_commit, provider, scope, branch}`. Creating the same assignment again returns the same row.
- The default branch is `<provider>/<id>` (`duet/<id>`). `main`, `master`, `release/*` and similar are refused.
- One owner per branch per repository, enforced by a unique index over non-terminal assignments. Overlapping scope on the same
  repository is refused. Pass `current_head` and a differing value is refused as a stale base. Dispatch requires it.
- States: `queued`, `dispatched`, `acknowledged`, `in_progress`, `pr_open`, `verifying`, `accepted`, `rejected`, `expired`,
  `cancelled`. Only moves listed in `TRANSITIONS` (`lib/assignments.mjs`) are allowed; others raise `E_CONFLICT`.
- Dispatch (`queued` to `dispatched`) needs a live provider, `auth_status` ok, `write` or `pr` authorization for the repository, a
  concurrency slot, and the single dispatch lease (`coordinator`, 300 s, renewable only by its holder).
- Classification tiers (owner config, `lib/tiers.mjs`): a `strict` project is never assigned to a remote provider (`E_FORBIDDEN`, `tier_strict`). An `elevated` project needs a provider the owner marked `trusted_for_elevated` (default false; `tier_elevated_untrusted`). Both are checked again at dispatch.
- Assignments belong to the creating project. Other projects get `E_NOT_FOUND`, exactly as for a nonexistent id.

Owner-only (never on MCP): `assignment_review` (verifying/accepted/rejected) and `paid_usage_review`. A project reporting paid usage raises a per-assignment flag that suspends new assignments and dispatch for that provider for every project (one account; refusals never name the reporter) until the owner dismisses or confirms it; confirming suspends the provider for everyone.

Ops: `assignment_create`, `assignment_get`, `assignment_list`, `assignment_update`, `assignment_cancel`, `assignment_manifest`,
`assignment_ingest_status`.

## Workflow

1. **Assignment.** The project creates it (`assignment_create`). The owner has recorded repository authorization and auth status.
2. **Remote execution.** The coordinator dispatches (`assignment_update` to `dispatched`) and `assignment_manifest` returns the
   `mrm-assignment/1` JSON plus a GitHub issue body: a short summary, then one fenced `json` block after the
   `<!-- mrm-assignment/1 -->` marker. A person or an enabled transport posts it to the repository.
3. **Branch.** The worker pushes only to the authorized branch.
4. **Draft PR.** The worker opens a draft pull request and posts a comment with an `mrm-assignment-status/1` block
   (`<!-- mrm-assignment-status/1 -->` marker). It may report `acknowledged`, `in_progress` or `pr_open` only, with a `seq` that must
   rise, the branch, commits, a PR ref in the same repository, and an optional paid-usage signal. The text is parsed strictly
   (max 16 KiB, no unknown keys) and ingested with `assignment_ingest_status`; replays are ignored.
5. **MrManager verification.** A project session moves it to `verifying`, runs the required tests and reviews it, then marks it
   `accepted` or `rejected`. Workers can never report these.
6. **Existing release process.** Acceptance authorizes nothing else. Merging, deployment and release follow the repository's own
   gates and the release process in `CHANGELOG.md`.

## GitHub transport

`lib/assignment-github.mjs` is an adapter over the `gh` CLI for issues and comments. It is disabled by default (every call raises
`E_UNAVAILABLE`), nothing constructs an enabled one, and it runs only through an injected executor, so tests use a fake. This change
makes no network calls.

## Unverified

Whether a given provider's connector can authenticate to GitHub on its own, which allowance it consumes, and any real end-to-end
run are **not** established by this registry. They stay `unknown` until measured and entered by the owner.
