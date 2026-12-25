# MCP client version and `mrm_call`

An MCP server (one per AI session) builds its tool list once, from the code that was installed when it started, so an upgrade never reaches a
session that is already running. Three mechanisms narrow that gap. They are deterministic code; none makes a model call.

1. **Version awareness.** The MCP server reports its `client_version` (and `client: mcp`) in `register` and in every 60 s `heartbeat`.
   The field is optional on both operations, so older clients keep working. The daemon records it per live session. `health` returns
   `stale_clients` ({installed, sessions, projects, project_ids, action}) and the hourly self-evaluation carries a "Stale clients" section,
   listing live sessions whose version is below the installed one, or MCP sessions that report none (they predate this feature):
   "stale client: restart the AI session to load vX". Only counts and project ids appear; non-owner output passes through the compartment
   viewer, so a restricted project shows as its pseudonym. Keeper heartbeats are never counted.
2. **`mrm_call` {op, input}.** One MCP tool that forwards any operation that is MCP-eligible in the **daemon's current registry**.
   The daemon dispatches it under the caller's own token, so auth, the operation's input schema, the rate limit, idempotency and output
   redaction all apply to the inner operation. Eligible means not an owner operation and not marked `mcp: false` (`mcpEligible` in
   `lib/ops.mjs`, the same test that builds the MCP tool list). Owner operations, `mrm_call` itself and unknown operations are refused;
   the owner credential is never accepted on this path. The MCP server fills `pool` and `session` defaults only for operations it knows.
3. **Upgrade note.** When the daemon is newer than the MCP process, `initialize` instructions and the `mrm_call` description in
   `tools/list` say "MrManager vX installed; this MCP server is vY - restart the session to load new tools; meanwhile use mrm_call".
   The daemon version is checked at most once per 10 minutes (1 minute after a failed check).

Restarting the AI session is still what loads new code. `mrm_call` is the bridge until then.