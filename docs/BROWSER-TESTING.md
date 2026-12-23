# Browser Testing Policy and Isolation Plan

Status: active during the Windows account-lockout incident (P0). Owner: MrManager coordination.

## 1. Incident policy (in force)

- Automated Chromium browser testing on Windows is **suspended** across all repositories.
- Affected launcher: Playwright-managed Chromium on Windows (`ms-playwright` browser cache).
- Tests that require a browser and cannot run on an unaffected platform are recorded as **blocked**, with the reason "browser suspended: P0 auth-lockout incident". They are never silently skipped, deleted, or marked passing.
- Do not move the same affected browser workload to another Windows worker without validating compatibility.
- Do not disable Windows account lockout, do not weaken browser security, and do not modify Windows authentication policy.
- All non-browser work continues: compilation, static analysis, unit tests, and historical processing.
- Release gates are unchanged. A release that depends on a blocked browser test stays blocked.

## 2. Preferred pattern (when browser testing resumes)

- **One browser process per worker**, launched once and reused.
- **Isolated browser contexts** per test for state isolation. Do not create a fresh browser profile or fresh browser process per test.
- Keep worker counts small. Set an explicit maximum per host and per class of machine.
- Schedule all browser jobs centrally through MrManager browser leases (lease class `browser`). No repository launches a browser outside a lease.
- Record every launch so that excessive browser creation is visible in monitoring.

## 3. Isolated execution options (ranked)

1. **Linux container or WSL distribution running official Playwright images.** Preferred for routine runs. Browser binaries and profiles stay inside the isolated environment, and the Windows authentication surface is not involved.
2. **Disposable Windows Sandbox** for verification of a Windows-specific result. Use only after option 1 has passed, and only with a fresh sandbox per verification run.
3. **Dedicated Windows worker** only after the verification procedure in section 4 passes on that worker.

Availability on the current production machine (read-only check):
- WSL 2 is installed with one distribution, currently stopped.
- No Docker or Podman CLI is installed.
- Windows Sandbox and Hyper-V state could not be read without elevation; treat them as unknown until checked from an elevated session.

## 4. Verification procedure before resuming

1. Build a disposable test environment (container or Windows Sandbox). Do not use the production machine.
2. Pin the Playwright and Chromium versions. Record the inventory: Playwright version, Chromium build, and the upstream fixed-version references for the regressions in the incident.
3. Run the browser suite with the pinned versions and the reuse-plus-context pattern. Confirm zero authentication failures in the Windows Security log for the test account.
4. Monitor authentication failures through MrManager. Any correlated authentication error opens the circuit breaker.
5. Keep the circuit breaker **closed** (no trips) for a defined soak period. Proposed default: 7 consecutive days with at least one full browser run per day and zero correlated authentication failures.
6. Only the owner lifts the hold. The lift is recorded in the incident log together with the resolution and regression-prevention measures.

## 5. Circuit breaker

- Trigger: any correlated authentication failure from a browser process, or any account lockout event.
- Action: suspend all browser leases, mark in-flight browser tests blocked, and notify the owner.
- Reset: manual only, by the owner, after section 4 is re-run.
