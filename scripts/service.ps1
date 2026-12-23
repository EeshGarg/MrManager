# Start, stop or restart the per-user daemon (single instance).
param([ValidateSet("start","stop","restart","status")][string]$Action = "start")
& node --disable-warning=ExperimentalWarning "$PSScriptRoot\..\mr.mjs" daemon $Action
exit $LASTEXITCODE
