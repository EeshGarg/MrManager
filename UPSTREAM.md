# Upstream reuse ledger

No upstream code is incorporated as of 0.7.0. Mr. Manager has no npm dependencies.
Each repository below must have its license and dependencies audited at a pinned commit before any reuse.

Audited: 2026-12-23 UTC (default-branch HEAD at audit time; license from GitHub API `spdx_id`, manifest from raw `HEAD`; no repository was cloned or executed).

| Repository | Commit | License | Language | Candidate component | Recommendation | Reason |
|---|---|---|---|---|---|---|
| SakethSripada/Perpetual-VSCode | 48461e6fc193 | MIT | Rust | VS Code session continuity | ADOPT-IDEA | Account switch and auto-resume on limit reset is the right concept; Rust multi-crate code cannot be reused in the Node core. |
| kdenischenko/open-agent-router | 7cc3bc4caf9c | MIT | Python | provider routing | ADOPT-IDEA | Closest overlap (routing by remaining quota); Python 3.14 with FastAPI, uvicorn, mcp deps, and it must not add a second scheduler. |
| MattFlower/limitless | 67cb097b81ca | MIT | TypeScript | limit tracking | REFERENCE-ONLY | "Autonomous software factory" is a different product; Bun, Solid, Discord and WebAuthn dependencies make reuse unjustified. |
| darioblanco/pulpo | d010de4ce7c8 | Apache-2.0 (GitHub); Cargo.toml says MIT OR Apache-2.0 | Rust | agent orchestration, usage metering and budget enforcement | REFERENCE-ONLY | Useful metering/budget design; Rust with tokio, axum, sqlx; must not add a second scheduler. |
| ryoppippi/ccusage | 36ddb822f2d2 | MIT | Rust (GitHub); root is a pnpm TypeScript monorepo | transcript token accounting (input/output/cache) | ADOPT-IDEA | See note below: MIT allows copying with notice, but the parser is inside a monorepo app and the REUSE-CODE gate (small, standalone) is not verified, so reimplement from the transcript format. |
| giuliastro/token-harness | bf62399761e6 | Apache-2.0 | TypeScript | token economics | ADOPT-IDEA | Concepts are relevant; Electron, electron-builder and esbuild toolchain and a pnpm monorepo are too heavy to reuse. |
| steveyegge/beads | d021f43ba033 | MIT | Go | task and issue memory | REFERENCE-ONLY | Go with Dolt, go-mysql-server, OpenTelemetry and about 50 direct dependencies; reference the memory model only. |
| modelcontextprotocol/rust-sdk | 09329ada7aa5 | Apache-2.0 (Cargo.toml; GitHub reports NOASSERTION) | Rust | MCP for a future Rust core | REJECT (deferred) | Rust SDK is irrelevant while the Node core stays authoritative; revisit only if a migration is justified. |

Note on ccusage: its MIT license permits copying the JSONL transcript parsing logic with the copyright and license notice retained. We do not copy it now because the parser was not inspected (only the monorepo root manifest and app README were fetched) and the repository is not a small, standalone module. Mr. Manager should implement the input, output and cache token accounting from the observed Claude Code transcript fields.

Kept from the owner's private monitor: the cache file format (`~/.claude/state/usage.json`) and the invocation of the owner's
installed reader. The reader's credential-handling code is not copied into this repository.
