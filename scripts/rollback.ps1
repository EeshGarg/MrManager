# Mr. Manager rollback (per-user, no elevation). Run from the repository checkout or the installed copy.
$ErrorActionPreference = "Stop"
& node --disable-warning=ExperimentalWarning "$PSScriptRoot\..\mr.mjs" rollback @args
exit $LASTEXITCODE
