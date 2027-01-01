# Federation: one management system on several machines

Opt-in. Nothing changes on a machine until `mr fed init`. Code: `lib/fedledger.mjs` (ledger rules), `lib/fedraft.mjs` (consensus),
`lib/fednode.mjs` (transport, executor, reports), `lib/fedjobs.mjs` (job kinds), `lib/fedfiles.mjs` (file transfer), `lib/fedreport.mjs` (hourly report),
`lib/fedview.mjs` (board and doctor), `lib/fedsync.mjs` (installed commit, `mr fed sync`), `lib/fedsign.mjs` (release signers), `lib/fedcli.mjs` (`mr fed`).

## How it works

- **Shared ledger.** Every member holds a full copy of tasks, claims, resources, directives, repository status and reports. A change
  counts only after a majority of voters stored it (Raft). The first claim in the log wins, so a task cannot be claimed twice.
- **One scheduler.** The elected leader is the global scheduler. A member cut off from the majority cannot schedule or claim.
- **Leases.** A claim carries a fence number and a 60 s lease, renewed every 20 s. The running machine measures its deadline from
  before the claim was sent and aborts the job 6 s earlier than that, so it has stopped before anyone else can receive the task.
  A machine that is frozen or asleep cannot stop its own work in time; its old fence is refused when it wakes.
- **Disconnection.** Work already leased continues until its lease deadline. `submit --local` work is pinned to its machine and needs
  no majority. Results wait in a durable outbox and are applied exactly once after reconnection.
- **CONGRESS.** Exactly one voter hosts the council and legislature. It is part of the cluster definition; `mr daemon` refuses to run on
  the other members. They reach it with `mr fed daemon <op> '<json>' --project <id>`, once its owner ran `mr fed allow <node> <project id> --root <path>`.
  The request runs with that project's own rights, its credential never leaves the CONGRESS host, and owner operations are never forwarded.
  If the link to that host is down, the command fails with `E_UNREACHABLE` and names the host.
- **Messages.** `mr fed tell <node|all> --text T [--ask]` and `mr fed inbox`. A message is information for its reader, not an order: it grants no permission.
  The receiving machine confirms delivery by itself, and `inbox` confirms reading. `--ask` means an answer is needed: a reply with `--re`, or `mr fed ack <key>`.
  An unread or unanswered message is brought up again after 3 and 9 minutes. That rewrites the same message, so there is never a second one to act on. After
  21 minutes `mr fed status` lists it under `unanswered` with the cause: machine away, delivered but unread, read but not answered, or a version without receipts.
  An AI session does not notice new messages by itself: let it run `mr fed inbox --wait 3600` in the background, which returns when one arrives, keeps
  waiting while the member restarts, and ends empty after the time given. Start it again after each return; it ends with its session, so use `--ask` when an
  answer matters. Without a scheduler a message waits in the outbox and is sent once.

## Two voters or three

| Voters | One machine is lost |
|---|---|
| 2 | Global scheduling stops until it returns. Local work continues. A survivor cannot tell "the other is off" from "the cable is out", so taking over would risk two schedulers. |
| 3 | The remaining two elect a new scheduler. Measured with three processes on one PC: 6 to 13 s in 38 of 39 runs, 23 s in one. |

## Security

- Each machine has its own Ed25519 key in the OS credential store. Only public keys are exchanged. Requests and replies are signed;
  replayed, altered or foreign-cluster messages are refused. Clocks must agree within 5 minutes.
- Only voters, and peers the owner marked `--voter`, may take part in elections or replicate the ledger. A learner can only receive it.
- A directive or message can be changed only by the machine that published it.
- Members listen on loopback only. Machines are linked by an SSH forward, which encrypts the traffic. Peer URLs that are not loopback are refused.
- A peer may act only for itself. Membership changes and cancellation come only from the local owner CLI on the current scheduler.
- L3 and L4 tasks and records are refused. MrsKnowledge is L4: its records are **not** synchronized; `knowledge_ref` holds only an L0-L2 pointer.
  Contributions the owner approved for the shared compartment are readable from every member through the daemon's `knowledge` operation (above).
- Files move only from a root whose owner listed the receiving member (`mr fed root ... --share <node>`), and only into a root of the same or higher class.
- A headless member (`init --machine-key`) stores its key with machine-scope DPAPI in a file only its account and SYSTEM may read. An administrator of that machine can read it.
- Job kinds are fixed. There is no command or script field. Tasks name a root alias; paths and file names stay on the machine.

## Limits applied before claiming

- **Time:** 24/7, unless `schedule` sets a window (then with the 5 minute stop margin).
- **Memory:** work starts while total use stays at or below 70% of RAM; priority 0-1 may go to 90%. A running job stops above 90% or below 2 GiB free.
- **CPU:** at most 90% of the logical CPUs, counting what other programs use when a job starts, so the machine stays usable. `mr fed limits --max-threads N` sets a lower
  ceiling. Windows splits more than 64 logical CPUs into processor groups and Node reports only one group; the member asks Windows for the real number.
- `limits.max_jobs` (1), `limits.max_class`, and 25 GiB free on an output volume.

There is no temperature sensor input. On a machine with a cooling restriction, set `--max-threads`: it is the only thermal protection.

## Setup

On each machine (same `--cluster`, `--voters`, `--congress` everywhere):

    mr fed init --id <this machine> --cluster <name> --voters a,b --congress a
    mr fed trust <other> <other's public key> --url http://127.0.0.1:48751
    mr fed install            # copy, start at login, start now

On the machine that can log in to the other over SSH, before `install`: `mr fed tunnel <other> <ssh target>`. It carries both directions and reconnects itself,
also when ssh is still running but the link no longer works. `status` gives the reason under `peers.<node>.down`.
`mr fed status` shows `scheduler`, `peers.<node>.connected` and `quorum`. `scheduler` is null while this member hears none, also on a learner.

**Seeing what is going on:** `mr fed board` prints a table with one row per member and per link of this machine: status, since when, version, last contact,
waiting messages and running work. `mr fed board --watch` looks every 5 s and prints a row again only when it changed, with the time. For a member, "since" is
its start while it is up and its last contact when it is not. What this machine cannot know, for example while it has no scheduler, is shown as `unknown`.
It does not list links between two other machines. Times are what this machine's clock showed at that moment: when that
clock was ahead and is set back, a time noted before stays in the future until the next contact or report.
`up` means that this machine itself was in contact with the member within the last 15 s. A member without a link here is `no direct link` while this machine hears
the scheduler (it may be up or off), otherwise `no contact`. `last heard after <time>, by the scheduler` is what the ledger proves: the scheduler received a report of that member
after that time. A member that is up reports every minute, so there the time moves on and `--watch` prints that row about once a minute; when it stands still, the
member is off or cut off, or this machine's own reports do not reach the scheduler. Version and start of a member come from its last report. For a member that is `up` they are `unknown`
while this machine has no scheduler, or when no report of that member is known from the last 3 minutes; for any other member the version is the last one reported. `holds ...` under running work names tasks still assigned to a member that is not in contact.

`mr fed doctor` checks this member and names a fix for each problem: links, scheduler, trust, voter flags, how the member was started and whether it comes back by
itself, disk, memory, clock difference (right to about a second), unread and unanswered messages. Run it on each machine: it sees settings and startup only where it
runs. Startup is checked on Windows only, and as far as the account may read it:
also whether the boot task or the entry for the sign-in starts the installed member, and not another folder or a Node that is gone. Both commands only read. The doctor sends each trusted peer a signed ping, as members do anyway.
A clock difference is a finding only when it comes from a signed reply. A member more than 5 minutes off refuses the ping without a signature: that is shown as `unknown`, with
what the answer claims, because anything on that port could have sent it. Compare the two clocks by hand.

**When an address changes (DHCP):** after two attempts that reach nobody, or another machine, the member looks on the private network that holds the known address (/24 or
smaller, and only while this machine is on it) for the SSH host key that was verified for that member, at most every 5 minutes, and connects there. The address is never the identity: the host key
must be the original one, and requests are still signed with the member key. If the search finds nothing, the configured address is tried again. The log says `peer_moved`, without the address. This needs a private IPv4 address
as the ssh target. Firewall rules and `from=` limits that name single addresses must still allow the new one.

**Updating a member:** `fed-update.ps1` needs no checkout: it downloads the branch into its own folder, puts it at the commit this machine already runs and lets
that code run `mr fed sync --apply` (below), with all its checks. Nothing of a newer commit runs before its signature is checked. Then it shows the newest message that
starts with `TASK` and opens Claude Code on it only if the owner answers `y`. The machine keeps its own limits; a job kind added by a new version runs there only after
`mr fed limits --kinds ...` allows it. The script says `UPDATED` only when the running member itself reports the commit of the release, without local changes, and
reaches the scheduler. It stops when no member is installed or running, or when the installed version cannot check signatures.
The script itself is not checked by anything, so take it only from a commit that was: from a checkout that only `sync` moves, or from the folder `update-...` of an earlier run that said `UPDATED`.
Without either, clone the repository with `git clone --no-checkout`, check the newest release tag by hand as in "The first signed release" ([HOURLY-RELEASES.md](HOURLY-RELEASES.md)), and only then
`git checkout --detach <tag>`. Never run a copy from the tip of the branch, from a web page or from a message.

**A member that ends by itself** is started again after 2 s, then 4, 8 and at most 15 s while its runs stay shorter than a minute. A longer run starts again at
2 s. Each restart is a `restarting` line in `federation.log` (`exit`, `ran_ms`, `short_runs`, `wait_ms`, `next`). During the wait `mr fed status` says when the next
start is due, and `mr fed start` does it at once; afterwards `status` shows `last_restart` until the supervisor itself is started again.

**Which code a member runs:** `mr fed install` records the commit of the checkout, and whether the installed files differ from it, in `build.json` in the installed
folder. `mr fed status` shows `commit` and `dirty`; the node record carries both to every member. `version_warning` names the members when they run different
code. An installed folder, or a copy of one, can be installed again and keeps its commit only while its files are
still exactly those that were installed; `build.json` holds a checksum of them. Without git and without that proof the commit is `null` (unknown), and so is the commit of a member installed before this was added; older members ignore the new fields.

**Updating to a release:** `node mr.mjs fed sync` in a checkout of the shared branch `rapid-fire/integration/federation` compares the checkout and the running member
with the newest release. It downloads the branch and its `fed-v*` tags but changes no file; `blocked` lists what stands in the way. With `--apply` it
fast-forwards the checkout, installs the release and starts the member; how the member starts at login or boot stays as it is.

- A release is a commit on the shared branch with a tag `fed-vX.Y.Z` on the remote that is signed with an SSH key this machine's owner allowed (see "Signed releases").
  The highest version counts. A tag with another signature, or with only a `Signed-off-by:` line, is listed under `ignored` and never installed.
  While no signer is allowed, `sync` installs nothing (`E_NO_SIGNER`).
- Refused: no allowed signer, a running member whose commit is unknown, a checkout with local changes (untracked files count, and in the installed parts also ignored files and
  files marked skip-worktree or assume-unchanged) or on another branch, a change that is not a fast-forward of the checkout or of the running commit, commits without a
  release tag, work running on this machine, a cluster without quorum, and, with three or more voters, a voter whose restart would leave the others without a majority.
- Voters are counted as this machine sees them: only those linked to it directly. Members share no list of the links between other machines. So `sync` can refuse although
  the others would keep a majority (a voter linked only to the scheduler does not count here), and it can go ahead although the others are not linked to each other and will be without a
  scheduler during the restart. Before updating a voter, look at `quorum` in `mr fed status` on the other voters too.
- One member updates at a time. The updating member holds one task of kind `member_update` in the ledger, with a 15 minute lease that ends by itself if the command is
  interrupted. `mr fed install` does not take this lock.
  Any trusted member can take the lock and keep renewing it, by a fault or on purpose. That only delays updates: it changes no member and stops no other work. The refusal names the
  task; the owner of the scheduler frees the lock there with `mr fed cancel <task>`. If that member takes it again, stop that member.
  A lock that was asked for but never taken has no lease and never ends by itself, for example when a command died between the two steps: free it the same way.
- The update counts only if the member answers within 90 s with the commit of the release and reaches the scheduler. Otherwise the previous installed version and the
  checkout are put back and the command ends with `E_ROLLED_BACK`. A new member that hangs is ended for that; no other process is. If going back fails too, it ends with `E_INTERNAL` and says what is left to do.
- If the command itself is cut off (killed, power cut), the open update stays recorded in `federation-pending.json` in the state folder. It is settled by the supervisor, within seconds if one
  runs, otherwise when one starts (sign-in, boot task), or by the next `mr fed start` or `sync --apply`. The release stays if its member runs it: once it reaches the scheduler, or when it has run for
  30 s without one, which is reported (`no_scheduler`; in `federation.log` as `update_recovery`) and can be the fault of machines that are off. If it does not run within 90 s (5 minutes under the
  supervisor) or keeps ending, the previous version and the checkout are put back. If the previous version is gone too, the record is removed and the release stays (`not_possible`).
  Until then `mr fed status` shows `pending_update` and `mr fed doctor` names it.
- An update, its settling and `mr fed install` exclude each other on one machine: `E_BUSY`. The system frees that lock when the process ends, however it ends. A manual `mr fed install` that
  succeeds also closes an open update. After `mr fed stop` nothing is settled until the next start.
- Settling does not take the update lock of the cluster: it must also work without a scheduler. So for a moment two members can be restarting, one settling and one updating. The lease of a killed
  command ends by itself after 15 minutes and usually covers that time.
- Not covered: a release so broken that not even `mr fed supervise` starts, or a cut in the moment between the two folder renames, when nothing is in the installed place. If no supervisor is
  running then, nothing starts by itself. Run `node <installed folder>.previous\mr.mjs fed start` (or `.next`, whichever holds the previous version) once. The update from 0.19.0 to the first version with
  this record is not recorded yet.
- Run it as the account that runs the member. The first version with `sync` must be installed the old way. Nothing runs `sync` or makes a release by itself.

**Signed releases:** each machine has its own list of keys that may sign a release, in `federation-signers` in its configuration folder. Only its owner changes it, on that machine:

    mr fed signer add <name> <public SSH key>        # the one line in the .pub file: ed25519 or ecdsa, also of a security key
    mr fed signer list                               # names and fingerprints; compare with ssh-keygen -lf <key>.pub on the machine that signs
    mr fed signer remove <name>                      # from now on nothing this key signed is installed here

- The list never comes from the repository, from git's own settings or from another member: a push, a changed git setting or another member's owner cannot add a signer here.
  Get the public key from its owner directly and compare the fingerprint; do not take it from a message or a file in the repository. A change applies at once, without a restart.
- Git checks the signature with `ssh-keygen` (Git 2.34 or later). The name inside the signed tag must be the name of the tag, so an old signed tag cannot return under a higher number.
  Because the signature covers the commit, a moved or replaced tag counts only if an allowed key signed that one too.
- To sign, once: `ssh-keygen -t ed25519 -f <private key file>` with a passphrase, on the machine that makes releases. The private key stays there. For each release:
  `git -c gpg.format=ssh -c user.signingKey=<private key file> tag -s fed-vX.Y.Z <commit>`. End the message with a `Signed-off-by:` line while a member still runs 0.19.0, which looks for that line and not for the signature.
- What it does not do: whoever holds an allowed key can still release bad code, and whoever controls the remote can hide a new release. `mr fed install` checks no signature: it installs the folder it is run from.
  `sync` is itself code of the checkout: let only `sync` move that checkout. After a `git pull` there, unchecked code would do the checking.

**A machine nobody logs in to:** `mr fed init ... --machine-key`, then `mr fed install --headless` from an elevated shell. It starts at boot without a stored password.
If that account has no administrator rights, use plain `mr fed install` there and then run `fed-boot.ps1` once in an administrator PowerShell. Windows asks for
the password of the member's account once and does not store it. The account also needs the right to log on as a batch job; the script reports when its test run
fails. The task starts the member at boot and checks every 5 minutes, so it also takes over from one started by hand. It refuses a member without a machine key.

**A key for the link only:** `mr fed tunnel-key --listen 48751` prints one restricted `authorized_keys` line for the other machine. Use a different
port for each pair of machines. With three voters every pair needs its own link: a link relayed through a third machine is lost with that machine.

**Adding a machine** (another computer, cloud): run `init` there with the *original* `--voters` list, exchange keys with every member (`mr fed trust
<node> <key> --voter` if it is to become a voter), then on the scheduler `mr fed member add-learner <node>` and, once it has caught up,
`mr fed member promote <node>`. Promotion is refused unless every voter is connected and accepts the new one. No redesign and no restart of the ledger.

## Jobs and reports

    mr fed root photos <folder> --class L1            mr fed root archive <folder> --class L1 --write
    mr fed submit hash_tree --root photos --shards 8 --operation <name>
    mr fed submit compress_tree --root photos --out archive --operation <name>
    mr fed submit verify_tree --root photos --manifest <hash task id>
    mr fed submit fetch_tree --from <node> --root <its shared root> --out incoming --target <this node> --limit 1000 --largest

`--limit N --largest` takes the N largest files first, for every kind. A transfer resumes after a short interruption and compares SHA-256 with the source.

Compression writes a new file, decompresses it, compares SHA-256 with the original and only then names it. Originals are never changed or
deleted and existing archives are never overwritten. While a task with `--operation` runs, its machine reports every minute
(`mr fed reports operation/<name>`). Repository status and a portfolio report are recorded hourly (`mr fed reports portfolio/hourly`).
Each member's hourly report covers the time since its previous one (`from`, `minutes`): CPU and RAM now and at peak, CPU average, free disk space per volume,
network traffic in MiB, connected peers, active and completed tasks, pending work, errors (counts, and the last five with codes only) and recovery actions.
`null` means not measured. Members on older versions store and show these reports and keep sending their own short ones. The ledger keeps the newest 240
reports of all members together: 80 hours with three members. CPU is that of the processor group Node sees; disk throughput is not measured.
An hour already reported is not reported again after a restart or when the clock is set back or forth: its counters go into the next report, and a crash loses at
most the last minute of them. A clock that ran far ahead has used up later hours too: such an hour's report is replaced once 3 hours of running time wait for one,
so the reports never pause for longer than that while the member runs. `from` and `minutes` follow the machine's clock, also while it is wrong.
Repositories are registered only if `repos: {roots, allow}` in `federation.json` lists them; others are counted, not named.

## Logs

The member writes one JSON object per line to `federation.log` in the logs folder; at a restart a file over 10 MiB is renamed to `federation.log.1`.
Every line has `at`, `node` and `event`. Three events help tell a slow link from a slow machine:

| Event | Logged when | Fields | Rate limit |
|---|---|---|---|
| `slow_request` | A consensus message or ping took over 2 s. `way: out` is the round trip of this member's request; `way: in` is how much older than usual a peer's request was when this member got to it (network or a busy member); a constant difference between the clocks does not count. | `peer`, `way`, `type` (`prevote`, `vote`, `append`, `snapshot`, `ping` or `raft`), `ms`, `outcome` (`out` only: `ok` or an error code), `suppressed` | One line per peer and direction a minute |
| `slow_commit` | A write to the member's database took over 500 ms. The member waits for it. | `op` (for example `append`, `persist`, `snapshot`), `ms`, `suppressed` | One line per operation a minute |
| `loop_lag` | The member's process was more than 1 s late for a 500 ms timer: a blocking step, or a starved or suspended process. | `ms`, and when known `last_step`, `last_step_ms`, `last_step_ago_ms`: the last synchronous step before it; `suppressed` | 5 s and more: none. Shorter: one line a minute |

`follower_lost_entries` (`level: error`; `peer`, `match`: the entries the scheduler had counted there, `last`: where its log ends now) means a
member lost entries it had confirmed, for example because its ledger was deleted or restored from an older copy. Earlier commits relied on that
confirmation, so check the ledger. It is logged each time a loss is seen, and `mr fed status` on the scheduler lists it under `alerts` until that
member process restarts. `mr fed board` and `mr fed doctor` on the scheduler show these alerts too, and its hourly report counts the event as an error.

`suppressed` counts the lines left out since the previous one. Unanswered requests with no `loop_lag` on either side point at the path between the machines.

## Known blocking steps

These still run in the member's own process and can make it answer late. `loop_lag` shows when one does:

- job file handling copies whole files synchronously (`copyFileSync` in `lib/fedjobs.mjs`);
- the hourly repository scan lists folders synchronously, and records each repository as its own commit.

## Not implemented

MrsKnowledge record sync (forbidden by its class), temperature-based throttling, and automatic transfer of jobs from the existing `compute_queue`
(docs/MRLAN.md) into this ledger: both queues exist, and `mr fed daemon` can only read and use the old one. Do not submit the same work to both.
The ledger never deletes directives, messages, repository records or report names. The scheduler refuses new ones once the ledger reaches 24 MiB (a
snapshot must fit into one 32 MiB request); trimming them needs a new ledger rule and therefore the same version on every member.
Automatic CPU use across processor groups and the headless boot task were written on Windows 11; other Windows versions are untested.
