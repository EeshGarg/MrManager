# Run once in an ADMINISTRATOR PowerShell on a machine nobody logs in to. It makes the already installed federation member start at boot under
# the account that installed it (found by itself), with no administrator rights. Windows asks for that account's password once: an administrator may
# register an S4U task for ANOTHER account only with it (MS-TSCH, Task Registration Security Checks). It is typed hidden, handed to Task Scheduler and not kept by this script. Undo:
#   Unregister-ScheduledTask MrManagerFederation
# While the task exists, a member stopped with "mr fed stop" is started again within 5 minutes. To keep it stopped: Disable-ScheduledTask MrManagerFederation
# With $env:MRFED_DRY = '1' it only shows what it would do. See docs/FEDERATION.md.
$name = 'MrManagerFederation'
# Built through the COM interface: Register-ScheduledTask cannot send a password together with an S4U principal.
function New-BootDefinition($svc, $node, $arguments, $user) {
  $d = $svc.NewTask(0)
  $d.Principal.UserId = $user; $d.Principal.LogonType = 2; $d.Principal.RunLevel = 0        # 2 = S4U, 0 = no administrator rights
  $null = $d.Triggers.Create(8)                                                             # at boot
  # And a check every 5 minutes from now on: "supervise" exits at once while a member runs, and takes over when one started by hand or over SSH has ended.
  $t = $d.Triggers.Create(1); $t.StartBoundary = (Get-Date).ToString('s'); $t.Repetition.Interval = 'PT5M'
  $a = $d.Actions.Create(0); $a.Path = $node; $a.Arguments = $arguments
  $s = $d.Settings
  $s.DisallowStartIfOnBatteries = $false; $s.StopIfGoingOnBatteries = $false; $s.ExecutionTimeLimit = 'PT0S'; $s.MultipleInstances = 2
  $s.RestartCount = 999; $s.RestartInterval = 'PT1M'; $s.Priority = 5                       # 5 = normal; the default (7) runs below normal and starves behind encodes
  $d
}
$found = @(Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList' | ForEach-Object {
  $dir = $_.GetValue('ProfileImagePath'); $sid = $_.PSChildName; $mr = "$dir\AppData\Local\Programs\MrManager\federation\mr.mjs"
  $key = "$dir\AppData\Roaming\MrManager\federation.json"
  if ($sid -like 'S-1-5-21-*' -and (Test-Path -LiteralPath $mr -ErrorAction SilentlyContinue)) { [pscustomobject]@{sid = $sid; dir = $dir; mr = $mr; cfg = $key} }
})
if ($found.Count -ne 1) { Write-Host "STOPPED: expected one installed member on this machine, found $($found.Count). Is this an administrator window?" -ForegroundColor Red; return }
$m = $found[0]
$user = ([Security.Principal.SecurityIdentifier]$m.sid).Translate([Security.Principal.NTAccount]).Value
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
  $svc = New-Object -ComObject Schedule.Service; $svc.Connect()
  $d = New-BootDefinition $svc $node "--disable-warning=ExperimentalWarning `"$($m.mr)`" fed supervise" $user
  $sec = Read-Host "Password of $user (typed hidden, used once)" -AsSecureString
  if ($sec.Length -eq 0) { Write-Host 'STOPPED: no password typed. Nothing was changed.' -ForegroundColor Yellow; return }
  # 6 = create or update, 2 = S4U
  try { $null = $svc.GetFolder('\').RegisterTaskDefinition($name, $d, 6, $user, (New-Object Net.NetworkCredential('', $sec)).Password, 2, $null) } finally { $sec.Dispose() }
  $r = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction Stop
  if ("$($r.Principal.LogonType)" -ne 'S4U' -or "$($r.Principal.RunLevel)" -ne 'Limited') { throw "the task was registered as $($r.Principal.LogonType)/$($r.Principal.RunLevel), not S4U/Limited. Remove it: Unregister-ScheduledTask $name" }
  $t0 = (Get-Date).AddSeconds(-2); Start-ScheduledTask -TaskName $name -ErrorAction Stop
} catch { Write-Host "STOPPED: Windows refused the task: $($_.Exception.Message)" -ForegroundColor Red; return }
# With a member already running, the task's own copy signs a ping to it and exits with 0: that proves the logon, Node and the member key, not a real boot.
if ($before) {
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep 1; $done = (Get-ScheduledTask -TaskName $name).State -eq 'Ready'; $r = Get-ScheduledTaskInfo -TaskName $name; if ($done -and $r.LastRunTime -ge $t0) { break } }
  if ($done -and $r.LastRunTime -ge $t0 -and $r.LastTaskResult -eq 0) { Write-Host "ADDED AND TESTED: the task ran as $user and found the running member, which was not touched. The task takes over within 5 minutes when that member ends. Still to prove: the next real boot." -ForegroundColor Green }
  else { Write-Host ('ADDED, NOT PROVED: the test run did not finish cleanly. Task result: 0x{0:X}' -f $r.LastTaskResult) -ForegroundColor Yellow }
  return
}
for ($i = 0; $i -lt 30; $i++) { Start-Sleep 1; if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { Write-Host 'DONE: the member runs and will start at every boot.' -ForegroundColor Green; return } }
Write-Host ('NOT RUNNING: the task exists, but the member did not start. Task result: 0x{0:X}' -f (Get-ScheduledTaskInfo $name).LastTaskResult) -ForegroundColor Red
