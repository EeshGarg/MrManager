# Mail worker

`mr mail` drafts replies to new, labelled Gmail mail. It is opt-in, off until `mr mail on`, and separate from the daemon, which still
never sends model prompts. **It cannot send mail.** The owner approves a reply by pressing Send in Gmail.

## What one check does

1. Searches the configured labels through the owner's local Gmail MCP server. No mail means no Claude run.
2. Starts one `claude -p --restricted` per email (at most three per check) with read-only file tools in one project folder: no shell,
   edits, web, MCP servers or Gmail. The email is marked as untrusted. Files that usually hold secrets are denied.
3. Saves the answer as a draft in the same conversation and opens an entry in `mr decisions`. The entry closes itself once the
   draft was sent or deleted. A possible bug gets its own entry: text from a stranger never queues work for an AI session.

Allowed Gmail calls are fixed in `lib/mailgmail.mjs`: search, read one message, create a draft, list drafts.

## Controls

| Go | Brake |
|---|---|
| `mr mail on` | `mr mail stop`: now, ends a running Claude within about a second |
| `mr mail run`: check now | `mr mail off`: nothing new starts or is saved |
| `mr mail run --dry`: show one result, save no draft (it counts toward the daily limit) | `mr mail pause 2h`, `mr mail resume` |
| `mr mail retry REF` | `mr mail skip REF` |
| `mr mail limit N`: Claude runs per day, 0-100, default 20 | `mr mail lane NAME off` (or `on`) |

`mr mail status`, `mr mail show REF` and `mr mail log` show what happened. A brake pulled while Claude is thinking also keeps that draft
from being saved; the email waits. The worker switches itself off after 3 Claude failures in a row, or when 12 checks in a
row cannot search Gmail, and records why. An email that fails twice, or that Gmail cannot return four times, is left for the owner. `mr mail on` clears an automatic stop.

`mr mail schedule --apply` adds a Windows scheduled task that checks every 15 minutes while the owner is signed in.
`mr mail unschedule` removes it.

## Configuration

`<data>/mail/config.json` (private, never in the repository):

    {"account": "company@example.com", "server": "gmail", "model": "sonnet", "timeout_s": 300,
     "lanes": {
       "sales":   {"kind": "direct", "label": "Sales", "project_root": "C:\\full\\path", "instructions": "..."},
       "support": {"kind": "note", "label": "Support", "project_root": "C:\\full\\path", "instructions": "...",
                   "note_from": "support@reply.example.com", "note_subject": "[needs reply]", "reply_from": "support@example.com"}}}

- `server` is the name of a user-scope MCP server in `~/.claude.json`. Its sign-in is never read by this program.
- `direct` answers the labelled email. `note` reads a support bot's note and answers the email named in its `In-Reply-To`; the
  Message-ID and the `Sender:` line must both match or nothing is drafted.
- `reply_from` is optional and must be a "Send mail as" address in Gmail.

## Data kept

In `<data>/mail`: `control.json`, `state.json` and `mail.log` hold ids, lanes, categories and results, never email text. Notices wait in
`state.json` while the daemon is down. `notes/` holds
Claude's summary and draft with the sender and subject for 30 days, for `mr mail show`.
