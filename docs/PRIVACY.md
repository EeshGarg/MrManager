# Privacy exposure record

This file records personal or identifying data that reached the public repository, and what was done about it.
It names what kind of data was exposed, never the data itself.

## Rules

- The public repository never carries local usernames, machine hostnames, private IP addresses, local paths that
  contain a username, other project names, credentials or organizational knowledge.
- Test fixtures use generic placeholders: `Example User`, `fleetuser`, `DESKTOP-AAAA111`, `10.9.8.7`.
- Before every commit, scan the staged diff for the local username, worker hostnames, worker IPs and other project names.
- Public Git history is rewritten only with the owner's explicit authorization for that specific rewrite.

## Incident 1: local Windows username in a test fixture

| Item | Detail |
|---|---|
| Data | The local Windows account name, as part of a sample user-profile path |
| Location | `tests/channel.test.mjs`, a sanitizer test fixture |
| Introduced | v0.8.0 (2026-12-22) |
| Public exposure | From the v0.8.0 push until the history rewrite on 2026-12-23 |
| Scope | One file. Not in any commit message, author field or other file. No credentials, hostnames or IPs. |
| Found by | The pre-commit privacy scan, while preparing v0.12.1 |

Remediation:

1. **v0.12.1:** the fixture was replaced with `Example User`.
2. **History rewrite:** the owner explicitly authorized rewriting public history and force-pushing. `git filter-repo
   --replace-text` replaced the name in every commit (25 commits). `main` and the release branches `v0.7.0`, `v0.10`,
   `v0.11` and `v0.12` were force-pushed. A search of the remote history afterwards found no occurrences. The full
   test suite passed on the rewritten tree before the push.
3. **Known residual exposure:**
   - Every commit hash changed.
   - Clones and forks made before the rewrite still contain the old history.
   - GitHub may keep the old commits reachable by their hash for some time. Only GitHub Support can purge those views.
   - A local pre-rewrite backup bundle was kept for recovery. The owner should delete it once satisfied.

## Incident 2 (caught before publication): real worker identifiers in test fixtures

| Item | Detail |
|---|---|
| Data | Real worker hostnames, a worker IP address and the worker account name |
| Location | `tests/fleetmonitor.test.mjs`, written during v0.12.1 development |
| Public exposure | None. The pre-commit scan caught it and the fixtures were replaced with placeholders before the first commit. |

The same release also replaced a reference to the worker account name in `docs/MRLAN.md` with a generic description.
