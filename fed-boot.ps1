# Run once in an ADMINISTRATOR PowerShell of the account that installed the federation member. It makes that member start at boot, with no stored
# password and no administrator rights. It cannot do this for another account: Windows then asks for that account's password. Undo:
#   Unregister-ScheduledTask MrManagerFederation
# With $env:MRFED_DRY = '1' it only shows what it would do. See docs/FEDERATION.md.
$name = 'MrManagerFederation'
$found = @(Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList' | ForEach-Object {
  $dir = $_.GetValue('ProfileImagePath'); $sid = $_.PSChildName; $mr = "$dir\AppData\Local\Programs\MrManager\federation\mr.mjs"
  $key = "$dir\AppData\Roaming\MrManager\federation.json"
  if ($sid -like 'S-1-5-21-*' -and (Test-Path -LiteralPath $mr -ErrorAction SilentlyContinue)) { [pscustomobject]@{sid = $sid; dir = $dir; mr = $mr; cfg = $key} }
})
if ($found.Count -ne 1) { Write-Host "STOPPED: expected one installed member on this machine, found $($found.Count). Is this an administrator window?" -ForegroundColor Red; return }
$m = $found[0]
$user = ([Security.Principal.SecurityIdentifier]$m.sid).Translate([Security.Principal.NTAccount]).Value
if ($m.sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { Write-Host "STOPPED: the member belongs to $user, not to you. Windows refuses this task for another account without its password. Nothing was changed." -ForegroundColor Red; return }
$node = @("$env:ProgramFiles\nodejs\node.exe") + @(Get-ChildItem "$($m.dir)\AppData\Local" -Filter node.exe -Recurse -Depth 5 -ErrorAction SilentlyContinue | ForEach-Object FullName) + @(Get-Command node.exe -ErrorAction SilentlyContinue | ForEach-Object Source) |
  Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Where-Object {
    # Read the version from the file. Never run it: it can sit in a folder the fleet account may write to, and this window is an administrator's.
    $i = (Get-Item -LiteralPath $_).VersionInfo; [version]::new($i.FileMajorPart, $i.FileMinorPart, $i.FileBuildPart) -ge [version]'22.13.0'
  } | Select-Object -First 1
if (-not $node) { Write-Host 'STOPPED: no Node 22.13 or later found.' -ForegroundColor Red; return }
$port = 48750; try { $p = (Get-Content -LiteralPath $m.cfg -Raw | ConvertFrom-Json).port; if ($p) { $port = $p } } catch {}
Write-Host "machine: $env:COMPUTERNAME`naccount: $user`nnode:    $node`nmember:  $($m.mr)`nport:    $port"
# A key tied to the account's Windows login is locked until that account signs in, so a boot task could not use it. An unreadable file is a machine key: only the account and SYSTEM may open it.
$k = ''; try { $k = (Get-Content -LiteralPath "$($m.dir)\AppData\Roaming\MrManager\credentials\federation-key.secret" -Raw -ErrorAction Stop | ConvertFrom-Json).backend } catch {}
if ($k -eq 'dpapi') { Write-Host "STOPPED: on $env:COMPUTERNAME the member key opens only after $user signs in. Nothing was changed. It already starts at sign-in." -ForegroundColor Red; return }
$before = [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
if ($env:MRFED_DRY) { return }
try {
  $a = New-ScheduledTaskAction -Execute $node -Argument "--disable-warning=ExperimentalWarning `"$($m.mr)`" fed supervise"
  $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  $u = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
  Register-ScheduledTask -TaskName $name -Action $a -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $u -Settings $s -Force -ErrorAction Stop | Out-Null
  Start-ScheduledTask -TaskName $name -ErrorAction Stop
} catch { Write-Host "STOPPED: Windows refused the task: $($_.Exception.Message)" -ForegroundColor Red; return }
# With a member already running, the task's own copy exits at once, so an open port proves nothing about the task.
if ($before) { Write-Host "ADDED, NOT PROVED: a member was already running on $env:COMPUTERNAME, so the boot task has not been tested. It takes over at the next start." -ForegroundColor Yellow; return }
for ($i = 0; $i -lt 30; $i++) { Start-Sleep 1; if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { Write-Host 'DONE: the member runs and will start at every boot.' -ForegroundColor Green; return } }
Write-Host ('NOT RUNNING: the task exists, but the member did not start. Task result: 0x{0:X}' -f (Get-ScheduledTaskInfo $name).LastTaskResult) -ForegroundColor Red
