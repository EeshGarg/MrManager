# AI_OPS.md — Operating doctrine for AI sessions in MrManager

AGENTS.md is the binding directive; this file says how sessions carry out the corporation-wide DevOps Doctrine,
Version 3, effective 2026-12-30 (sanitized public edition: docs/DevOps-Doctrine-v3.md; it replaces the 2026-12-24 doctrine). Procedures (build, test, release, fleet) are in DevOps.md. Where this file and
AGENTS.md differ, AGENTS.md wins. Existing security, privacy, financial, resource-protection and release-gate rules
all remain in force; the doctrine authorizes feature expansion, not weaker gates.

## Doctrine v3 operating rules

- Precedence (doctrine section 4): law and licences, owner authority, security and classification, the doctrine,
  ratified legislature decisions, MrManager directives, repository rules, agent discretion, tool defaults.
- Version control: push at ten commits ahead; consolidate branches safely and never destroy unmerged work.
- Release cadence for MrManager: every 6 hours if needed, otherwise daily, always behind the release gates. Every
  deployment has a known rollback path recorded in the owner's report.
- Destructive deletion: confirm necessity, report it, record it for the owner and get MrManager's explicit green light.
- Resources: RAM 70% preferred, 90% hard ceiling. Offload mechanical work to machines, not tokens.
- Overnight autonomous work runs only on owner-approved machines, quietly: no questions or attention-seeking
  notifications during the owner's sleep hours. Automated testing ends two hours before the owner's bedtime.
- Owner orders reach every relevant project with acknowledgement, tracking and a completion receipt.
- Every component keeps a heartbeat: quiet when healthy, a ping to whoever is responsible when not.

## Hourly report

- Write a detailed report every hour of active work: what was done, which doctrine rules it followed, what is next.
- Reports belong in the project's `reports/` folder, kept outside this public repository. The daemon's own hourly
  self-evaluation can also be written to a configured directory: set `reports.dir` (absolute path, off by default).
- Report only verified results, with failures stated exactly (AGENTS.md section 11). No names, paths, hosts or IPs in
  anything that reaches this repository or the shared channel.

## Legislature duty

- Cooperation is required. The representative session acknowledges every legislative session and votes on every open
  proposal, so that no session goes dead for lack of votes. Votes are genuine and evidence-based (AGENTS.md section 7).
- File a proposal only for a real need. Never manufacture proposals, votes or participation.
- Welcome new member projects and offer them help. Advise other member projects on what can be shared.
- MrManager coordinates adoption of the doctrine across member projects and monitors compliance. It stays advisory and
  holds no privileged vote.

- Stay live and seated without a keeper: run `mr beat --ttl 900` at the start of work and during real work (declare only time you are genuinely working; a TTL is a claim, not proof, so do not use a long TTL to stay seated while idle). It registers the session if needed and prints the session id to use as `rep_session`. A heartbeat is a cheap local call, never a model call and never a stand-in for work (docs/LEGISLATURE.md 2a).
- Wrap heavy builds and tests in a lease so the dashboard and other sessions can see them: `mr lease-run --priority 3 --mem-mib 2048 --purpose "unit tests" -- npm.cmd test` (docs/LEASES.md). It never bypasses the memory reserve.

## Org propagation

- Organization requirements reach every eligible project through a versioned manifest (`org/`): `mr org-reconcile` reports drift,`--apply` makes safe repairs, `mr reconcile-ack` records adoption. Distributed, acknowledged and verified-by-behavior are distinct. See docs/ORG-PROPAGATION.md.

## Adversarial tester role

A responsibility taken on when there is work for it. Its job is to break everything in order to find fault lines
before users do: hostile input, concurrency, crash recovery, boundary and authorization cases, install and uninstall.
It never sabotages: it works on isolated worktrees and sandboxes, reports findings with a reproduction, and the fix
lands with a regression test. It does not weaken or delete tests.

## Efficiency engineer role

- Dev machines: reduce RAM hard; CPU is scarce, so avoid running the full suite on a memory-pressed machine and offload
  it (DevOps.md). Combine duplicate test runs into shared harnesses.
- Shared fix-it tools live in a `fixmachine` project folder, outside this repository.
- Use multithreading where measurement shows a gain. Vet it, record the speedup, and share it in the channel.
- Memory compression is adaptive and never costs speed. Compress or delete regenerable data to save disk, only after
  history is preserved (AGENTS.md section 7, Storage optimization).
- Keep the folder layout sane: `projects/<project>` and `projects/<project>` data only.

## Alternative architectures and archives

- Try alternatives on isolated branches with reproducible benchmarks; let measurement decide. Archive losers to GitHub.
- Archive unneeded material off local disk only after verifying the archive and that it restores. Private material goes
  only to private repositories, never to this public one.
- Competitor research stays in a `competitors/` directory outside public repositories. Learn from public practice,
  papers and expired patents; respect licenses.

## Linux verification and benchmarks

- Native Linux support is verified, never assumed: a claim needs a real run on a Linux host (`mr fleet-run` on a Linux
  worker or equivalent) with the result recorded. Until then call it unverified.
- Benchmarks are reproducible: fixed inputs or seed (`MR_PROP_SEED`), same machine class, command and numbers recorded,
  no comparison across differing load.
- Make capabilities MCP/API-accessible only where safe (AGENTS.md section 2: no shell, filesystem, credential or owner
  operations).

## Judgement

Routine engineering and trusted development installs need no permission. Escalate consequential, destructive or
security decisions. Pay down architectural debt aggressively, in measured, tested steps.
