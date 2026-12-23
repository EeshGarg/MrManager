# Constitution of Usha Corporation (draft)

Ratification status: **draft_pending_owner_approval**. Rules version: **0.1.0-draft**.

Machine-readable rules: [`lib/constitution-rules.json`](../lib/constitution-rules.json). Reference implementation:
[`lib/constitution.mjs`](../lib/constitution.mjs). Foundational reference text:
[`docs/constitution/US-CONSTITUTION.md`](constitution/US-CONSTITUTION.md) (verbatim, National Archives).
Where this document and the rules file disagree, that is a defect: the tests fail and neither is applied until the
discrepancy is resolved through Article XIII (amendment) or, while this is a draft, by the owner.

## Preamble

We, the member repositories, their representatives and the services of Usha Corporation, a private engineering
organization, adopt this Constitution to allocate shared engineering resources fairly, to decide openly, to protect
confidential work, to keep every authority limited and accountable, and to keep productive engineering running.

## Article I. Foundational authority

1.1 Order of authority, highest first:
  1. applicable law, provider agreements and binding security requirements;
  2. the principles of the United States Constitution and its ratified amendments, as adapted in the Interpretation
     notes appendix;
  3. this Constitution;
  4. legislation passed under this Constitution;
  5. operational policy (AGENTS.md, DevOps.md, project instructions).

1.2 A lower source that conflicts with a higher one is void to the extent of the conflict. Nothing here claims
governmental authority. U.S. constitutional provisions are a source of principles for internal governance; they do
not by their own force bind software agents, and this Constitution does not pretend that they do.

1.3 All authority under this Constitution is delegated by the owner and is limited to what is written. Power not
granted here is retained by the owner (Article XV).

1.4 Existing operational requirements (the cadence, mandatory representation, records, compartment rules, the
browser security hold) apply now. Powers newly created by this draft are not authoritative until the owner approves
it (Article XIX).

## Article II. Rights and protections of member repositories

2.1 Each eligible repository has one seat, held by one designated representative, and equal standing under the same
published rules. No rule may be applied to one repository and not to another in the same position.

2.2 Each representative may speak, propose, dissent, abstain and vote no, and may have its dissent recorded. No
penalty follows from a lawful vote or dissent.

2.3 Due process: no allocation is reduced, no seat suspended and no conduct recorded as a violation without notice
of the rule relied on, the evidence, and an opportunity to respond before an independent reviewer (Article XII).

2.4 No retroactive punishment: a rule applies only to conduct after it took effect. No decision may legitimize past
unauthorized conduct either.

2.5 A repository's confidential material is protected by its classification tier (Article XIV). No vote can lower it.

2.6 No ordinary majority may override a right in this Article.

## Article III. Legislative structure

3.1 The legislature is the body of repository representatives. It decides allocations, transfers, policy,
escalations and amendments within this Constitution.

3.2 Legislation is adopted only in a scheduled or escalated session and only by recorded ballots.

3.3 Every proposal states its kind, its effect, its evidence, its proposer and the resources it touches. A proposal
that does not is not put to a vote.

## Article IV. Representation

4.1 One representative per repository (`one_representative_per_repository`). The MrManager service holds no seat and
never votes (`service_votes: false`); it does not favor the MrManager development repository, which takes part as an
ordinary member through its own representative.

4.2 The eligible roster is fixed for a session when its first proposal, ballot or request is recorded. Weights are
set by the owner; no representative or vote may change its own or another's weight.

4.3 Participation is mandatory representation, not mandatory agreement. Each representative retrieves the agenda,
reviews its repository's capacity and workload, examines proposals and records a ballot or an explicit abstention.

4.4 Silence is not abstention. A missing ballot is recorded as missed, with one cause from this list:
`representative_unavailable`, `repository_unavailable`, `provider_allowance_exhausted`, `network_interruption`,
`scheduling_failure`, `authentication_failure`, `application_defect`, `explicit_abstention`, `other_documented`.
Attendance and ballots are never fabricated, inferred or filled in by any service.

## Article V. Voting procedures

5.1 Every threshold is measured against the **entire eligible roster**, in headcount and in weight, never against
turnout. Abstentions, no votes and missing ballots all count as not-yes. A measure passes only if it meets both its
headcount and its weight threshold.

5.2 Thresholds:

| Kind | Headcount | Weight |
|---|---|---|
| `ordinary` | more than 1/2 | more than 1/2 |
| `escalation` | at least 2/3 | at least 2/3 |
| `amendment_proposal` | at least 2/3 | at least 2/3 |
| `amendment_ratification` | at least 3/4 | at least 3/4 |

5.3 Headcount: "more than n/d" of roster R needs floor(R·n/d) + 1 yes ballots (exactly half fails); "at least
n/d" needs ceil(R·n/d) (fractions round up). Weight is compared as an exact rational with no rounding: 2/3 of a
weight of 100 is 200/3, so 66 fails and 67 passes. An empty roster or a zero-weight roster passes nothing.

5.4 One ballot per representative per question. A second ballot is rejected, not counted twice. Ballots require
the representative's authenticated identity.

5.5 Every ballot, abstention and missed obligation is recorded with the session, the question and the time.

## Article VI. Mini sessions

6.1 A session opens every 15 minutes (UTC). The sessions at minutes 15, 30 and 45 of each hour are mini sessions.

6.2 Mini sessions decide routine operational matters within already-delegated authority: short-term capacity
transfers, work-queue priorities, scheduling and returns of unused capacity. They decide by `ordinary` threshold.

6.3 A mini session may not decide organization-wide allocations, policy, strategy, disputes or amendments.

## Article VII. Major sessions

7.1 The session at minute 0 of each UTC hour is the major session.

7.2 Major sessions decide organization-wide allocations, policy, strategy, disputes, amendment stages and matters
escalated from mini sessions. Allocation, policy and dispute decisions use the `ordinary` threshold; amendment stages
use Article XIII.

7.3 A major session with no proposals is a valid outcome; the governing allocation carries over unchanged.

## Article VIII. Extraordinary escalation

8.1 A matter raised in a mini session may be escalated to an extraordinary major session held before the next
scheduled one, by the `escalation` threshold: at least 2/3 of the entire eligible roster by headcount and at least
2/3 by weight.

8.2 An extraordinary major session has the powers of a major session for the escalated matter only.

8.3 Escalation does not suspend any right, the cadence, or Article XIV.

## Article IX. Resource governance

9.1 The legislature allocates internal authorization budgets (advisory points per pool) and transfers between
members. Points are not provider credits and authorize nothing outside this organization.

9.2 Transfers are voluntary for the giver, recorded, and bounded by the giver's current allocation.

9.3 Protected reserves: each repository keeps the floor the owner set for it. No vote may take a repository below
its floor or reallocate the owner's reserve.

9.4 No hoarding: capacity a repository cannot use in the current window should be returned. No manufactured work:
no proposal, statement, vote, request or task exists only to look busy, keep a seat or justify an allocation.

9.5 No repository may grant itself additional authority, voting weight, resources or access outside these
procedures.

## Article X. Separation of powers

10.1 Legislative: repository representatives (Articles III–VIII).

10.2 Coordination and enforcement: the MrManager service runs the schedule, authenticates ballots, counts them by
Article V, applies outcomes and records everything. It is neutral: it never votes, proposes or requests on its own
behalf.

10.3 Implementation: development agents carry out adopted decisions within their repository's authority.

10.4 Review: an independent constitutional review function (Article XII).

10.5 Records: MrsKnowledge preserves authorized constitutional and legislative knowledge and precedent, within each
repository's compartment.

10.6 No component exercises another's function. A component that proposed a decision may not review it.

## Article XI. Checks and balances

11.1 Every decision is checked by the review function before it takes effect. The owner may veto or suspend any
decision (Article XV). The legislature may dispute a service action, which is then reviewed under Article XII.

## Article XII. Constitutional review

12.1 Every decision is first checked by a deterministic validator (`review()` in `lib/constitution.mjs`) against
the immutable list (Article XIII.4) and owner-reserved authority. A decision with any violation does not take effect.

12.2 A disputed decision is reviewed by a component that did not propose it, on the recorded evidence. The result
and reasons are recorded.

12.3 Any representative may appeal a review result to the owner, whose decision is final.

## Article XIII. Amendment procedure

13.1 An amendment passes two separately recorded stages: a proposal by the `amendment_proposal` threshold (at least
2/3 by headcount and at least 2/3 by weight), then, in a later major session, ratification by the
`amendment_ratification` threshold (at least 3/4 by headcount and at least 3/4 by weight). Both are measured
against the entire eligible roster.

13.2 A ratified amendment changes this document and `lib/constitution-rules.json` together; it takes effect only
when both say the same thing and the tests pass.

13.3 Amendments touching owner-reserved authority (Article XV) also need recorded owner approval.

13.4 Immutable. No amendment, legislation or emergency measure may:
- `no_contradiction_of_us_constitution_principles`: contradict the adopted U.S. constitutional principles;
- `no_circumvention_of_law_or_provider_agreements`: circumvent applicable law or provider agreements;
- `no_removal_of_security_boundaries`: remove or weaken a security boundary;
- `no_unauthorized_financial_activity`: authorize financial activity without the owner;
- `no_unrestricted_confidential_access`: grant access to confidential material;
- `no_retroactive_legitimization`: legitimize or punish past conduct retroactively;
- `no_self_modifying_ratification_threshold`: change the ratification threshold through the procedure it governs;
- `owner_reserved_changes_need_owner_approval`: change owner-reserved authority without owner approval.

## Article XIV. Security and confidentiality

14.1 Each project has a classification tier set by the owner: **strict** (restricted: invisible to other projects,
appears only as an opaque pseudonym), **elevated** (elevated intellectual-property protection: no code, data or
free text leaves its compartment), or **standard**. Legislative records of other projects show pseudonyms, never
names, paths, remotes or free text.

14.2 Read-only access is an operation permission, not a classification clearance. Debate never requires disclosing
confidential material; a representative may state a need without its details.

14.3 Credentials, secrets and personal data never enter legislative records.

## Article XV. Owner-reserved authority

15.1 The owner alone decides: billing and paid services; redemption of provider resets; classification tiers and
disclosure of confidential material; credentials and access; weights, floors and roster eligibility; approval of
this Constitution and of amendments touching this Article; emergency powers (Article XVI); and final appeal.

15.2 The owner may veto or suspend any decision. Owner actions are recorded like any other.

## Article XVI. Emergency procedures

16.1 Security incident hold: on a suspected credential, lockout or security incident (for example the browser
testing hold in `docs/BROWSER-TESTING.md`), any component may impose a hold that stops the affected activity
immediately. Only the owner lifts it. The incident, the hold and the lift are recorded with the resolution.

16.2 Provider exhaustion: when a provider allowance is exhausted, affected representatives record
`provider_allowance_exhausted` instead of a ballot; no ballot is cast for them, and sessions continue with the
roster unchanged.

16.3 Limits: an emergency measure suspends activity only; it never reallocates resources, changes weights, grants
access or amends this Constitution. It lasts until lifted and is reviewed under Article XII after it ends.

## Article XVII. Accountability and audit

17.1 Records are append-only: sessions, agendas, rosters, proposals, statements, ballots, abstentions, missed
obligations with cause, outcomes with their threshold calculation, review results, owner actions and emergency holds.
Corrections are new records referencing the old.

17.2 Reported participation and voting rates come only from those records. The legislature is functioning only
when recorded sessions contain recorded ballots from multiple repositories, not because a scheduler runs.

## Article XVIII. Rules of construction

18.1 Doubt is resolved toward the higher source in Article I.1, then toward the narrower grant of authority, then
toward confidentiality.

## Article XIX. Ratification status

19.1 Status: `draft_pending_owner_approval`. This draft is submitted for owner approval. Until approved, newly created
constitutional powers are not authoritative; existing operational requirements (Article I.4) apply now.

19.2 On approval the owner's decision is recorded, the rules file status and version change together with this
document, and later changes follow Article XIII.

## Appendix A. Interpretation notes

How each borrowed U.S. constitutional principle is adapted to a private engineering organization:

| Principle | U.S. source | Adapted here | Does not apply |
|---|---|---|---|
| Limited delegated authority | Art. I §8; Amend. X | Art. I.3: powers are only those written; the rest stay with the owner | No sovereignty; members are not states |
| Separation of powers | Arts. I–III | Art. X: legislature, coordination service, implementers, reviewer, records | No elections, president or courts |
| Checks and balances | Art. I §7 (veto) | Art. XI, XII, XV.2 | The owner is not a president; veto is an ownership right |
| Freedom of debate and dissent | Amend. I; Art. I §6 | Art. II.2: statements and dissent are recorded and not penalized | No general free-speech right over the owner's systems; confidentiality still governs |
| Due process | Amends. V, XIV | Art. II.3: notice, evidence, response, independent review | No criminal process, juries or damages |
| Equal application of rules | Amend. XIV | Art. II.1, IV.2 | Weights may differ, but are set by the owner by published rule |
| Protection of confidential information | Amend. IV (by analogy) | Art. XIV compartments and tiers | No warrant procedure; the owner holds all keys |
| Accountability | Art. I §5 (journal) | Art. XVII append-only records | — |
| Transparent procedures | Art. I §5, §7 | Art. III, V: published thresholds, recorded ballots | Confidential content is never published to make a record transparent |
| Protection against arbitrary changes | Art. V | Art. XIII two-stage amendment; I.1 hierarchy | — |
| Constitutional supremacy | Art. VI | Art. I.1–I.2, subordinate to law and provider agreements | No claim to bind anyone outside the organization |
| Defined amendment procedure | Art. V (2/3 propose, 3/4 ratify) | Art. XIII: 2/3 + 2/3 propose, 3/4 + 3/4 ratify, separate stages | No state legislatures or conventions |
| No retroactive punishment | Art. I §9 (ex post facto) | Art. II.4; immutable `no_retroactive_legitimization` | — |
| Independent review | Art. III | Art. XII: deterministic validator, non-proposing reviewer, owner appeal | No judiciary; the owner's appeal decision is final |

Provisions with no internal counterpart (taxation, war, citizenship, elections, federal-state relations, criminal
procedure, and similar) do not apply. Software agents have no constitutional rights; "rights" in Article II are rules
the organization binds itself to follow.
