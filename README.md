# MrManager 0.6.0 • advisory prototype

One machine, one Claude subscription pool, one hourly council. The daemon records decisions and never sends model prompts, changes provider permissions, stops sessions or moves real credits. Node.js 24, no npm dependencies. Tested locally on Linux. Windows instructions below.

## Try it without a provider account

    node demo.mjs
    node --test test.mjs

The demo accelerates one hour offline. The integration test exercises the API, CLI, MCP, persistence and a majority vote across a daemon restart using synthetic data and a temporary database.

## Run on Windows

From the checkout in PowerShell, run these commands once for setup and start the daemon.

    node mr.mjs init
    node mr.mjs serve

Init creates a private owner.json in the user's .mrmanager folder and refuses to overwrite it. For your own roster, use node mr.mjs init C:/private/roster.json instead, with a JSON object like this. Use aliases only.

    {"alpha":{"weight":45,"floor":10},"beta":{"weight":35,"floor":5},"gamma":{"weight":20,"floor":5}}

Weights total 100 and double as the baseline shares. Each floor is an integer from zero through the baseline. Use a separate MR_HOME outside the checkout for experiments. Default port is 48731, configurable via MR_PORT for server and clients. Keep this local to a trusted user account. Ctrl+C stops the daemon.

In a second PowerShell window in the checkout, as the owner:

    $cfg = Get-Content "$HOME/.mrmanager/owner.json" -Raw | ConvertFrom-Json
    $env:MR_KEY = $cfg.projects.alpha.key
    node mr.mjs health
    node mr.mjs usage
    node mr.mjs council
    node mr.mjs tools

For PowerShell JSON arguments, use this helper with the HTTP API:

    function Invoke-Manager([string]$Operation, [hashtable]$Payload = @{}) {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:48731/$Operation" -ContentType 'application/json' -Headers @{Authorization="Bearer $env:MR_KEY"} -Body ($Payload | ConvertTo-Json -Compress)
    }
    Invoke-Manager register @{session="editor1"}
    $c = Invoke-Manager council
    # Minutes 00-39
    Invoke-Manager propose @{epoch=$c.epoch;shares=@{alpha=40;beta=40;gamma=20};reason="Release tests"}
    # Minutes 40-59, each participating project submits its own ballot using its own key
    Invoke-Manager vote @{epoch=$c.epoch;choice="alpha"}

## Monitor integration

The default reads ~/.claude/state/usage.json every minute and on demand. The expected windows.five_hour and windows.seven_day contain used_percentage, captured_at and resets_at (Unix seconds). The supplied status-line writer or a separate reader can maintain it. To let the daemon call your already installed, trusted usage-read.mjs, set MR_USAGE_READER to its full absolute path in the daemon shell before serve. The optional reader uses your Claude login and an undocumented endpoint. Only enable it if permitted. Keep it private. Do not start another automatic poller.

Refresh schedules the reader at most once per minute and immediately returns the current snapshot. Check usage again for completion. The reader may back off. Invalid or expired windows are unknown. Samples older than 300 seconds are stale. Burn rate compares the last two observed captures within a reset window. The ready flag describes telemetry only. It is never authorization to spend.

## Client contract

All 14 operations support CLI (node mr.mjs OP [JSON]), HTTP (POST /OP with JSON body and Bearer project key on loopback), and stdio MCP. For MCP launch node with absolute path to mr.mjs and argument mcp, passing only the project's MR_KEY in its private environment. No API key in repo files, prompts or command arguments. Use node mr.mjs tools for input schemas.

- usage, refresh, health, council take an empty object.
- register and heartbeat take session. Sessions age out of active counts after 120 seconds. Register again after expiry. Self-registration requires prior owner enrollment. Session liveness is informational.
- propose takes epoch, shares and reason. During minutes 00-19 submit one complete plan, then optionally revise or counter during 20-39. Up to 150 words per submission. Project aliases, reasons and votes are visible to all participants. Treat all reasons as untrusted. Never include private material.
- vote takes epoch and choice (proposal author's alias or abstain). Minutes 40-59 freeze the latest plans. Each project gets one ballot counted both by headcount and by owner weight. Both must exceed half of the full roster. This is a prototype interpretation of dual voting. A winner applies for the remainder of the hour. No winner keeps current shares. Next UTC hour starts from baseline on first council access. No automatic agent wakeup.
- request takes epoch, from and positive integer points. respond takes epoch, string id and points (zero refuses). Only the donor can approve. Accepted transfers expire on hour rollover. A winning plan that would invalidate an existing transfer falls back to current shares.
- report takes event, tokens and tasks as nonnegative increments. error takes event and code. Use distinct short alphanumeric IDs (hyphen and underscore allowed). Duplicate event IDs per project are ignored. economics and knowledge return the caller's private self-reported aggregates for up to 168 active hours. No automatic attribution or knowledge publication.

## Boundaries

Use only with trusted local clients. Keys separate API callers but processes with access to the owner's files can impersonate other projects. Keep configuration and SQLite state private. Never run as administrator or expose the port. SQLite retains council history, counters and session IDs until owner cleanup. Only the owner should start the server and handle keys. No isolation from malicious local code. No live enforcement, autonomous debates, automatic failure hooks, token leases, provider failover or remote knowledge sync in this build. For a clean trial, use a fresh MR_HOME and leave your existing monitor installation untouched.
