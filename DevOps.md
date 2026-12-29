# DevOps

Operational procedures for MrManager. AGENTS.md sets the rules; this file says how to carry them out.

## Build and test

- Runtime: Node 24 (22.13 minimum), zero npm dependencies. Nothing to build.
- Full suite: `npm test` (`npm.cmd test` if `npm.ps1` is blocked). It runs `test.mjs` and every `tests/*.test.mjs`.
- Single file: `node --test tests/<name>.test.mjs`.
- Property tests are seeded. Replay a failure with `MR_PROP_SEED=<n>`.
- Tests that start daemons use OS-assigned ports. Never pick random ports: Windows reserves excluded port ranges.
- A failure that passes on rerun is still a failure to investigate. Record it in `docs/KNOWN-ISSUES.md`.
- Compute-scarce runs: `node tools/testcache.mjs [--dry] [files...]` runs each test file one at a time and skips one whose
  inputs hash to a recorded pass (format `rapidfire.testcache/1`, records in the ignored `.testcache/`). Inputs: the file,
  its imports traced transitively, scripts and repo paths it names, `package.json` and lockfiles, the Node version and the
  environment variables read (hashed). Anything untraceable means no hash, so the file runs. A file is not started under
  1.5 GiB free RAM (WAIT). Every pass expires after 24 h (`--max-age-h`), because the hash cannot see wall-clock time. A cached pass is local evidence only: a release still needs a full suite.

## Offloading verification to a worker

While a suite runs, the session moves on to independent work.

1. Commit the snapshot. The dispatcher refuses tracked changes.
2. `node "$env:LOCALAPPDATA\Programs\MrLAN\fleet.mjs" send bessie <repo>` prints the snapshot ID.
3. `node "$env:LOCALAPPDATA\Programs\MrLAN\fleet.mjs" run bessie <ID> test`, or `mr fleet-run --worker bessie --root <repo> --job test`,
   which also gates on schedule and memory and records ledger evidence.
4. The coordinator must have at least 2 GiB of RAM free before sending. The dispatcher refuses otherwise.
5. Precision only inside 08:00–22:00 America/Detroit, bounded workloads only. Never wake it.

## Local CI fallback (Actions unavailable or over budget)

`.github/workflows/linux.yml` skips report-only changes (`paths-ignore`) and cancels superseded runs. When Actions cannot run (spending limit, outage), run the same checks without it:

1. Commit the snapshot, then `& "$env:LOCALAPPDATA\Programs\MrLAN\offload-test.ps1" -Repo <repo> -Worker bessie` (steps above; RAM and schedule gates apply). This covers workflow steps 1 and 2 (Linux-specific tests and the full suite) to the extent the worker's OS runs them.
2. Read the tail of the snapshot's `run-test.log`; record the exact result. Steps 3 to 5 (real `secret-tool` round trip, throwaway-HOME install, refusal path) need a real Linux host with a keyring; where no Linux worker exists they stay unverified and must be reported as such, never as passed.
3. Cost check: `mr ci-usage [--days 7]` (owner) estimates runs and wall minutes per eligible repo through the authenticated `gh` CLI, and counts runs a report-only filter would have skipped. Minutes are estimates, not billed minutes. It never logs in; without `gh` it reports `gh_unavailable` or `gh_unauthenticated`.

No new infrastructure is involved.

## Provisioning a missing tool (owner, local, per-user)

1. Add a pinned entry (https URL, SHA-256, `verify`) to the owner-local `installers.json` (docs/TESTDEPS.md).
2. `mr provision_plan_steps '{"name":"<tool>"}'` prints the exact step list and a `confirm` token. Review it.
3. `mr provision_execute '{"name":"<tool>"}'` is a dry run. To run: `mr provision_execute '{"name":"<tool>","dryRun":false,"confirm":"<token>"}'`.
4. Any change to the allowlist entry changes the token and the run is refused. Details and limits: docs/PROVISION.md.

## Release

Cadence: one new version every hour (AGENTS.md, section 15). The steps below apply to every one of them.

1. Integrate agent branches into `release/vX.Y` and resolve conflicts by keeping both sides' intent.
   Renumber migrations so each schema version is unique.
2. Bump `VERSION` (`lib/paths.mjs`), `package.json` and the installed-version assertion in `test.mjs`. Date the
   CHANGELOG heading.
3. Full suite locally or on a worker. Both must pass before release.
4. `node mr.mjs upgrade`, then `mr verify`. There must be no `"ok": false`.
5. Merge `release/vX.Y` into `main` with `--no-ff`, then push `main` and `release/vX.Y`.
6. Post a sanitized release notice to the Rapid Fire channel. No names, paths, hosts or IPs.
7. Report the installed version separately from the repository version.

Rollback: `mr rollback` restores the previous installed version. Every schema migration takes a pre-migration backup.

## Monitoring

- `mr fleet-monitor --interval 60` is a read-only live view of workers, leases, the browser hold, the auth watch and usage.
- `mr verify`, `mr health` and `mr reconcile` check the installation and the database.
- The daily briefing runs at 08:00 America/Detroit and goes to the channel.

## Reports and archives

- The hourly self-evaluation goes to the channel when `channel.dir` is set. Set `reports.dir` (absolute path, off by
  default) to also write it as `hourly-utilization-self-evaluation-<UTC>.md` in a reports directory.
- Session hourly reports follow AI_OPS.md. Archive to GitHub only after verifying the archive restores; private
  material only to private repositories.
- Benchmarks and Linux verification: record command, inputs and results; Linux is "verified" only after a real run.

## Storage

Audits are read-only. Delete or compress only regenerable outputs, and only after confirming they regenerate from
lockfiles. Unique data needs verified recovery and owner approval. Git history rewrites need explicit owner
authorization for each rewrite.
