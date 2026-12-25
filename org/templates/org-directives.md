These organization directives are managed by MrManager (`reconcile`). Edit only outside this block; the block is rewritten when the doctrine version changes.

- **Hourly reporting:** write a report every hour of active work to `reports/<UTC>Z.md` (for example `2026-12-24T18Z.md`) with the sections Done, Tests, Blockers and Next. Format: `reports/REPORTING.md`. Report only verified results; state failures exactly.
- **Legislature participation:** acknowledge every legislative session and vote on every open proposal, with genuine evidence-based votes. Never manufacture proposals, votes or participation.
- **Rapid Fire:** keep development moving; while tests run, take independent ready work. Verify before claiming done.
- **Leases and offload:** take an execution lease before heavy local work and release it after. Offload full test suites to an always-on worker when the local machine is busy.
- **RAM rules:** RAM is scarce. Do not run a full suite on a memory-pressed machine; run single files locally and offload the rest.
- **Privacy:** never commit local data, real project names, usernames, hostnames, IP addresses or credentials. Scan the staged diff before every commit.
- **Linux verification:** never claim Linux support without a recorded real run on a Linux host.
- **Measured claims:** every speedup, capacity or support claim needs a recorded measurement (command, inputs, numbers). Unknown is never reported as zero.
- **Testing dependencies:** keep `.mrm/testdeps.json` accurate (runtimes, tools, test command, OS support).
