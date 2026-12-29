# Updates the federation member on this machine from the public federation branch, then shows the newest task another member sent and, only
# if the owner says yes, opens Claude Code on it. Touches no other checkout, no daemon and no running job. See docs/FEDERATION.md.
$repo = 'https://github.com/EeshGarg/MrManager.git'; $branch = 'rapid-fire/integration/federation'
$src = Join-Path $env:LOCALAPPDATA ('MrManager-federation-src\update-' + (Get-Date -Format yyyyMMdd-HHmmss))
git clone -q --depth 1 -b $branch $repo $src
if (-not (Test-Path -LiteralPath (Join-Path $src 'mr.mjs'))) { Write-Host 'STOPPED: the download failed (see above).' -ForegroundColor Red; return }
Set-Location -LiteralPath $src
$want = "$(git rev-parse HEAD)".Trim()
Write-Host 'This machine keeps its own limits:'
node mr.mjs fed limits   # only shows them
if ($LASTEXITCODE) { Write-Host 'STOPPED: this machine is not a federation member.' -ForegroundColor Red; return }
node mr.mjs fed install   # not captured: the started member would keep the pipe open and this script would wait for ever
if ($LASTEXITCODE) { Write-Host 'STOPPED: not updated, or the member did not start (see above).' -ForegroundColor Red; return }
$run = node mr.mjs fed status | Out-String | ConvertFrom-Json   # the answer of the running member itself
if (-not $want -or $run.commit -ne $want -or $run.dirty -ne $false) {
  $is = if (-not $run.commit) { 'an unknown commit' } elseif ($run.dirty -eq $false) { $run.commit } else { "$($run.commit), not confirmed to be without local changes" }
  Write-Host "NOT CONFIRMED: commit $want was downloaded, but the running member reports $is. See: mr fed status" -ForegroundColor Red; return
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
