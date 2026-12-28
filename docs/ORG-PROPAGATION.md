# Org propagation and drift reconciliation

Every eligible project under the projects root inherits the organization's requirements, and drift is detected every hour.
Implementation: `lib/orgprop.mjs`. Distribution manifest: `org/manifest.json` with `org/templates/*`. The doctrine version
(`doctrine_version`, semver) is bumped whenever a requirement or template changes; reconcile then reports every project as
outdated until it is repaired.

## Commands

| Command | Meaning |
|---|---|
| `mr org-reconcile` | Dry run (owner only). Per project and requirement: `ok`, `missing`, `outdated` or `blocked`, with the reason. |
| `mr org-reconcile --apply` | Safe repairs only. Never commits, never deletes, never touches a file with uncommitted git changes. |
| `mr org-reconcile --project <dir>` | Limit `--apply` to one project directory. |
| `mr reconcile-ack --version X.Y.Z` | A live AI session of a project records that it read and adopted that exact doctrine version. |

Ops: `org_reconcile` (owner, never on MCP) and `org_reconcile_ack` (project). The older `reconcile` op is the read-only dashboard
and is unchanged.

## Eligibility

Directories directly under the projects root (`reconcile.projects_root`, default the first `approval.auto_approve_under`) except
names ending in ` data`, `reports`, `rapid fire`, names starting with `.` or `_`, and `reconcile.exclude` (globs with `*`).
A repository nested one level (`X/X/.git`) is resolved to the inner repository; the session start folder `X` also gets the
CLAUDE.md block.

Classified projects (`reconcile.classified` plus the `strict` classification tier; id/directory-name prefix or glob) are never
read and never written. They appear only as `classified: self-managed`. Names exist only in the owner's config.

## Requirements (doctrine 1.1.0)

| id | check | safe repair |
|---|---|---|
| `registered` | a registered project has this root | none (created by the first session) |
| `legislature_seat` | approved and a member of a pool | none |
| `reports_dir` | `reports/` | create |
| `reporting_md` | `reports/REPORTING.md` (filename format; Done/Tests/Blockers/Next recommended, at least two required) | create or update only if it carries the managed marker; a project-owned file is never overwritten |
| `competitors_dir` | `competitors/` | create |
| `testdeps` | `.mrm/testdeps.json` valid (`mrm-testdeps/1`, docs/TESTDEPS.md) | scaffold a stub only if absent; an invalid existing file is `blocked` and left alone |
| `org_directives` | `<!-- mrmanager:org-directives v=X -->` block in CLAUDE.md, or a current block in the untracked CLAUDE.local.md (for public repos that keep internal process text out of tracked files) | create the file with only the block, append the block, or rewrite only the text between the markers |
| `org_directives_parent` | same, in the session start folder of a nested layout | same |
| `mcp_server` | `.mcp.json` defines `mrmanager` and project settings enable it | none: report only; settings are never edited |
| `ci_report_filter` | every `.github/workflows` file triggered by push or pull_request has `paths-ignore` or `paths` | none: report only; workflows are never edited (template: `org/templates/ci-report-only-filter.md`) |

Unbalanced/duplicate markers or a block newer than this MrManager are `blocked`, never rewritten.

## Three levels, kept apart

1. **distributed**: every repairable requirement is `ok`.
2. **acknowledged**: distributed and a live session ran `reconcile-ack` for the current version (an ack for an older version does not count).
3. **verified by behavior**: acknowledged, plus a valid hourly report within `reconcile.report_max_age_s` (default 3 h from its start, i.e. the
   previous hour's report is still current) and legislature participation within the last `reconcile.ack_sessions` sessions (default 8).
   Report layouts accepted: `reports/<date>T<HH>Z.md`, `reports/<date>T<HHMM>Z.md`, `reports/<date>/<HHMM>Z.md`; all four headings are required.
   Legislature participation is an `ack` or a ballot record; `via_ack` says whether an ack was among them. Lease use within 24 h is reported, never required.

## Daemon

Once an hour the daemon runs the dry run and adds counts (never names) to the hourly self-evaluation. It applies repairs only when
`reconcile.autoApply` is `true` (default `false`). Config keys: `reconcile.projects_root`, `exclude`, `classified`, `autoApply`,
`ack_sessions`, `report_max_age_s`.

## Safety summary

Writes only inside the project (symlinks refused), only managed content, create-or-update only. Inside a git working tree an
existing target file must have no uncommitted changes (status unreadable counts as dirty). No commit, no delete, no settings edits.

## Fail-closed behavior and report validation

- `org_reconcile` refuses with `E_CONFIG` ("set reconcile.classified (may be []) before running org propagation") unless `reconcile.classified` is explicitly present in the owner config (an empty list is fine). The hourly daemon check then records a *skipped* state in the report and the audit log and reads no project folder. There is no default for this key on purpose.
- A directory is also treated as classified when any matched database row resolves to the `strict` tier through `resolveTier` (not only when a config pattern matches the folder name), so a project registered under a different id or folder name than its pattern still stays untouched.
- Hourly report validity matches the org collector: the file name carries a UTC timestamp (`<date>T<HH>Z.md` forms), README and template files never count, and at least two of done/tests/blockers/next must be present as headings or list items, case-insensitive. All four are recommended.

## Tier pattern health

`health` (owner: the patterns; other callers: a count and warning only), `classification_tiers` (owner), `mr verify` and the hourly self-evaluation (count only) warn when a strict/elevated pattern matches no registered project. A dead pattern means the intended project silently resolves to `standard`. It is a loud warning, not a verify failure, because a pattern may precede registration.
## Blockers rollup

`mr blockers-rollup [--json] [--max-age S]` (op `blockers_rollup`, owner only, never on MCP) reads the newest valid hourly report (all of Done, Tests, Blockers, Next) of every eligible non-classified project, no older than the report age limit, and parses its Blockers section (a heading or a bold label, case-insensitive; "none" yields no items). Items are normalised (lower case, punctuation and stop words removed, plurals folded) and grouped across projects when the token-set (Jaccard) similarity is at least 0.6, to show shared blockers. Items that mention the owner, approval or sign-off are marked owner-dependent. Classified projects are counted and never opened; skipped projects are listed with a reason (`no_reports`, `no_valid_report`, `stale_report`). Output is JSON plus markdown. Pure parsing: `lib/blockers.mjs`.
