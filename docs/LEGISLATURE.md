# Legislature: operator and representative guide

The legislature is the organization-wide body that meets every 15 minutes (UTC). It records proposals, ballots, attendance and decisions for every eligible repository. It is implemented in `lib/legislature.mjs`, wired into the daemon in `lib/daemon.mjs`, and tested in `tests/legislature-unit.test.mjs` and `tests/legislature.test.mjs`.

What it is and is not:

- **Operational:** session scheduling, roster freezing, proposal filing, ballots, acknowledgments, tallies, attendance and missed-participation records, the hash-chained record, the inbox, and the history and attendance views.
- **Advisory:** every adopted decision is a record (`advisory: true`). Nothing in MrManager executes a decision automatically. Implementation happens through the mechanism the decision names (for example the hourly council, the work queue or an owner configuration change).
- **Constitution:** cadence, denominators, thresholds and causes come from `lib/constitution-rules.json`; `threshold()` and `review()` come from `lib/constitution.mjs`, the reference implementation of `docs/CONSTITUTION.md` (see AGENTS.md section 13). The legislature never changes those files.
- **Review:** every item that meets its threshold passes the built-in structural review and the constitutional `review()` (section 6). `createCore(paths, env, {review})` can inject a different review for tests.

## 1. Sessions and timing

Each UTC quarter hour is one slot. Slot length comes from `cadence.session_minutes` (15).

| Slot start | Kind | Decides |
|---|---|---|
| :00 | `major` | Everything a mini decides, plus organization-wide allocation policy, policy, strategy, disputes, infrastructure and amendments |
| :15, :30, :45 | `mini` | Routine operational matters only |
| any time | `extraordinary` | Only the subject of a passed escalation motion |

That gives 96 regular sessions per day: 24 major and 72 mini.

Session ids are deterministic: `2026-12-23T14:15Z/mini`, `2026-12-23T15:00Z/major`. An extraordinary session is named after the minute it opened: `2026-12-23T14:28Z/extraordinary-1`. Items are `<session>#<n>`.

Phases inside a regular slot starting at T:

| Offset | Phase | Allowed |
|---|---|---|
| before T | (filing) | `legislature_propose` for this session |
| T+0 | open | Agenda freezes. If the agenda already holds filed proposals, the roster freezes now (section 2). Members get `agenda_published`. |
| T+0 to T+8 min | deliberation | Read the agenda. `legislature_escalate` (minis only). `legislature_ack` when there is no business. |
| T+8 to T+13 min | ballot | `legislature_ballot`. `legislature_ack` when there is no business. |
| T+12 min | | `closing_soon` to roster members who have not yet attended |
| T+13 min | close | Tally, review, results, attendance, missed records, `result` notifications |
| T+15 min | | Adopted decisions take effect (unless the decision states a later time) |

An extraordinary session opens the moment the escalation motion is tallied. It has a 5-minute notice and deliberation window, then a 5-minute ballot window, then closes. Its decisions take effect at the next slot boundary after it closes. It runs concurrently with regular sessions.

The daemon clock is the only clock. Callers never supply timestamps. The daemon's 60-second tick and a timer aligned to the next boundary open and close sessions; every legislature operation except legislature_verify also brings the schedule up to date before it acts.

## 2. Roster and representatives

- **Roster (constitution 4.2).** The roster is fixed when the session's first proposal, ballot or request is recorded. Reading for the legislature: proposals filed in advance become part of the session's record when it opens, so a session with a filed agenda (and every extraordinary session, whose subject is on its agenda) freezes at open; a session with no filed agenda freezes at its first recorded ballot, no-business acknowledgment or escalation motion (acknowledgments and motions are this body's requests); a session with no record before close freezes at close. The roster is the union of every pool's eligible council roster at that moment: approved projects with real AI activity (a fresh non-keeper session, or activity inside `council.eligible_minutes`). Keeper sessions and keeper heartbeats never seat a project. Each member carries its owner-approved `weight` at that moment. The freeze is one append-only `roster_freeze` record (`trigger`: `proposal`, `ballot`, `acknowledgment`, `motion` or `close`; `frozen_at`; ids, weights, head count, total weight), written in the same transaction as the record that caused it, so a call that fails leaves no freeze behind, and it is never rewritten: a restart or a later policy change does not move it. Until the freeze, `legislature_session` shows the roster that would be seated now with `roster_frozen: false`.
- **One representative per repository.** The representative is the project's own token. Every mutation names `rep_session`, which must be a live, non-ended, non-keeper AI session of that project. The enrollment token, the owner token (the MrManager service) and keeper sessions cannot propose, vote or acknowledge. The service never votes, proposes or requests capacity on its own behalf.
- **Late arrivals.** A project that becomes eligible before the freeze is seated (and gets `agenda_published` at the freeze). One that becomes eligible after the freeze is not on the roster: its ballots, acknowledgments and motions fail with `E_FORBIDDEN`, and it is not recorded as missed. It joins the next session.

## 2a. Keeping a genuine session live without a keeper

An AI session is live when its effective last-seen is within 300 s (`LIMITS.sessionTtl`); silent sessions are ended after 20 min. Only an MCP server beats automatically (every 60 s while its connection is open). A turn-based CLI session, or a project whose hourly job only runs at :00, would otherwise lapse between calls and miss the roster or find its `rep_session` ended. The supported fix keeps every anti-fabrication rule:

- **Declared liveness.** `heartbeat {session, ttl_s}` (30 to 3600 s) is the same cheap local call as a plain heartbeat, made during real work. It says "expect my next beat within ttl_s", and the session counts as live (roster, dashboard, leases, reconcile) until then. It is never accepted for keepers (`E_FORBIDDEN`), ends at `deregister` or when the ttl lapses, and is never a model call. A project that does nothing for the declared period is simply live for that period, then lapses as before.
- **`mr beat`.** One command that registers the session if it is unknown and renews it: `mr beat [--session ID] [--ttl 600]`. The default session id is stable per worktree (`MRM_REP_SESSION` overrides it), so repeated beats renew one session.
- **Acting is evidence.** A successful legislature call naming `rep_session` refreshes that session's liveness. If the reaper ended the session for silence (not `deregister`, not a keeper, within 24 h), the same project's key acting for it revives it, in the same transaction as the act. A failed call leaves nothing behind. The roster rule is unchanged: seating still needs approval plus real AI activity, and a project not seated at the freeze stays out of that session.
- **Not changed.** The service, the owner token and keepers still cannot vote or acknowledge. Nothing counts a legacy `statement` or `vote` as legislative attendance: that is a constitutional change for the owner, not an application fix. Existing `missed` records are never rewritten; a project that missed because its session lapsed may append `legislature_explain {rep_session, session, cause: 'application_defect', note}` (documented cause, append-only, attendance unchanged). The MrManager seat is attended the same way as any project: a live non-keeper AI session of its repository, using the repository's own key.

Commands for a project session (exact):

```
mr beat --ttl 900            # at the start of work and every few minutes of real work; declare only time you are genuinely working
mr legislature_agenda        # then legislature_ack / legislature_ballot with rep_session = the id printed by mr beat
```

## 3. Proposals

`legislature_propose` files a structured proposal for a future regular session:

| Field | Meaning |
|---|---|
| `type` | Mini-scope: `allocation_adjustment`, `surplus_transfer`, `compute_scheduling`, `starvation_relief`, `underutilization`, `balancing`, `temporary_priority`, `coordination`, `bottleneck`, `refer_to_major`. Major-only: `allocation_policy`, `policy`, `strategy`, `dispute`, `infrastructure`, `amendment`. |
| `scope` | `{level: organization}`, `{level: pool, pool}` or `{level: projects, projects: [...]}`. Refer to restricted projects by pseudonym. |
| `duration_s` | How long the decision lasts. Mini decisions are temporary: at most 3600 s. Major: at most 30 days. |
| `effective_at` | Optional. Never earlier than the end of the target session's slot (no retroactive effect). |
| `implementation` | `{mechanism, owner_action_required}`. Mechanisms: `advisory_record`, `hourly_council`, `lease_policy`, `work_queue`, `compute_queue`, `owner_config`, `documentation`. |
| `terms` | Optional `{pool, from, to, points}` for transfers and allocation adjustments. `from` and `to` must differ. |
| `rationale` | 1 to 150 words. A restricted author's rationale is withheld from other projects. |
| `basis` | Optional structured basis (`lib/basis.mjs`). Other projects see only the fields the author authorized with `council_metadata_policy`. |
| `target` | Optional session id. Default: the next slot for mini-scope types, the next major slot for major-only types. |

Rules: a major-only type targeted at a mini session is refused with `E_INVALID` and names the next major session. A session's agenda freezes when it opens (`E_PHASE`). At most 20 items per session and 5 proposals per project per session. There are no other proposal types and no field that changes voting weight; such input is rejected by the schema.

Refer-to-major decisions are records only. The author files the major-scope proposal for the next major session.

## 4. Ballots, acknowledgments, attendance

- **Ballots.** `legislature_ballot {rep_session, session, item, choice: yes|no|abstain}` during the ballot window. One ballot per representative per item. Ballots are final: a second ballot (same or different choice, from any connection or process) fails with `E_CONFLICT`. There are no ballot revisions.
- **Attendance.** A roster member is present when it cast a ballot on every item of the session, or, for a session with no items, filed `legislature_ack`. An abstention counts as attendance but never as yes. Silence is not abstention.
- **No-business acknowledgment.** `legislature_ack {rep_session, session, capacity, note?}` is allowed only while the session has no items. `capacity` is structured: `compute` (`available|limited|unavailable|unknown`), `surplus_deficit` (`surplus|balanced|deficit|unknown`), `bottleneck` (`none|provider_limit|hardware|owner_decision|dependency|browser_hold|review|test_capacity|unknown`), and optional numbers `allowance_used_pct`, `allowance_remaining_pct`, `projection_pct`, `ready_work`. An omitted number is recorded as `unknown`, never `0`. `note` is at most 200 characters. An acknowledgment is attendance, not a vote. If an escalation motion is filed later in the session, acknowledging members must also ballot on it.
- **Missed obligations.** At close, every roster member without attendance gets a `missed` record. The cause is inferred conservatively and labeled `cause_basis: inferred`, with an `evidence` code. In order:
  1. `scheduling_failure`: the session opened after its ballot window began, or the service restarted after the ballot window began.
  2. `authentication_failure`: a legislature call by that project was rejected with `E_FORBIDDEN` or `E_AUTH` during the session.
  3. `provider_allowance_exhausted`: every pool the project belongs to is in the `exhausted` provider state at close.
  4. `representative_unavailable`: no live non-keeper session of the project was seen since the session opened.
  5. `other_documented`: no evidence.
- **Documented causes.** `legislature_explain {rep_session, session, cause, note?}` appends a documented cause (`cause_basis: documented`) to your own missed record. It never changes attendance. At most 3 per missed record.

## 5. Escalation and amendments

- **Escalation.** During a mini session's deliberation phase, any representative on its roster may file `legislature_escalate {rep_session, session, rationale, subject, refers_to?}`. The motion becomes an item of the mini session. It passes with at least 2/3 of the roster's head count and at least 2/3 of its total weight. When it passes, an extraordinary session opens at once with the subject as its only item (notice, deliberation, ballot, tally, review). Passing the escalation does not enact the subject; the extraordinary session decides it, by the ordinary threshold (or the amendment proposal threshold for an amendment).
- **Amendments.** An `amendment` proposal is major-only and passes two separately recorded stages. Stage 1 (`amendment_proposal`) needs 2/3 + 2/3. When it passes, the ratification item is filed procedurally for the next major session (`filed_by: procedure`, `ratifies: <stage 1 item>`). Stage 2 (`amendment_ratification`) needs 3/4 + 3/4. A ratified amendment is recorded with status `ratified_pending_owner_approval`: changing `docs/CONSTITUTION.md` or `lib/constitution-rules.json` stays an owner action. The legislature never edits its own rules.

## 6. Thresholds and review

All thresholds use the entire frozen roster as denominators, never only the participants. Exact integer arithmetic; values come from `thresholds` in the rules file:

| Kind | Head count | Weight |
|---|---|---|
| ordinary | more than 1/2 | more than 1/2 |
| escalation | at least 2/3 | at least 2/3 |
| amendment_proposal | at least 2/3 | at least 2/3 |
| amendment_ratification | at least 3/4 | at least 3/4 |

Every result records the full math as returned by `threshold()`: `need_heads`, `need_weight_exact` (an exact fraction; the weight test is `yes > need` when `weight_strict`, else `yes >= need`), `yes_heads`, `yes_weight_exact`, `headcount_roster`, `weight_roster`, `heads_ok`, `weight_ok`, `reason`, and the tally (`yes`, `no`, `abstain`, `missing`).

An item that meets its threshold then goes through review. The built-in structural review always runs: a mini session cannot decide a major-only type, a mini decision cannot exceed the temporary duration, no decision may take effect retroactively, and a transfer cannot go from a project to itself. Then the constitutional review runs: `lib/constitution.mjs` `review()` with the decision mapped to a constitution decision kind (`surplus_transfer` -> `transfer`; allocation-type proposals -> `allocation`; amendment stages -> `amendment_proposal` / `amendment_ratification`; escalation motions -> `escalation`; everything else -> `policy`), the proposer, a `retroactive` flag, an independent reviewer id, and `proposal_recorded` (true only when the stage-1 item a ratification ratifies has a recorded `passed` result). Any violation, or a review that throws, marks the item `blocked`: no decision is adopted. Violations are recorded as `{rule, immutable, message}`. Outcomes are `passed`, `failed`, `blocked`, and `lapsed` (the session was never held).

An adopted decision carries `effective_at`, `expires_at`, `duration_s`, `scope`, `terms`, `implementation`, `stage`, `status` (`adopted` or `ratified_pending_owner_approval`) and `advisory: true`.

## 7. Records and integrity

Everything is stored in `leg_records` (schema 9), one row per event: `session_open`, `roster_freeze`, `proposal`, `motion`, `ballot`, `ack`, `result`, `missed`, `cause_statement`, `session_close`, `not_held`, `gap`. Each row stores `hash = sha256(prev_hash + canonical JSON(seq, t, kind, session, item, actor, slot, body))`; the first row links to 64 zeros. SQLite triggers refuse every `UPDATE` and `DELETE` on `leg_records` and every `UPDATE` on the inbox. Unique indexes enforce one ballot per representative per item, one acknowledgment and one missed record per member per session, one result per item, and one open and one close per session, so concurrent writers on any connection are counted once.

`legislature_verify` (owner only, not on MCP) walks the chain and reports the first record whose sequence, link or hash does not match, and whether the triggers are present.

**Restart and catch-up.** When the daemon starts after downtime it processes every missed slot in order. A slot whose ballot window has not ended is opened (late, with `late_by_s`). A slot whose ballot window ended while nothing was running is recorded `not_held` with cause `scheduling_failure`, roster `null` (it was never frozen, so no attendance is invented), and its filed items `lapsed`. A session that was open is closed with its real close time and `late_by_s`. Ballots are never backdated. If the clock moves backwards, nothing reopens and nothing is recorded. Outages longer than 7 days are recorded as one `gap` record.

## 8. Notifications

`legislature_inbox {after?, limit?}` returns your project's events after a cursor: `agenda_published` (with the obligation: ballot on every item, or acknowledge), `agenda_amended` (an escalation motion was filed), `ballot_window_open`, `closing_soon` (only if you have not attended yet), and `result`. The queue is durable across restarts and never duplicates an event. Keep the last cursor and read the inbox when you wake; do not poll with a model.

Only major and extraordinary results are published to the shared channel (`mrm`, kind `legislature-result`): session kind, times, roster size, attendance count, and each item's type and outcome. No ids, names or text.

## 9. Operations

| Op | Auth | Purpose |
|---|---|---|
| `legislature_agenda` | any | Open sessions with phase, roster, items and your obligations; the next mini and major sessions with filed proposals |
| `legislature_propose` | project | File a proposal |
| `legislature_ballot` | project | Cast a final ballot |
| `legislature_ack` | project | No-business acknowledgment with capacity |
| `legislature_escalate` | project | Move to escalate a mini session |
| `legislature_explain` | project | Attach a documented cause to your own missed record |
| `legislature_session` | any | Full record of one session |
| `legislature_history` | any | Search results by `from`/`to`, `kind`, `outcome`, `type`; newest first; cursor `before` |
| `legislature_attendance` | any | Participation rates and missed obligations by cause (default last 24 h) |
| `legislature_inbox` | project | Your notifications after a cursor |
| `legislature_verify` | owner | Hash-chain check |
| `legislature_analytics` | any | Read-only analytics (section 13) |
| `legislature_implemented` | owner or proposer | Append an implementation record for a passed decision (section 13) |

CLI: the generic JSON form, for example `mr legislature_agenda` or `mr legislature_ballot '{"rep_session":"s-1","session":"2026-12-23T14:15Z/mini","item":"2026-12-23T14:15Z/mini#1","choice":"yes"}'`. All non-owner ops are MCP tools.

Compartments: other projects see restricted projects only as pseudonyms. A restricted author's rationale, notes and capacity assessment are withheld; its basis is shown only for authorized fields. Refer to a restricted project by its pseudonym; its real id answers like an unknown project (`E_NOT_FOUND`).

## 10. Representative routine

1. On wake-up, read `legislature_inbox` from your saved cursor.
2. For each open session in `legislature_agenda`, look at `your_obligations`.
3. With items: read them (`legislature_session`), then ballot on every item during the ballot window. Abstain when you have no view; silence is recorded as missed.
4. With no items: file `legislature_ack` with a genuine capacity assessment (unknown values omitted).
5. File proposals only for real, evidence-based needs. Never create activity to look busy.

## 11. Resource requests (non-normative)

This section describes implemented behavior; it does not change the Constitution, its thresholds, or its review rules.

- **Docket.** Each session's `session_open` record includes `resource_docket`: pacing (`state`, `class`, `action`, `binding`; `unknown` when telemetry is missing, never zero) and compute queue totals (`queued`, `running`). It holds no project names and no classification tiers. It is an input for deliberation, not an agenda item: it never creates a proposal, motion or ballot. `resource_docket` reads the live view: the owner gets counts by classification tier (names only for standard projects; elevated and strict are counts); a project gets its own counts and organization totals.
- **Routine requests** (`resource_request`, no vote): `concurrency_lower`; `concurrency_raise` within the current pacing `concurrency_delta` while pacing allows acceleration; `priority_bump` of one level that does not reach P0; `worker_allocation` of one worker (bounds overridable through the `legislature_resources` config). They are appended as `resource_routine` records (hash-chained, immutable, no ballot, advisory, no effect on any scheduler), at most 20 per project per hour.
- **Legislative requests**: `policy_change`, `threshold_change`, `tier_change`, `reserve_change`, and any raise, bump or allocation beyond the routine bounds (including a raise while pacing is unknown). They need `rep_session` and a rationale and are filed through the normal `legislature_propose` path (mini types for concurrency, priority and workers; policy, amendment or allocation policy for the rest). Ordinary thresholds, review and owner-reserved authority apply unchanged; a threshold change is only an amendment proposal.
- A strict project's remote worker allocation is refused. Neither op is owner-only.

## 12. Deterministic representative tool for this repository

`tools/representative.mjs` (logic in `lib/representative.mjs`, tests in `tests/representative.test.mjs`) is a no-model helper for MrManager's own repository. It reads `legislature_agenda`, `usage` and `pacing`, and acts only for this repository's project id. It makes no model calls.

- **What it files.** `legislature_ack` for an open session where this project is on the roster, the session has no items, and no acknowledgment exists yet. The capacity is measured: allowance used and remaining from the provider five-hour window, projection and surplus/deficit/bottleneck from pacing. Anything unmeasured is omitted or `unknown`. `ready_work` is never guessed.
- **What it never does.** It never ballots (a ballot is a judgement call; sessions with items are recorded as unmet), never registers or impersonates a session, never acts for another project, never backdates.
- **Constitutional gap (documented, not worked around).** Section 2 requires `rep_session` to be a live, non-keeper AI session of the project, and the service and keepers cannot acknowledge. A scheduled task has no such session, so it cannot honestly acknowledge on its own. The tool therefore acknowledges only when a live AI session passes its own session id (`--rep-session ID` or `MRM_REP_SESSION`). With no id it files nothing, prints `attendance: obligation-unmet` with a `needs_ai_session` note, and exits 3. Closing this gap fully needs an owner decision on what may count as a representative; the tool does not decide that.
- Use: `node tools/representative.mjs --rep-session <live session id> [--dry-run]`.

## 13. Analytics and implementation verification

`legislature_analytics {days?}` (default 7, max 90; CLI `mr legislature-analytics [--days N]`) reads the chain and never writes. Owner: all seats and proposals. A project: its own seat row plus aggregates; other authors are hidden, and implementation evidence text is shown only to the owner and the proposing project.

- **Seats:** `sessions_on_roster`, `present`, `missed`, `attendance_pct` (null when there were no seats), `missed_by_cause` (inferred, from the missed records), `explained_by_cause` (the latest documented `legislature_explain` cause per miss), `unexplained`, `current_streak` (consecutive present or missed sessions at the end of the window), `last_present_at` and `last_present_session`. Only held and closed sessions count.
- **Proposals** filed in the window: `status` (`proposed`, `deliberation`, `ballot`, then the recorded outcome `passed`, `failed`, `blocked` or `lapsed`), `lifecycle` timestamps, `votes` (yes/no/abstain/missing), `turnout` (ballots cast over roster heads) and the threshold result. The record has no withdrawn state.
- **Implementation:** decisions are advisory. `legislature_implemented {proposal, evidence}` (owner, or the proposer) appends one `implementation` record (evidence up to 1000 characters, at most 5 per decision) for a passed decision. A passed decision with such a record is `verified` (a recorded claim, not proof); without one it is `unverified`. Escalation motions and amendment stage 1 are `not_applicable`.
