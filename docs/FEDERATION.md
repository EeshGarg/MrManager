# Federation: one management system on several machines

Opt-in. Nothing changes on a machine until `mr fed init`. Code: `lib/fedledger.mjs` (ledger rules), `lib/fedraft.mjs` (consensus),
`lib/fednode.mjs` (transport, executor, reports), `lib/fedjobs.mjs` (job kinds), `lib/fedcli.mjs` (`mr fed`).

## How it works

- **Shared ledger.** Every member holds a full copy of tasks, claims, resources, directives, repository status and reports. A change
  counts only after a majority of voters stored it (Raft). The first claim in the log wins, so a task cannot be claimed twice.
- **One scheduler.** The elected leader is the global scheduler. A member cut off from the majority cannot schedule or claim.
- **Leases.** A claim carries a fence number and a 60 s lease, renewed every 20 s. The running machine measures its deadline from
  before the claim was sent and aborts the job at that point, so it stops before anyone else can receive the task. An old fence is refused.
- **Disconnection.** Work already leased continues until its lease deadline. `submit --local` work is pinned to its machine and needs
  no majority. Results wait in a durable outbox and are applied exactly once after reconnection.
- **CONGRESS.** Exactly one voter hosts the council and legislature. It is part of the cluster definition; `mr daemon` refuses to run on
  the other members. Forwarding council business from other members is not implemented.

## Two voters or three

| Voters | One machine is lost |
|---|---|
| 2 | Global scheduling stops until it returns. Local work continues. A survivor cannot tell "the other is off" from "the cable is out", so taking over would risk two schedulers. |
| 3 | The remaining two elect a new scheduler in about 6 to 13 s. |

## Security

- Each machine has its own Ed25519 key in the OS credential store. Only public keys are exchanged. Requests and replies are signed;
  replayed, altered or foreign-cluster messages are refused. Clocks must agree within 5 minutes.
- Members listen on loopback only. Machines are linked by an SSH forward, which encrypts the traffic. Peer URLs that are not loopback are refused.
- A peer may act only for itself. Membership changes and cancellation come only from the local owner CLI on the current scheduler.
- L3 and L4 tasks and records are refused. MrsKnowledge is L4: its records are **not** synchronized; `knowledge_ref` holds only an L0-L2 pointer.
- Job kinds are fixed. There is no command or script field. Tasks name a root alias; paths and file names stay on the machine.

## Limits applied before claiming

Work window (`schedule`, default from docs/MRLAN.md, with the 5 minute stop margin), free memory above max(2 GiB, 10% of RAM), at most
half of the visible CPUs and `limits.max_threads` (24), `limits.max_jobs` (1), `limits.max_class`, and 25 GiB free on an output volume.
There is no temperature sensor input: the CPU cap is the thermal protection. A running job stops when the window closes or free memory drops below 2 GiB.

## Setup

On each machine (same `--cluster`, `--voters`, `--congress` everywhere):

    mr fed init --id <this machine> --cluster <name> --voters a,b --congress a
    mr fed trust <other> <other's public key> --url http://127.0.0.1:48751
    mr fed install            # copy, start at login, start now

On the machine that can log in to the other over SSH, before `install`: `mr fed tunnel <other> <ssh target>`. It carries both directions and reconnects itself.
`mr fed status` shows `scheduler`, `peers.<node>.connected` and `quorum`.

**Adding a machine** (Bessie, cloud, others): run `init` there with the *original* `--voters` list, exchange keys with every member, then on
the scheduler `mr fed member add-learner <node>` and, once it has caught up, `mr fed member promote <node>`. No redesign and no restart of the ledger.

## Jobs and reports

    mr fed root photos <folder> --class L1            mr fed root archive <folder> --class L1 --write
    mr fed submit hash_tree --root photos --shards 8 --operation <name>
    mr fed submit compress_tree --root photos --out archive --operation <name>
    mr fed submit verify_tree --root photos --manifest <hash task id>

Compression writes a new file, decompresses it, compares SHA-256 with the original and only then names it. Originals are never changed or
deleted and existing archives are never overwritten. While a task with `--operation` runs, its machine reports every minute
(`mr fed reports operation/<name>`). Repository status and a portfolio report are recorded hourly (`mr fed reports portfolio/hourly`).
Repositories are registered only if `repos: {roots, allow}` in `federation.json` lists them; others are counted, not named.

## Not implemented

Forwarding council business, MrsKnowledge record sync, moving file contents between machines (each machine works on its own roots),
temperature-based throttling, and feeding the existing `compute_queue` (docs/MRLAN.md) into this ledger.
