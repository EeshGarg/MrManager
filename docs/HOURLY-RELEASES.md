# Hourly releases of the federation

How the owner and the sessions on the three machines ship one version together. The rule is section 15 of [AGENTS.md](../AGENTS.md): one new version every
hour, installed on all member machines. This page says how. It is a working agreement. The code enforces only what is marked
**checked** below; nothing makes, installs or schedules a release by itself. Details of the commands: [FEDERATION.md](FEDERATION.md).

## What goes in

- The target for one hour is 5 features and 5 quality-of-life changes, shared between the owner's requests and the sessions of the three machines.
- The target is not a quota. An item ships only when it is finished. Unfinished work waits for a later hour, and an hour without finished work ships nothing.
  That hour is reported to the owner as missed, with the reason and the next step.
  Never split, rename or invent an item to reach the number.
- Each item has one owner (a person or one machine's session) and one branch, started from the newest commit of the shared branch. Agree on both with
  `mr fed tell` before starting, so that two machines do not build the same thing.

## When an item is ready

1. It has a focused test that fails without the change, a `CHANGELOG.md` line, and documentation of what it does now.
2. Another machine than the one that wrote it has reviewed the commit that ships. A changed commit needs a new review.
3. New versions must work beside the version the other members still run, because members are updated one after another.

## Making the release

1. Merge the ready branches into one release branch and keep both sides' intent in a conflict. Leave out what is not ready and say so in the release message.
2. Set the version in `lib/paths.mjs`, `package.json` and `test.mjs`, and date the heading in `CHANGELOG.md`.
3. Run the full suite (`npm test`). A failure stops the release until it is explained and fixed.
4. After review, fast-forward the shared branch and push a tag `fed-vX.Y.Z` signed with a key that
   every member machine allows ("Signed releases" in [FEDERATION.md](FEDERATION.md)). While a member still runs 0.19.0, end its message with a `Signed-off-by:` line too.

## Installing it

Update one machine at a time, in this order: machines that are not the scheduler, then the scheduler.

1. `mr fed status`: `quorum.voters_connected` must equal the number of voters, and `scheduler` must name a member. Look on every voter: each counts
   only the voters linked to itself, and so does `sync`.
2. In a checkout of the shared branch: `node mr.mjs fed sync`, then `node mr.mjs fed sync --apply`. **Checked:** one member at a time, quorum before the
   update, the running commit and contact with the scheduler after it.
3. `mr fed status` again on another machine: all voters connected, one scheduler. Only then start with the next machine. If this is not so, stop and repair it first.
4. When all machines are done, report to the owner what shipped, what was left out, and which version each machine really runs: `commit` in `mr fed status` of that machine.

`fed-update.ps1` does step 2 on a machine without a checkout. How to get a copy that can be trusted: "Updating a member" in [FEDERATION.md](FEDERATION.md).

### The first signed release

Versions up to 0.19.0 cannot check a signature, so their owner does it once by hand on each machine. Get the public key from its owner directly.

1. Write one line `<name> namespaces="git" <public SSH key>` into a file outside the repository. In the checkout: `git fetch origin tag <tag>`, then
   `git -c gpg.ssh.allowedSignersFile=<that file> verify-tag <tag>`. Go on only if it prints `Good "git" signature for <name>`.
2. 0.19.0: `node mr.mjs fed sync` must name that tag and the commit `git rev-parse "<tag>^{commit}"` prints; then `node mr.mjs fed sync --apply`.
   Older: `git worktree add --detach <folder> <tag>` and there `node mr.mjs fed install`. That takes no update lock and checks no quorum: do the checks above by hand.
3. `node mr.mjs fed signer add <name> <public SSH key>`, and compare the fingerprint. From now on `sync` checks every release itself.

## Rolling back

Keep the previous version ready on every machine until the new one runs on all of them.

- `sync --apply` puts back the previous version and the checkout by itself when the new member does not run or does not reach the scheduler (`E_ROLLED_BACK`).
- When the fault shows later, on one machine at a time: check out the last good tag in a separate folder (`git worktree add <folder> <tag>`) and run
  `node mr.mjs fed install --keep-autostart` there. Configuration, key, limits and ledger stay. For a version before 0.19.0 the option does not exist: use
  `mr fed install`, and on a machine with a boot task check afterwards that the task is still there.
- Do not run `sync --apply` afterwards: it would install the same release again, because it always takes the highest tag. Revert the fault on the shared
  branch and release it under a higher version. Never move or reuse a tag: a checkout that already
  fetched the old tag refuses the moved one, and any other, such as a fresh clone, accepts it if it is signed, without notice.
- Tell the other machines (`mr fed tell all --text ...`) what was rolled back and why.
