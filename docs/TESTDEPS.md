# Testing and build dependency manifest (`mrm-testdeps/1`)

Every repository declares what it needs to build and test in `.mrm/testdeps.json` at its root. Mr. Manager uses the manifest to decide which
worker can run which workload and what is missing. Everything here is advisory and deterministic: the matcher and the provisioning plan are
pure functions in `lib/testdeps.mjs`; nothing installs, downloads, spawns or runs anything.

Adoption is not a gate. A repository that registers without a manifest is registered normally; the gap is recorded (audit `testdeps.noncompliant`),
shown in `mr briefing` blockers and reported by `testdeps_status`.

## Schema

Unknown fields are rejected at every level. The file is limited to 64 KiB.

| Field | Type | Notes |
|---|---|---|
| `schema` | `"mrm-testdeps/1"` | required |
| `platforms` | `{os: [windows\|linux\|macos], arch: [x64\|arm64\|x86]}` | supported OS and CPU architectures; required |
| `toolchain` | list (max 64) of `{name, kind, version?, mandatory, source?}` | `kind`: compiler, runtime, sdk, package_manager, system_package, browser, test_framework, build_tool, app, service. `version` is a semver range. `source` is `relative/file[#json.pointer]`. At least one of `version`/`source`. |
| `hardware` | `{gpu?, gpu_vram_mb?, min_ram_mb?, devices?[labels]}` | optional |
| `env` | list (max 64) of variable NAMES | `^[A-Z][A-Z0-9_]{0,47}$`. Anything with `=`, lower case, spaces, or that looks like a token (long hex, `AKIA…`, `GHP_…`, `SK_…`) is refused. Never values. |
| `commands` | `{build, test, lint, static_analysis, package}`, each a list (max 16) of `{id, argv[], cwd, timeout_s, classes?, os?, arch?, requires?}` | `argv` is an array, never a shell string. Elements may not contain `; \| & < > \` $( ${` or newlines, and `argv[0]` may not be a shell interpreter. `cwd` is relative and inside the repository. `timeout_s` 1..86400. `id` is unique across the manifest. |
| `resources` | `{peak_memory_mb, cpus, disk_mb, duration_s}` | estimates; required |
| `network` | `none \| package_registry \| internet` | required |
| `remote_execution` | `{supported, classes[]}` | classes: `portable`, `os_specific`, `arch_specific`, `gpu`, `hardware`, `interactive`, `production_sensitive`, `local_only` |
| `local_only_reason` | string | required when remote execution is unsupported or `local_only` |

Per-command `classes` override `remote_execution.classes` for that workload. A command classed `os_specific` must list `os`; `arch_specific` must
list `arch`. `requires` limits the toolchain checked for that command (default: every `mandatory` entry).

### Prefer pointers over duplicated versions

`source` points at the file that already owns the version: `package.json#engines.node`, `.nvmrc`, `CMakeLists.txt` (`cmake_minimum_required`),
`pyproject.toml` (`requires-python`). When `source` and `version` are both present both must hold; the validator warns when they disagree.

### Semver

`lib/testdeps.mjs` has a minimal matcher: `1.2.3`, `=`, `>`, `>=`, `<`, `<=`, `^`, `~`, `x`/`*` wildcards and partial versions, hyphen ranges
(`1.2.3 - 2.3`), space-separated AND and `||` OR. Prerelease and build tags are ignored. Partial versions count as zero-filled.

## Worker capability inventory (`mrm-worker-caps/1`)

A worker probe prints this JSON; `parseCapabilities` validates it. (The probe script itself lives with the MrLAN tool.)

```json
{"schema": "mrm-worker-caps/1", "os": "linux", "arch": "x64", "cpus": 8, "ram_mb": 16384, "disk_free_mb": 50000,
 "gpu": {"present": false, "vendor": "optional", "vram_mb": 0}, "devices": ["optional-label"],
 "tools": [{"name": "node", "version": "24.1.0"}], "verified_at": 1800000000}
```

`verified_at` is unix seconds or an ISO string written by the capability check. A missing, future or stale (default 7 days) timestamp marks the
inventory unverified; `eligibility` then treats **every tool as absent**. Unverified capability is never available.

## Eligibility and evidence

`eligibility(manifest, workload_id, inventory)` returns `{eligible, missing: [{name, need, have, kind}], reasons, evidence_scope}`.

- `local_only`, `production_sensitive` and `interactive` never run remotely; `remote_execution.supported: false` blocks everything.
- `os_specific` / `arch_specific` match only a listed OS / architecture. Other workloads must run on a platform in `platforms`.
- `gpu` and `hardware` need a matching GPU or labelled device in the inventory.
- Resource estimates become `missing` entries (`ram_mb`, `cpus`, `disk_free_mb`, `kind: resource`).
- `evidence_scope` states the OS/architecture/GPU a pass is valid for; `applies_to_other_platforms` is always `false`. A remote pass is never evidence for an
  incompatible OS or hardware.

## Provisioning plan and installer allowlist (`mrm-installers/1`)

`provisioning_plan(missing, approved_installers, {os, arch})` is pure. It returns `{executes: false, steps, needs_owner_approval, cannot_provision}`.
A step exists only for a tool with an entry in the owner-local allowlist (`<config dir>/installers.json`, never committed) whose exact pinned version satisfies
the need on that OS/architecture. Everything else is `needs_owner_approval`; resource and hardware shortfalls are `cannot_provision`.

```json
{"schema": "mrm-installers/1", "installers": [
  {"name": "cmake", "version": "3.26.0", "os": "linux", "arch": "x64", "method": "tar",
   "url": "https://example.invalid/cmake-3.26.0.tar.gz", "sha256": "<64 lower-case hex>", "argv": ["--prefix", "tools/cmake"], "approved_at": "2026-12-01T00:00:00Z"}]}
```

`method`: msi, exe, zip, tar, pkg, deb, rpm, winget_pinned, brew_pinned, apt_pinned. `version` must be one exact version, `url` plain https, `sha256`
mandatory, `argv` plain arguments. Anything malformed invalidates the entry and the tool falls to `needs_owner_approval`. A runner must verify the checksum before executing a step. An entry may add `verify: {"exe": "<relative path>", "args": [...]}` (the post-install version check); it is required by the executor in [PROVISION.md](PROVISION.md) and ignored by `provisioning_plan` for planning.

## Operations

| Op | Auth | Purpose |
|---|---|---|
| `testdeps_validate` | project | validate the caller's own manifest (errors, warnings, workload summary) |
| `testdeps_status` | any | own compliance plus per-project state for the organization; for non-owners other projects pass through compartment redaction (pseudonyms) and show state only, never error text; the owner also sees errors |
| `worker_eligibility` | owner (not on MCP) | `{project, workload, report}`: parses a capability report and returns eligibility, missing and the allowlist-only provisioning plan |

CLI: `mr testdeps_validate`, `mr testdeps_status`, `mr worker_eligibility '{"project":"...","workload":"...","report":{...}}'`.
