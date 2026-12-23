# Provisioning executor (`lib/provision.mjs`)

Turns one entry of the owner-local installer allowlist (`mrm-installers/1`, see [TESTDEPS.md](TESTDEPS.md)) into a fully pinned step list and, only on an
explicit owner confirmation, runs it on **this machine**. `provisioning_plan` is unchanged and still never executes.

Mandate: no silent installs of untrusted software, no license purchases, no paid services, no weakening of machine security. No shell is exposed
through MCP; both ops are owner-only and absent from MCP.

## Step list (`mrm-provision/1`)

`buildStepList(entry, {env, platform, planStep})` returns data only. It is rejected unless the entry is fully pinned:

- `url`: plain `https`, no port or credentials; if a plan step is supplied its host, url, sha256, name, version and method must equal the entry's.
- `sha256`: mandatory, 64 lower-case hex.
- `method`: `zip` (zip-extract; `argv` must be empty) or `exe` with `argv: ["inno"]` or `["nsis"]`, naming a known installer type. The argv is generated from a
  fixed per-user template (inno: `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /DIR=<target>`; nsis: `/S /D=<target>`). `msi` and everything else is refused.
- `verify`: `{exe, args}` relative to the target; the post-install version check. It must exit 0 and print the pinned version.
- Target: `%LOCALAPPDATA%\Programs\MrmTools\<name>\<version>`. Downloads stage in `...\MrmTools\.staging`. Windows, local only.

Steps: `download`, `verify_sha256`, `extract_zip` or `run_installer`, `verify_version`, `remove_staging`.

## Confirm token

`confirm = sha256("mrm-provision-confirm/1\n" + canonical JSON of the whole step list)`. The executor recomputes it from the current allowlist on every call, so
changing any URL, hash, path or argument invalidates a token the owner already reviewed.

## Execution

`executeSteps(list, {confirm, dryRun = true, fetch, fs, spawn, audit, env})`:

- **Dry run (default):** returns the list and token; no network, filesystem or process access (tests inject throwing fakes).
- **Real run:** needs `dryRun: false` and the exact token, else `E_FORBIDDEN`. Refuses if the target already exists (`E_CONFLICT`).
- Download uses `redirect: manual`; any non-2xx or redirect, and anything over 256 MiB, aborts. The file is written with `wx` and its SHA-256 is verified
  from disk. On mismatch the file is deleted and nothing is extracted or run.
- Zip: stored/deflate only; refuses traversal, absolute or drive names, `:` (streams), backslashes, symlinks, encryption, zip64, duplicates (case-insensitive),
  bad CRC and size/entry-limit overruns. The archive is fully validated in memory, extracted to `<target>.partial`, then renamed.
- Installers and the version check run with `shell: false`, no elevation, a timeout and a minimal environment. Downloaded code runs only as the pinned installer argv.
- Every step is audited (`provision.start`, `provision.step` start/ok/failed, `provision.done`, `provision.dry_run`, `provision.refused`) through the daemon audit
  table (append-only operation log; details carry ids and codes, never file contents).

## Ops

| Op | Auth | Purpose |
|---|---|---|
| `provision_plan_steps` | owner (not on MCP) | `{name, need?}`: the pinned step list and confirm token for the best matching allowlist entry on this machine. Read-only. |
| `provision_execute` | owner (not on MCP) | `{name, need?, dryRun?, confirm?}`: dry run by default; real run per above. |

## Not implemented

- **Remote worker execution.** The step list is plain JSON that a worker-side runner could consume and verify against the same token; no dispatch, no remote run.
- Non-Windows targets, MSI, uninstall/rollback of a failed or finished install (the owner removes the target directory), and detection of an already elevated shell.
