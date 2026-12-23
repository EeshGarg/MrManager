# Upstream reuse ledger

No upstream code is incorporated as of 0.7.0. Mr. Manager has no npm dependencies.
Each repository below must have its license and dependencies audited at a pinned commit before any reuse.

| Repository | Commit | License | Candidate component | Status | Reason |
|---|---|---|---|---|---|
| SakethSripada/Perpetual-VSCode | - | not yet audited | VS Code session continuity | pending | |
| kdenischenko/open-agent-router | - | not yet audited | provider routing | pending | must not add a second scheduler |
| MattFlower/limitless | - | not yet audited | limit tracking | pending | |
| darioblanco/pulpo | - | not yet audited | agent orchestration | pending | must not add a second scheduler |
| ryoppippi/ccusage | - | not yet audited | transcript token accounting (input/output/cache) | pending, high value for 0.11 | |
| giuliastro/token-harness | - | not yet audited | token economics | pending | |
| steveyegge/beads | - | not yet audited | task and issue memory | pending | |
| modelcontextprotocol/rust-sdk | - | not yet audited | MCP for a future Rust core | deferred | Node core stays authoritative until a migration is justified |

Kept from the owner's private monitor: the cache file format (`~/.claude/state/usage.json`) and the invocation of the owner's
installed reader. The reader's credential-handling code is not copied into this repository.
