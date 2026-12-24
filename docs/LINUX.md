# Native Linux support

**Status: verified on real Linux (0.16.9).** Every step of "Verifying on a real Linux host" passed on GitHub-hosted
Ubuntu 24.04 runners, x86_64 and ARM64 (workflow `.github/workflows/linux.yml`, run 51561238575, 2026-12-24): the Linux
tests, the full suite, a real `secret-tool` store/lookup/clear under GNOME Keyring, `mr install` into a throwaway HOME
with the daemon started and `mr verify` clean, and the refusal path with no Secret Service (no plaintext written).
Other distributions and desktop sessions are not yet verified; CI re-runs on every push to `main` and `release/**`.

## What changed

| Area | Linux behaviour | Code |
|---|---|---|
| Directories | XDG base dirs. `$XDG_DATA_HOME` (app, operational data), `$XDG_CONFIG_HOME` (config, credential records), `$XDG_STATE_HOME` (daemon state, logs, discovery), `$XDG_CACHE_HOME` (cache). Empty or relative values are ignored, then the standard fallbacks `~/.local/share`, `~/.config`, `~/.local/state`, `~/.cache` apply. Operational data defaults to `$XDG_DATA_HOME/mrmanager/data`, not a Desktop folder. | `lib/xdg.mjs`, `lib/paths.mjs` |
| Secrets | `secret-tool` (libsecret). The secret goes over stdin, never argv; the file in `credentials/` holds only a backend marker. **No credential store means the write is refused** with `E_NO_CREDENTIAL_STORE`. There is no plaintext fallback, and the `file` backend is sandbox-only on every platform. | `lib/secrets.mjs` |
| Memory | `MemAvailable` from `/proc/meminfo` (fallback `MemFree+Buffers+Cached`), then `os.totalmem/freemem` if unreadable. | `lib/linuxprobe.mjs`, `lib/hardware.mjs` |
| Power | `/sys/class/power_supply` (Battery status and capacity, Mains online). No battery is AC. No PowerShell. | `lib/linuxprobe.mjs` |
| CPU, disk | `os.cpus()` and `fs.statfs` (already portable). | `lib/hardware.mjs`, `lib/mrlan.mjs` |
| Install | `mr install` writes `mr` and `mrmanager` POSIX shims to `~/.local/bin` (you must have it on `PATH`). The `.cmd` and `.ps1` shims are Windows-only. | `lib/posixinstall.mjs`, `lib/installer.mjs` |
| Autostart | A systemd user unit `mrmanager.service` is **generated, never enabled**: `systemctl --user daemon-reload && systemctl --user enable --now mrmanager.service`. `mr keeper autostart --root <repo> --apply` generates a per-repository keeper unit the same way. | `lib/posixinstall.mjs`, `mr.mjs` |

Windows behaviour is unchanged (DPAPI, registry Run key, `%LOCALAPPDATA%`, `.cmd` shims). `tests/hardware.test.mjs`
had one assertion that `linux` reports unknown power; it now uses `darwin`, since Linux reads sysfs.

## Requirements on the host

Node >= 22.13 (24 recommended) with `node:sqlite`, `git`, and for secrets: `secret-tool` (Debian/Ubuntu `libsecret-tools`,
Fedora `libsecret`) plus a running Secret Service (GNOME Keyring or KeePassXC) in a session with a D-Bus session bus.
A headless server has no keyring: `mr install` will fail at credential creation with a clear error rather than store
tokens in plaintext. Provide a Secret Service (for example `gnome-keyring-daemon` under `dbus-run-session`) or run only
in sandboxes (`MR_ROOT`).

## Audit of Windows-specific dependencies

Line numbers are for release/v0.15 before this branch. Status: **fixed** here, **remaining** (Windows-only by design or not yet ported).

| Dependency | Where | Status |
|---|---|---|
| DPAPI secret storage via powershell.exe | `lib/secrets.mjs:9-14,20-21,29,40` | **Blocker, fixed** (secret-tool; non-Windows previously fell through to a plaintext `file` backend) |
| Plaintext `file` backend allowed on any non-Windows host | `lib/secrets.mjs:20-22` | **Blocker, fixed** (sandbox-only everywhere) |
| Desktop known folder via PowerShell for the data directory | `lib/paths.mjs:13-18,38` | **Fixed** on Linux (XDG data). Windows unchanged |
| `%LOCALAPPDATA%` / `%APPDATA%` layout | `lib/paths.mjs:25-28` | Windows branch unchanged; Linux branch now has cache and data |
| Battery probe via `Get-CimInstance` | `lib/hardware.mjs:9,19,43` | **Fixed** (sysfs on Linux) |
| `/proc`-less memory | `lib/hardware.mjs:69` | **Fixed** (`MemAvailable`) |
| `.cmd` / `.ps1` shims, HKCU `Path` edit | `lib/installer.mjs:51-53,58-70` | **Fixed** (POSIX shim in `~/.local/bin`; Windows files written only on Windows) |
| HKCU Run autostart via `reg.exe`, conhost headless | `lib/installer.mjs:13,72-82` | **Fixed** (generated systemd user unit) |
| Keeper autostart (`reg.exe`) | `mr.mjs:71-76`, `lib/keeper.mjs:153-163` | **Fixed** (keeper unit). `autostartEntry` remains the Windows form |
| `verify` expects `.cmd` shims, lowercases paths | `lib/installer.mjs:178,204` | **Fixed** (platform-aware, case-sensitive on Linux) |
| `symlinkSync(..., 'junction')` | `lib/installer.mjs:41` | Not a problem: the type argument is ignored on POSIX, a normal symlink results |
| Event-log and Playwright process probe (`Get-CimInstance`, Security log) | `lib/authwatch.mjs:207-244` | Remaining: already returns an empty probe on non-Windows (`authwatch.mjs:231`); no Linux equivalent yet |
| Per-user tool provisioning (zip into `%LOCALAPPDATA%`) | `lib/provision.mjs:35,46,164` | Remaining: refuses non-Windows targets by design (`provision.mjs:35`) |
| Legacy keeper detection and MrLAN fleet/result paths under `%LOCALAPPDATA%` | `lib/keeper.mjs:93`, `lib/exectelemetry.mjs:152`, `lib/fleetmonitor.mjs:155` | Remaining: return null/empty on Linux (degrade, do not crash). MrLAN is a Windows tool |
| `.cmd` execution through cmd.exe | `lib/localrun.mjs:43-52` | Not applicable: guarded by `platform === 'win32'`; Linux spawns directly |
| Windows-vs-POSIX path heuristic for remote workers | `lib/mrlan.mjs:161`, `lib/daemon.mjs:565` | Remaining: correct for mixed fleets, no change needed |
| Case-insensitive identity and hashing | `lib/identity.mjs:14` (platform-aware, fine); `lib/keeper.mjs:157` lowercases and rewrites `/` to `\` before hashing the keeper name | Remaining: only affects the Windows registry value name; the Linux unit name uses `keeperUnitName` (case-sensitive) |
| Signals | `lib/daemon.mjs:1204`, `mr.mjs` keeper run: `SIGINT`, `SIGTERM`, `SIGBREAK`; `lib/client.mjs:97` `process.kill(pid)` | OK: `process.kill` sends SIGTERM on POSIX, the daemon handles it, `SIGBREAK` never fires. `taskkill` is not used anywhere |
| Named pipes | none found | The daemon uses loopback HTTP |
| `scripts/*.ps1` (install, upgrade, verify, service, ...) | `scripts/` | Remaining: Windows-only wrappers. On Linux run `node mr.mjs install` directly (the wrappers only forward to it) |
| Docs and discovery text mention DPAPI/`mr.cmd` | `lib/config.mjs:86-93`, `README.md:14-16` | Remaining: wording is Windows-centric; behaviour is correct |
| Tests that assume Windows | `tests/install-edge-paths.test.mjs`, `tests/port-fallback.test.mjs:147`, `tests/council-adversarial.test.mjs:272` | Already guarded (`win` / skip); not yet executed on Linux |

## Verifying on a real Linux host

```sh
node --version                        # >= 22.13
git clone <repo> mrmanager && cd mrmanager && git checkout feat/linux-native
# 1. new Linux tests (no keyring needed)
node --disable-warning=ExperimentalWarning --test tests/linux-native.test.mjs tests/hardware.test.mjs
# 2. full suite
npm test
# 3. real credential store (needs libsecret-tools and a Secret Service session)
printf x | secret-tool store --label=probe service mrmanager-probe name t \
  && secret-tool lookup service mrmanager-probe name t && secret-tool clear service mrmanager-probe name t   # inside a session with an unlocked Secret Service
# 4. install into a throwaway HOME so nothing real is touched
export HOME=$(mktemp -d); node mr.mjs install --no-start --no-autostart
node mr.mjs verify; ls ~/.local/bin ~/.config/mrmanager/credentials
# 5. refusal path: no secret-tool or no session must fail, never write plaintext
env -i HOME=$(mktemp -d) PATH=/usr/bin:/bin node mr.mjs install --no-start --no-autostart; echo "exit=$?"
grep -r "value" ~/.config/mrmanager/credentials || echo "no plaintext secrets"
```

Report each step's result before changing the status banner above.
