<!-- mrmanager:reporting v={{version}} -->
# Hourly reporting

Write one report per hour of active work.

- **Location and name:** this directory, `<UTC>Z.md` where `<UTC>` is the hour start, for example `2026-12-24T18Z.md`.
- **Sections (we recommend all four, as headings):** `## Done`, `## Tests`, `## Blockers`, `## Next`. A report counts as valid with at least two of the four (headings or list items, any letter case).
- **Done:** what changed this hour, and which organization rules it followed.
- **Tests:** commands run and exact results. Failures are stated exactly; unknown is not zero.
- **Blockers:** what is stopping progress and who or what can unblock it. Write `None` if clear.
- **Next:** the next concrete steps.
- **Content rules:** report verified results only. No real names, usernames, hostnames, IP addresses, absolute paths or credentials.

Keep reports short. This file is managed by MrManager; the reports themselves are yours.
