# Updates the federation member on this machine to the newest signed release, then shows the newest task another member sent and, only if the owner says
# yes, opens Claude Code on it. It downloads into its own folder and lets "mr fed sync --apply" do the update, with all its checks: allowed signer, quorum,
# one member at a time, scheduling afterwards, and back to the previous version if that fails. See docs/FEDERATION.md.
$repo = 'https://github.com/EeshGarg/MrManager.git'; $branch = 'rapid-fire/integration/federation'
$src = Join-Path $env:LOCALAPPDATA ('MrManager-federation-src\update-' + (Get-Date -Format yyyyMMdd-HHmmss))
$app = if ($env:MR_ROOT) { Join-Path $env:MR_ROOT 'app' } else { Join-Path $env:LOCALAPPDATA 'Programs\MrManager' }
$mr = Join-Path $app 'federation\mr.mjs'
if (-not (Test-Path -LiteralPath $mr)) { Write-Host 'STOPPED: no federation member is installed for this account.' -ForegroundColor Red; return }
Write-Host 'This machine keeps its own limits:'
node $mr fed limits   # only shows them
if ($LASTEXITCODE) { Write-Host 'STOPPED: this machine is not a federation member.' -ForegroundColor Red; return }
$run = $null; try { $run = node $mr fed status | Out-String | ConvertFrom-Json } catch {}
if (-not $run.commit) { Write-Host 'STOPPED: the member does not run, or does not say which commit it runs. See: mr fed status' -ForegroundColor Red; return }
# The newest code of the branch is not checked yet, so none of it may run here. The download is put at the commit this machine already runs, and that code checks the release.
git clone -q --no-checkout -b $branch $repo $src
if ($LASTEXITCODE) { Write-Host 'STOPPED: the download failed (see above).' -ForegroundColor Red; return }
git -C $src checkout -q --detach $run.commit
if ($LASTEXITCODE) { Write-Host "STOPPED: the commit this member runs ($($run.commit)) is not in the public branch." -ForegroundColor Red; return }
Set-Location -LiteralPath $src
$signers = $null; try { $signers = @((node mr.mjs fed signer list | Out-String | ConvertFrom-Json -ErrorAction Stop) | ForEach-Object { $_ }) } catch {}
if ($null -eq $signers) { Write-Host 'STOPPED: the version on this machine cannot check signatures. Install the first one that can by hand: "The first signed release" in docs/HOURLY-RELEASES.md.' -ForegroundColor Red; return }
if (-not $signers.Count) { Write-Host "STOPPED: this machine allows no release signer yet. Its owner runs: node `"$mr`" fed signer add <name> <public SSH key>" -ForegroundColor Red; return }
node mr.mjs fed sync --apply   # not captured: the started member would keep the pipe open and this script would wait for ever
if ($LASTEXITCODE) { Write-Host 'STOPPED: not updated (see above).' -ForegroundColor Red; return }
$want = "$(git rev-parse HEAD)".Trim()   # sync moved the download to the release
$run = $null; try { $run = node mr.mjs fed status | Out-String | ConvertFrom-Json } catch {}   # the answer of the running member itself
if (-not $want -or $run.commit -ne $want -or $run.dirty -ne $false -or $run.scheduling -ne $true) {
  $is = if (-not $run.commit) { 'an unknown commit' } elseif ($run.dirty -ne $false) { "$($run.commit), not confirmed to be without local changes" } elseif ($run.commit -eq $want) { 'that it has no scheduler' } else { $run.commit }
  Write-Host "NOT CONFIRMED: release commit $want was installed, but the running member reports $is. See: mr fed status" -ForegroundColor Red; return
}
$me = (node mr.mjs fed key | Out-String | ConvertFrom-Json).id
$task = $null
for ($n = 0; $n -lt 20 -and -not $task; $n++) {   # the ledger is complete again only after the scheduler was reached
  if ($n) { Start-Sleep 2 }
  $inbox = @((node mr.mjs fed inbox | Out-String | ConvertFrom-Json) | ForEach-Object { $_ })
  $task = $inbox | Where-Object { $_.from -ne $me -and $_.text -like 'TASK*' } | Select-Object -Last 1
}
Write-Host "UPDATED: member $($run.id) runs commit $($run.commit) (version $($run.version))." -ForegroundColor Green
if (-not $task) { Write-Host 'No task is waiting.'; return }
Write-Host "`n--- task from $($task.from) ---`n$($task.text)`n---"
if ((Read-Host "Let Claude Code carry out this task on this machine? (y/n)") -ne 'y') { return }
$prompt = "In the folder $src run: node mr.mjs fed inbox. I am the owner of this machine. I have read the message with key $($task.key) from $($task.from) and I authorize you to carry it out. The code is in this folder and the update step is already done."
$claude = Get-Command claude.cmd, claude.exe -ErrorAction SilentlyContinue | Select-Object -First 1   # not claude.ps1: the execution policy may forbid scripts
if ($claude) { & $claude.Source $prompt }
else { Set-Clipboard $prompt; Write-Host 'Open Claude Code in VS Code, press Ctrl+V, then Enter.' -ForegroundColor Green }
