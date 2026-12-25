# Owner decisions and briefings

## Decision queue
A project with a live AI session asks the owner with `decision_request` (`mr decision_request '{"title":"...","options":["a","b"],"urgency":"high","blocks":["work item"]}'`). The owner reviews with `mr decisions` and answers with `mr decide ID --option N --note "..."`. The requester reads the outcome with `decision_list` (its own rows only; resolved rows carry the chosen option and note). Open rows past `expires_at` read as `expired`. Decisions are bookkeeping: resolving one never starts, spends or unblocks anything by itself.

## Briefings
The daemon writes `briefing-morning-<UTC>.md` (07:30 local) and `briefing-evening-<UTC>.md` (21:00 local) into the absolute `reports.dir`. Config (all optional): `briefings: {enabled, morning: "HH:MM", evening: "HH:MM", tz: "IANA zone"}`; default on only when `reports.dir` is set. Written files pass the public compartment viewer, like the hourly report; `mr briefing --now` (owner) prints an unscrubbed copy. No model calls; unknown values read "unavailable", never zero; forecasts are labelled estimates. "Event coverage" counts hours with at least one self-reported event, because hourly reports themselves are not stored in the database.
