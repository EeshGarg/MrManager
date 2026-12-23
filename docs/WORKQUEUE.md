# Persistent work queue

`lib/workqueue.mjs` stores resumable AI work items so work survives provider exhaustion, session ends and restarts.
It is bookkeeping only: nothing is run, dispatched or killed. All ops are `auth: 'project'` (project key, not owner);
the project always comes from the authenticated context and a caller can only see and claim **its own project's** items
(other projects' ids read as `E_NOT_FOUND`).

## Item
`{id, project, repo_ref, branch, objective, completed_steps[], remaining_steps[], evidence[], required_capability, priority 0-5 (0 = highest),
depends_on[], classification L0..L4, state queued|claimed|blocked|done|abandoned, claimed_by, claim_expires, question, created, updated, attempts}`

- `repo_ref` is an opaque label (`^[a-zA-Z0-9_.@-]{1,64}$`); anything path-like (`/`, `\`, `C:`) is rejected.
- `required_capability`: `model:any` | `model:strong` | `deterministic`. A caller declaring `model:strong` also satisfies `model:any`.
- Limits: objective 1000 chars; 50 steps of 300 chars; 20 evidence strings of 200 chars (completion keeps the newest 20); 20 deps; question 500; 500 non-terminal items per project; list limit 200.

## Ops
| op | purpose |
|---|---|
| `work_enqueue` | create an item (deps must be own-project items) |
| `work_update` | own-project item: objective, branch, steps, evidence, priority, deps; `unblock:true` returns a blocked item to `queued` |
| `work_claim` | atomic claim of the best ready item; requires `session`, `capabilities[]`, `max_classification` (all declared, never inferred); optional `ttl_s` (30-86400, default 900), `pool_available` (default true) |
| `work_release` | claimant returns item to queue, optionally saving `completed_steps/remaining_steps/evidence`; idempotent |
| `work_complete` | claimant marks done (appends evidence) ; idempotent |
| `work_block` | `{id, question}` marks blocked for morning review (claimant if claimed) |
| `work_list` | own items, optional `state`, `limit` |
| `work_blockers` | own blocked items with their questions |

## Claim semantics
Candidates are scanned priority 0 first, then FIFO. An item qualifies when its capability is satisfied by the declared set, its
classification is `<=` the declared `max_classification`, all `depends_on` items are `done`, and (if `pool_available:false`) it is not a
`model:*` item. The winner is taken with `UPDATE ... WHERE id=? AND state='queued'` inside `BEGIN IMMEDIATE`; only a 1-row change counts, so
duplicate execution is impossible. `attempts` increments per claim. Claims whose `claim_expires <= now` return to `queued` on the next op
(any op for that project, or `resumable(db, {now})`); the old session then gets `E_FORBIDDEN` if it tries to complete/release.

## Provider exhaustion
`resumable(db, {pool_available, project?, now?})` returns queued items whose dependencies are done, ordered by priority.
`pool_available` is mandatory and must come from a confirmed measurement (e.g. `usage`/telemetry), never a guess. With `false`, only
`deterministic` items are returned; `work_claim {pool_available:false}` likewise skips `model:*` items, so deterministic work continues while
models are exhausted. Calling it without a boolean throws `E_INVALID`.

## Integration
1. `lib/store.mjs`: append `WQ.MIGRATION_SQL` as the next entry of `MIGRATIONS`, and bump `SCHEMA_VERSION` in `lib/paths.mjs` (same as leases).
2. `lib/ops.mjs`: `import * as WQ from './workqueue.mjs'` and spread `...WQ.OPS_FRAGMENT` into `OPS` (ops: `work_enqueue work_update work_claim work_release work_complete work_block work_list work_blockers`).
3. Wiring: `Object.assign(handlers, WQ.createHandlers({db, now: () => epochSeconds, tx}))` where the daemon wires `lease` handlers. Handlers read `ctx.project` only.
4. `lib/schema.mjs` `validate()` has no `array` type; unknown types are silently skipped. Add an `array` branch (`Array.isArray`, `maxItems`, per-item `items`) so array fields are rejected at the API edge. The module already re-validates every field itself, so this is defence in depth.
5. Optional: have the daemon call `resumable(db, {pool_available})` when telemetry confirms a pool recovered, and surface `work_blockers` in the 08:00 briefing.
