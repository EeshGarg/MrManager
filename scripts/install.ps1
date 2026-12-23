# Mr. Manager install (per-user, no elevation). Run from the repository checkout or the installed copy.
$ErrorActionPreference = "Stop"
& node --disable-warning=ExperimentalWarning "$PSScriptRoot\..\mr.mjs" install @args
exit $LASTEXITCODE
