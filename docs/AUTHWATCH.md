# AuthWatch: authentication-failure monitor and circuit breaker

Module: `lib/authwatch.mjs`. Tests: `tests/authwatch.test.mjs`.

## Why
Playwright-launched Chromium (`...\ms-playwright\chromium-NNNN\...\chrome.exe`) caused repeated failed logons (Security event 4625) and account lockouts (4740). AuthWatch detects this pattern and opens a circuit breaker so the coordinator can hold browser workloads.

## Guarantees
- Read-only. Never changes Windows auth or lockout policy, never weakens browser security, never elevates, no shell (`execFile powershell.exe`, 20 s timeout, `windowsHide`, fixed script).
- Stored/exposed fields only: time, event id, status/substatus codes, logon type, image basename, whether it is under `ms-playwright`, build folder name (e.g. `chromium-1243`), and a boolean "current account". User names, SIDs, workstation names, IPs, passwords, hashes and path prefixes are dropped at normalization. Browser profile paths are SHA-256 hashed (12 hex chars) in memory only to count distinct profiles, and are never emitted.
- The breaker never closes on its own.

## Is the Security log readable? (checked on this machine)
**No.** The non-elevated user gets `Attempted to perform an unauthorized operation` on `Get-WinEvent -LogName Security -MaxEvents 1`.
Trap: the *filtered* query `Get-WinEvent -FilterHashtable @{LogName='Security';Id=4625,4740;...}` returns "No events were found" in that situation, which looks like "no failures". The probe therefore does an unfiltered read first and reports `security_log_readable: false` instead of a false all-clear.

### Fallback (active when the log is unreadable)
Process signal from `Win32_Process` snapshots of `chrome.exe` whose path contains `ms-playwright`: new top-level browser processes (no `--type=`) per minute, plus distinct `--user-data-dir` profiles. Breaker opens when launches in the last 60 s exceed `max_launch_per_min` (default 30). This is a proxy, so it only guards the launch storm, not the actual auth failures. Poll at least every 15-30 s or short-lived launches are missed.

### Full signal: owner action (not done by this tooling)
The machine owner can add the account to **Event Log Readers** (local group; sign out/in afterwards), which grants read access to the Security log without admin rights. Do this deliberately; AuthWatch does not and must not do it. Once readable, `mode` becomes `security_log` automatically.

## Breaker
States: `closed` -> `open` -> `half_open` -> `closed`.

Trip (closed or half_open -> open):
1. >= `threshold` (3) 4625 events whose process is under `ms-playwright` within `window_s` (600). In `half_open` a single such failure reopens it.
2. Any 4740 lockout for the current account while ms-playwright browsers were running (seen by a poll, or a playwright 4625) within +/-`correlate_s` (120) of the lockout.
3. Fallback only (log unreadable): launches/min > `max_launch_per_min`.

Failures from non-playwright processes never trip it.

Recovery, owner only (`auth_watch_reset`):
- `open` -> `half_open` only when `now >= tripped_at + cooldown_s` (3600), else `E_COOLDOWN`.
- `half_open` -> `closed` only after at least one clean poll since entering half_open, else `E_NOT_CLEAN`.
- Evidence older than the last reset is ignored, so history does not instantly retrip.
- `poll()` never changes `open` or `half_open` towards closed.

## API
```js
import {createAuthWatch, createHandlers, OPS_FRAGMENT, buildNotice} from './lib/authwatch.mjs'
const watch = createAuthWatch({
  probe,            // async ({since}) => {security:{readable, events}, processes}; default = PowerShell probe (Windows only)
  now,              // () => seconds
  policy,           // {threshold, window_s, cooldown_s, max_launch_per_min, correlate_s}
  onTrip,           // async ({state, reason, evidence, tripped_at, notice}) => void ; once per transition into open
  onReset,          // async ({state, from}) => void
})
await watch.poll()   // -> {events: [new sanitized events], state}
await watch.reset()  // owner op; throws E_COOLDOWN / E_NOT_CLEAN
watch.state()        // last snapshot, no probing
```
State: `{state, reason, tripped_at, evidence:{failed_logons, lockouts, launches_last_min, distinct_profiles_last_min, builds, codes}, mode, security_log_readable, cooldown_remaining_s, policy, probe_error, hook_error}`.

`onTrip.notice` is a fixed-template string that passes `lib/channel.mjs sanitize()`. Hook errors are swallowed and reported as `hook_error`; the breaker still opens.

Ops: `auth_watch` (auth any, read-only; `{poll:true}` probes first) and `auth_watch_reset` (auth owner, mutation). `createHandlers({db?, now, watch})`; `db` is unused by the handlers (breaker state lives in memory; the daemon persists and restores it, see Persistence).

## Persistence and restore
The daemon persists the breaker in `state/authwatch.json` after every poll and owner reset. The file is versioned: `{version: 1, state, reason, tripped_at, half_open_at, last_reset, restored_from, saved_at}`.

`watch.restore(saved)` loads it directly at daemon start (no synthetic event replay):
- Strict validation: known keys only, `version` must be 1 (files written before versioning have no `version` and are accepted only if they pass every other check), `state` one of `closed|open|half_open`, finite non-negative timestamps, and trip fields consistent with the state.
- Fails safe: a missing-field, malformed, corrupt (unparseable) or unknown/future-version file opens the breaker with reason `restore_invalid` and the cooldown starting now. It never yields `closed`. A file that does not exist is a first start and stays `closed`.
- Never weakens: restore only moves toward `open`. If the breaker is already stricter than the saved state it is kept, and an earlier `tripped_at` is never pushed later.
- Preserves `tripped_at` and `half_open_at`, so the cooldown is not restarted by a restart. Evidence counters are not restored; a restored `half_open` still needs a clean poll after the restart before an owner reset can close it.
- Runs no hooks. The daemon re-asserts the browser hold and writes a `auth_watch.trip` audit row (`restored: true`) for any restored non-closed state.

## Wiring (coordinator, not done here)
1. Add `OPS_FRAGMENT` to `lib/ops.mjs` (`OPS = {..., ...AUTHWATCH_OPS}`) and `createHandlers` to the handler assembly (handlers may return promises; confirm the op dispatcher awaits them).
2. Create one watch at startup with `onTrip` that (a) writes `notice` to the coordination channel as an announcement and (b) sets the browser hold (e.g. deny lease/work-queue admission for browser-tagged work).
3. Poll on a timer (15-30 s) plus on demand before admitting browser work; refuse admission while `state !== 'closed'`.
4. Record owner resets in the audit log.
