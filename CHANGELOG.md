# Changelog

## 0.7.1 - 2026-12-22

Security and reliability fixes from an independent review.
- The `shutdown` operation was declared but had no handler, so every stop fell back to a hard kill after 10 s. Daemons now stop gracefully.
- An enrollment token can no longer rotate an existing project key; doing so allowed any local holder to take over a project. Rotation now needs the owner: `mr approve <project> --rotate`. Concurrent first starts get `KEY_EXISTS` and pick up the key the other session wrote.
- Idempotency keys are bound to the operation and its arguments, and are recorded in the same transaction as the mutation.
- Backups use `VACUUM INTO`, which includes committed WAL content, so rollback cannot lose recent writes. A failed rollback now restarts the daemon.
- Register accepts only absolute local drive paths; UNC and relative paths are rejected.
- The daemon binds its port before touching state, so a losing second instance writes nothing.
- MCP keeps a heartbeat running while pending, so approval takes effect without agent action. It re-registers on E_AUTH and E_NOT_REGISTERED, rejects non-object arguments, and sanitizes idempotency keys.
- Each project may open at most 20 transfer requests per hour. The roster is capped at the 100 most recently active projects. `report` checks pool membership. Uninstall refuses to run when data or configuration overlaps the application folder.

## 0.7.0 - 2026-12-22

Canonical installation, startup, registration and onboarding. Still advisory: nothing is enforced.

- Canonical per-user paths: application `%LOCALAPPDATA%\Programs\MrManager` (versioned, `current` junction), configuration
  `%APPDATA%\MrManager`, cache `%LOCALAPPDATA%\MrManager\Cache`, operational data `<Desktop known folder>\projects\MrManager data`.
- Installer: `install`, `upgrade`, `uninstall` (keeps configuration and data), `repair`, `verify`/`doctor`, `rollback`, `migrate`.
- `mr` and `mrmanager` aliases (cmd, PowerShell, sh) on the user PATH; HKCU Run autostart through headless conhost; single daemon instance.
- Credentials (owner, enrollment, per-project keys) are protected with Windows DPAPI; the daemon stores only SHA-256 hashes.
- Versioned API `/v1/<operation>` with typed schemas, deterministic error codes, request IDs, idempotency keys,
  rate limiting, bounded requests and responses, audit log, and capability and version discovery.
- `discovery.json` in `%LOCALAPPDATA%\MrManager` (no secrets).
- Registration by Git identity (one project across worktrees), with the statuses REGISTERED, PENDING_APPROVAL, QUEUED, DENIED and DEGRADED.
  The owner approves a root, and repositories under it are approved automatically.
- The MCP server registers itself, sends a heartbeat every 60 s and deregisters on exit. Owner operations are never exposed over MCP.
- Councils per provider pool (claude, codex) with dynamic rosters. The roster stays open until the first proposal, vote or request.
  A passed plan governs the next full hour and carries over. Statements are capped at 150 words. Markdown and JSON transcripts go to the data folder.
- Transfer lifecycle: REQUEST, COUNTEROFFER, ACCEPT, REJECT, CANCEL, EXPIRE. No debt, no transfers across pools, floors protected.
- Telemetry: Claude reuses the existing monitor (cache file plus the owner's reader, run by the daemon only).
  Codex reads the rate_limits that Codex logs locally. Account-level measurements are never attributed to one repository.
- Checkpoints, self-reported economics, and a private knowledge export (format `mrmanager.knowledge.v1`).

Breaking changes from 0.6: the API moved to `/v1`, the default port changed to 48740, and `owner.json` was replaced by
the canonical configuration. A winning plan now governs the following hour instead of the remainder of the current one.

## 0.6.0

Advisory prototype: monitor, hourly dual-majority council, transfers, and CLI, API and MCP.
