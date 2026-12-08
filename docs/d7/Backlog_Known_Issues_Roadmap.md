# Prebreak — Backlog, Known Issues, and Roadmap (Deliverable 7)

Team 2 · Olivia Liau, Ian Gravallese, Jin Yang, Kamal Nallandighal, Rishi Sujit · CSCI 401 Fall 2026

State described: `main` at `0257390` (PR #111, December 4, 2026). Sources: the
deliverable write-ups in `docs/`, the per-feature docs, the merged pull
requests, and the commit history. Where a status or owner is not written down
anywhere, this document says "unclear" rather than guessing.

**Updated December 6, 2026 (PB-068).** The first paid runs of `lead:run`
were made on the Sanger site request, with fixes on the branch
`fix/lead-reply-packet`, merged with `main`'s December 6 changes
(#134–#136, which publish a value only when verification verifies it). The
sections on paid runs, limitation findings, launch limits, and the roadmap
describe that branch. Section 3a gives the results.

## 1. Summary

Prebreak is an entitlement-research engine: it takes a sponsor research
request for a parcel, runs lookup stages and Claude-based research agents,
and returns a contract-valid result in which every value cites a saved,
hashed source, and every unanswered field stays open with a reason. Through
D3–D6 the team built the request contract, the research workspace, budgets,
retry and resume, the lookup stages, the specialist agents, claim
verification, the audit, scoring, and an evaluation run on a real property
(the Sanger four-parcel assemblage in Fresno County) from hand-collected
public sources. D7 adds the pieces for research without hand-collected
sources: a bounded Claude tool loop with `read`, `web_search`, and
`web_fetch`, run-time source capture, a Workspace Lead command
(`npm run lead:run`) that drives one launch per field under one measured
budget, typed results, refused-fetch handling with hand-supplied copies, and
17 code-review fix PRs (#114–#130). On December 6 the Lead command made its
first paid runs. On the final code (runs 12 and 13), each run published 9
verified values, 8 of them in the report and all 8 correct, with no wrong
value, from public sources it found itself, with no documents supplied, for
about $2. Before verified-only publishing, run 8 answered more fields (21 of 22) but published 2 wrong values.
The main gaps are that results vary from run to run, the only real-data case
is Sanger, several catalog fields have no producing stage, and the specialist
agents from D5 are not yet called by the Lead command.

## 2. Done

Owners come from the deliverable write-ups where they name one; otherwise
from the pull request author or commit author, marked "(from PR)". The PR
author `oleeveeuh` is the repository owner's account (Olivia).

### D3 — request contract and foundation

D3 owners are not stated in `docs/deliverable-3-integration.md`; all owners
below are from PRs or commits.

| Ticket       | What it delivered                                                                           | Owner                               |
| ------------ | ------------------------------------------------------------------------------------------- | ----------------------------------- |
| (foundation) | Repository setup on DeepSeek Harness 0.1.5-rc.2 (#1). Ticket id not stated; possibly PB-001 | Olivia (from PR); ticket id unclear |
| PB-003       | Sponsor research-request intake, integrated with catalog, fixtures, and input adapter (#12) | Ian (from PR)                       |
| PB-004       | Finding statuses and output schema (#5; checklist fixes #15)                                | Jin (from PR)                       |
| PB-005       | Sponsor 139-field catalog loader (#2; fixes #15)                                            | Jin (from PR)                       |
| PB-006       | Shared request and result fixtures (#9)                                                     | Kamal (from PR)                     |
| PB-007       | Continuous integration workflow (#3)                                                        | Rishi (from PR)                     |
| PB-008       | Stakeholder input adapter; validates prior findings (#10; fix #20)                          | Olivia (from PR)                    |
| PB-002       | Mentioned in D5 section 17.5 alongside the agent cards; no PR or doc found                  | unclear                             |

### D4 — engine foundation (from `docs/deliverable-4.md`)

| Ticket          | What it delivered                                                | Owner  |
| --------------- | ---------------------------------------------------------------- | ------ |
| PB-009          | Internal document manifest (#13; fixes #18, #19, #20)            | Olivia |
| PB-010          | Stakeholder research workspace (#14; fixes #16, #17)             | Olivia |
| PB-011          | Requested-field coverage tracking (#22)                          | Jin    |
| PB-012          | Harness adapter boundary (#23)                                   | Kamal  |
| PB-013          | Harness adapter completion (#30)                                 | Kamal  |
| PB-014          | Execution budget (#21; follow-ups #24 by Rishi, #32)             | Jin    |
| PB-015          | Role-specific tool permissions (#28)                             | Olivia |
| PB-016          | Workspace Lead (#25)                                             | Rishi  |
| PB-017          | Only the Lead delegates, one level deep (#26, #27)               | Rishi  |
| PB-018          | Retry and resume (#31; fix #34)                                  | Rishi  |
| PB-019 – PB-021 | Research-result export, document text extraction, evidence store | Ian    |
| PB-022 – PB-024 | Document dispatch, bounded OCR, subject location (#29)           | Olivia |

### D5 — research stages and specialist agents (from `docs/deliverable-5.md`)

| Ticket      | What it delivered                                                           | Owner  |
| ----------- | --------------------------------------------------------------------------- | ------ |
| PB-025      | Parcel and assessor lookup stage (#39)                                      | Kamal  |
| PB-026      | GIS and physical site lookup stage (#43)                                    | Rishi  |
| PB-027      | Physical conditions and services lookup stage (#46)                         | Rishi  |
| PB-028      | Zoning and planning document lookup stage (#42)                             | Kamal  |
| PB-029      | Municipal code and statute search stage (#48)                               | Jin    |
| PB-030      | Planning case and comparables search stage (#47)                            | Jin    |
| PB-031      | Site and Parcel Research Agent (#44)                                        | Olivia |
| PB-032      | Land Use and Legal Controls Agent (via `integration/d5`, #57/#59)           | Ian    |
| PB-033      | Development Standards Agent (#56; listed "in progress" in D5, merged Nov 8) | Kamal  |
| PB-034      | Physical Conditions and Services Agent (via `integration/d5`)               | Ian    |
| PB-035      | Documents and Title Research Agent (#40)                                    | Olivia |
| PB-036      | Planning History and Comparables Research Agent (#54)                       | Olivia |
| PB-037      | Configurable Case Scout agents (#41)                                        | Olivia |
| PB-038      | Deterministic claim verification and finalized output contract (#49)        | Olivia |
| PB-045      | Direct Claude adapter and run guard (formerly numbered PB-038)              | Ian    |
| (no ticket) | Anthropic model route through the harness (#45)                             | Olivia |
| (no ticket) | End-to-end test run on made-up data (#50)                                   | Jin    |

### D6 — the Sanger evaluation run (from `docs/deliverable-6.md`)

| Ticket         | What it delivered                                                                      | Owner         |
| -------------- | -------------------------------------------------------------------------------------- | ------------- |
| PB-046         | Sanger request bundle with saved, hashed public sources (#63; refresh #77)             | Jin           |
| PB-047         | Saved-source resolvers for the Sanger case (#64, #69)                                  | Jin           |
| PB-043         | Evaluation-case runner with run record and guarded live mode (#67)                     | Ian           |
| PB-039, PB-040 | Packet ingestion, conflict comparison, field completion (#62, #66, #70, #71, #81)      | Kamal         |
| PB-033 (cont.) | Standards normalization and deterministic density (#73, #74)                           | Kamal         |
| PB-042, PB-048 | Verified release gate; structured diagnostics, checkpoints, Langfuse export (#68, #72) | Olivia        |
| (no ticket)    | Langfuse evaluation run tracing (#91)                                                  | Olivia        |
| PB-049         | Claude passage-support reviewer and release-review adapter (#79, #80, #87)             | Olivia, Rishi |
| PB-041         | Entitlement audit, correction loop, Claude judge (#61, #82, #89, #92)                  | Rishi         |
| PB-044         | Scoring a run against a reference; failure-injection recovery (#65, #76, #78)          | Rishi         |
| PB-050         | Synthesis output cap, timeout, and effort for live runs (#83)                          | Jin           |
| PB-051         | Support-reviewer hardening (#85)                                                       | Ian           |
| PB-052         | Standards adoption wiring and honest run accounting (#88)                              | Kamal         |
| PB-054         | Windows path redaction in diagnostics and the release gate (#86)                       | Jin           |
| (no ticket)    | Optional schema fields for conflict resolution and calculation records (#75)           | Kamal         |

### D7 — research with tools, the Lead command, and review fixes

Everything merged after the D6 write-up (#90, November 15). Owners are from
PRs or commits; no D7 write-up assigns owners yet.

**D6 follow-ups and paid-run fixes**

| Ticket      | What it delivered                                                                                                                                                                                                  | Owner              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| PB-043 fix  | A failed stage is contained to itself; one authorization pays for one live run (#93)                                                                                                                               | Rishi (from PR)    |
| PB-053      | Live-path safety: re-run guard, Ctrl+C handling, dated authorizations (#94)                                                                                                                                        | Rishi (from PR)    |
| (no ticket) | Final-run fixes from the first paid Sanger run (20 requests, $0.49): adopted readings reach the output, reviewer judges the typed value, fenced replies parse, `allowed_uses` no longer always rejected (#95, #96) | Jin (from PR)      |
| (no ticket) | Opt-in Langfuse content capture (#97)                                                                                                                                                                              | Olivia (from PR)   |
| PB-056      | Audit statements fit the schema cap on live-run quotations (#99)                                                                                                                                                   | Olivia (from PR)   |
| PB-057      | Verification treats quotations, values, and computed values correctly (committed to `main`, no PR)                                                                                                                 | Ian (from commits) |
| PB-058      | Verify values read from saved lookup records (#104)                                                                                                                                                                | Jin (from PR)      |
| PB-059      | `standards.allowed_uses` answered as a list from Table 2-2 (#105)                                                                                                                                                  | Jin (from PR)      |
| PB-060      | `controlling_entity` answered from the permitting jurisdiction (#98)                                                                                                                                               | Jin (from PR)      |
| PB-061      | Runner and audit CLIs end with `process.exitCode`; exit codes documented (no PR)                                                                                                                                   | Ian (from commits) |

**Research with tools and the Lead command**

| Ticket | What it delivered                                                                                                | Owner                                |
| ------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| PB-062 | Bounded Claude tool-use loop on the direct adapter (#100)                                                        | Olivia (from PR)                     |
| PB-063 | `read`, `web_search`, `web_fetch` behind the permission gate (#101)                                              | Olivia (from PR)                     |
| PB-064 | Run-time sources captured as first-class, content-addressed documents (#102)                                     | Olivia (from PR)                     |
| PB-066 | The Workspace Lead drives the research run (`lead:run`) (#103)                                                   | Olivia (from PR)                     |
| PB-069 | `lead:run` wired: one run budget, every loop bound, bounded tool replies, dry run (no PR)                        | Ian (from commits)                   |
| PB-065 | Each specialist runner (PB-031, 035, 036, 037) launches on the Claude runtime; site-parcel ingestion kind (#110) | Olivia (from PR); finalized by Rishi |
| PB-070 | A Lead run saves a typed result with number and list fields (#106)                                               | Rishi (from PR)                      |
| PB-071 | A fetched PDF is read by page in the launch that fetched it (#107)                                               | Rishi (from PR)                      |
| PB-072 | Run ceiling counts measured cost; decided $5 / 160 requests (#108); raised to 240 requests in PB-068             | Rishi (from PR)                      |
| PB-073 | Lead-run verification gets typed values, the re-deriver, an optional record reader (#109; fix #114)              | Rishi (from PR)                      |
| PB-074 | Start a Lead run from a request file; optional Langfuse trace (#113)                                             | Olivia (from PR)                     |
| PB-075 | Score a Lead research run against the reference (#112)                                                           | Jin (from PR)                        |
| PB-076 | Record refused fetches; `lead:supply` and `lead:follow-up` for hand-supplied copies (#111)                       | Olivia (from PR); finalized by Rishi |
| PB-068 | First paid `lead:run` runs on Sanger, and the fixes they needed (branch `fix/lead-reply-packet`)                 | Jin                                  |

**Code-review fix PRs (all by Rishi, from PRs)**

| PR   | What it fixed                                                                              |
| ---- | ------------------------------------------------------------------------------------------ |
| #114 | A list verifies when every item is carried by a fact that verified (PB-073)                |
| #115 | Whole-token verification; retried fields compile and verify; resume reopens stopped fields |
| #116 | One live authorization pays for one run, whatever `--out`, `--run-date`, or formatting     |
| #117 | The run budget and a launch's cost limit are not overshot                                  |
| #118 | The fetch guard's address check holds for the connection (DNS rebinding)                   |
| #119 | Numbers and acreage are read whole; conflict records cannot crash                          |
| #120 | Ctrl+C and pre-send refusals are not counted as requests                                   |
| #121 | Scoring: locations by distance, counts exactly, references checked by kind                 |
| #122 | Max units and floor area do not lose a unit to float error                                 |
| #123 | Legacy-encoded HTML pages are readable and verifiable                                      |
| #124 | Stale-lock reclaim is serialized; release removes only its own lock                        |
| #125 | A budget-exhausted run saves the result for what compiled                                  |
| #126 | A failed turn's diagnostics carry its own usage, unknown when unreported                   |
| #127 | A fetched PDF is judged by its bytes, not only its label                                   |
| #128 | A `find` window always shows its match, or says why not                                    |
| #129 | The final review's spend is saved to the plan                                              |
| #130 | One APN and jurisdiction-name rule, so spellings stop conflicting                          |

**Live-readiness fixes before the paid runs (all by Rishi, from PRs)**

| PR   | What it fixed                                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------- |
| #133 | Lead-run scoring: hand-supplied copies labelled correctly, the latest follow-up pass scored, contradicted claims outweigh verified    |
| #134 | Agents are told the subject parcel and given a packet template; the Lead stamps bookkeeping fields; request PDFs are readable by page |
| #135 | Only verified values are published; density, lot area, and acreage are computed in code and verified by re-derivation                 |
| #136 | HTML is read as text; DuckDuckGo links decoded; 429/529/5xx retried; 90-minute default run; stale-`dist` check                        |

**D7 handoff documents**

| PR         | Document                                                                        | Owner                   |
| ---------- | ------------------------------------------------------------------------------- | ----------------------- |
| #131, #132 | Testing and QA, Security/UX notes, Backlog, Changelog; the D7 index page        | Rishi                   |
| #137, #138 | System overview, setup and deployment guide, quick start                        | Olivia                  |
| #142       | Operations runbook and API and data reference, from Kamal's how-to guide (#141) | Kamal, merged by Olivia |
| #139       | PB-068 results, demo walkthrough                                                | Jin                     |
| #140, #143 | Handoff checklist and verification log                                          | Olivia                  |
| #144, #145 | README rewrite; docs brought in line with the paid runs                         | Rishi                   |

**Owner check (December 7).** Every "(from PR)" owner above was checked
against the pull request's opener and its commit authors, and every owner
the deliverable write-ups name was checked against those write-ups; all
match. Where several people committed to one PR (for example #1, #9,
#12), the owner is the main author.

**Ticket ids with no record.** PB-055 and PB-067 appear in no commit, PR, or
doc. Their status is unclear.

## 3. Not done / partially done

| Area                                           | Status        | Detail and source                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paid run of `lead:run`                         | Done (branch) | Fourteen paid full runs on December 6 (section 3a). On the final code, runs 12 and 13 each published 9 verified values, 8 of 8 correct against the report, for about $2. The fixes are on `fix/lead-reply-packet`. In runs 8 and 9 a launch measured about $0.07 and 4 requests, against the `ESTIMATED_LAUNCH` guess of $0.05 and 3.                                                                                                                      |
| Paid evaluation run after the fixes            | Unclear       | One paid Sanger evaluation run was made on Nov 18 (20 requests, $0.49, per PR #95). PR #95 replayed its stored readings offline (10 → 15 of 22 site fields) but made no new paid request. Whether a paid run was made after #95, and its results, is not recorded in `docs/`.                                                                                                                                                                              |
| Live entitlement audit                         | Not done      | Needs a live run with the support reviewer; no real research has gone through the correction loop. (D6 §19, `docs/entitlement-audit.md`)                                                                                                                                                                                                                                                                                                                   |
| Source discovery for a new property            | Partial       | The tools exist (PB-062–064) and the Lead searches and fetches on its own: the PB-068 runs found the county parcel and flood services and the zoning ordinance with no documents supplied. Only Sanger has been run. (D6 §19, section 3a)                                                                                                                                                                                                                  |
| Specialist agents inside the Lead command      | Partial       | PB-065 makes the specialist runners (site-parcel, document, planning-history, case scouts) launch on Claude, but `lead:run` dispatches its own three generic roles (`zoning-scout`, `document-scout`, `analyst`) in `src/orchestration/lead-dispatch.ts`. The specialist docs still say wiring them into the Lead's per-field plan and PB-018 retries is future work (`docs/case-scouts.md`, `docs/document-research.md`, `docs/site-parcel-research.md`). |
| Live lookup-stage resolvers                    | Not done      | PB-029 and PB-030 have fixture resolvers only; "a real adapter … is separate work". The only real-data resolvers are the Sanger ones (PB-047), offline over the saved bundle. (`docs/code-statute-search.md`, `docs/planning-history.md`, `docs/sanger-resolvers.md`)                                                                                                                                                                                      |
| Fields with no producing stage                 | Not done      | For Sanger: ownership (not published online), General Plan designation (PDF maps only, image-only Sanger map), overlays, sphere of influence / annexation; no County Williamson Act field to compare. (D6 §19, `docs/sanger-resolvers.md`)                                                                                                                                                                                                                 |
| Non-`evidenced` outcomes in results            | Partial       | The Lead now saves a specialist's `not-found`, `unavailable`, `not-applicable`, and `requires-document` status as a finding with its sources and notes (PB-068, `f2b283d`); a status missing what the output needs stays remaining. The evaluation runner's finding rules still never export `requires-document` or `unavailable`, which scores them as misses. (`docs/workspace-lead.md`, `docs/run-scoring.md`)                                          |
| Scoring scope                                  | Partial       | A reference scores only the anchor task; per-parcel references are not supported. Nothing binds a reference to a Lead run. (`docs/run-scoring.md`)                                                                                                                                                                                                                                                                                                         |
| OCR for scanned PDFs in runs                   | Not done      | No OCR engine ships; a PDF with no text layer is refused `no-text-layer`. (`docs/workspace-lead.md`, `docs/document-ocr.md`)                                                                                                                                                                                                                                                                                                                               |
| Resuming an interrupted live evaluation run    | Not done      | Leaves an `interrupted` record; finishing needs a new authorization and a new run. (D6 §19)                                                                                                                                                                                                                                                                                                                                                                |
| Model-backed conclusion rewriter for the audit | Not done      | The correction loop stops `awaiting-synthesis` without one. (`docs/entitlement-audit.md`)                                                                                                                                                                                                                                                                                                                                                                  |
| Comparables as catalog evidence                | Not done      | PB-036 comparable analysis is stored but is not evidence for any catalog field until the sponsor defines one. (`docs/planning-history-research.md`)                                                                                                                                                                                                                                                                                                        |
| Sponsor confirmations                          | Open          | Budget default limits are the team's choice (`docs/execution-budget.md`); how existing findings affect a resumed run awaits the sponsor (D4, PB-011); validation of nonempty `existingFindings` is a provisional team restriction (D3).                                                                                                                                                                                                                    |
| Harness route parity                           | Partial       | The DeepSeek/harness route reports no cost (cost limit cannot trigger there), does not forward per-delegation limits, and has no per-call interception of harness-native tools. The direct Claude adapter has all of these. (`docs/claude-integration.md`, `docs/tool-permissions.md`, `docs/diagnostics.md`)                                                                                                                                              |
| Legacy Lead skeleton                           | Kept          | `runWorkspaceLeadSkeleton` still plans from the legacy two-row development fixture, not the sponsor catalog. (D4)                                                                                                                                                                                                                                                                                                                                          |
| Multi-process diagnostics                      | Not done      | One diagnostics file per process; multi-process writers need per-process files. (`docs/diagnostics.md`)                                                                                                                                                                                                                                                                                                                                                    |

## 3a. Paid Lead runs (PB-068, December 6)

All runs used `examples/lead/sanger-site-no-documents/` (the 22 Sanger site
fields, no documents supplied), Claude Sonnet 5.5, and a $5 authorization (160
requests through run 5, 240 from run 6). Each was scored with PB-075 against the consultant-report
reference. Run folders are local and git-ignored; the figures below are from
each run's receipt and scorecard.

| Run    | Commit    |  Cost | Fields saved or answered | Agree with the reference | Supported and correct | What it showed                                                                                       |
| ------ | --------- | ----: | ------------------------ | ------------------------ | --------------------: | ---------------------------------------------------------------------------------------------------- |
| first  | `main`    | $1.02 | 0 of 22                  | —                        |                     — | Every specialist reply was rejected: strict JSON parsing and no packet shape in the task             |
| 1      | `9aa5bf9` | $1.63 | 6                        | 4 of 6                   |                     1 | Values carried commentary, so code could not type them                                               |
| 2      | `e2161fa` | $1.49 | failed                   | —                        |                     — | A copied source locator broke provenance; now built in code                                          |
| 3      | `def5f7d` | $1.48 | 7                        | 5 of 7                   |                     4 | Setbacks without a unit were refused                                                                 |
| 4      | `fdf364c` | $1.64 | 11                       | 6 of 10                  |                     5 | The packet value and the fact value must be the same string                                          |
| 5      | `90c5fac` | $2.50 | 9                        | 7 of 9                   |                     4 | Stopped at the 160-request cap                                                                       |
| 6      | `8f9a198` | $1.39 | 9                        | 7 of 9                   |                     2 | Some specialists replied at once without researching                                                 |
| 7      | `4fd858a` | $1.84 | 11                       | 7 of 10                  |                     4 | Launches ran out of turns reading ordinances                                                         |
| **8**  | `8fefa28` | $2.18 | **21 of 22 answered**    | **12 of 14**             |                 **7** | Statuses saved as findings; 7 turns a launch; web roles on retry                                     |
| 9      | `8fefa28` | $2.02 | 19 of 22 answered        | 11 of 14                 |                     7 | Same code as run 8: results vary run to run                                                          |
| 10     | `3d60ac2` | $3.11 | 10 of 22 answered        | —                        |                     0 | After the merge with `main`: a reply form the Lead expanded was dropped, so every value was rejected |
| 11     | `1da3a3f` | $1.73 | 12 of 22 answered        | 4 of 4                   |                     4 | Only verified values published, none wrong; setbacks held by a PDF locator written `page:11 line:11` |
| **12** | `d1c892d` | $2.00 | 16 of 22 answered        | **8 of 8**               |                 **8** | Setbacks and max height verified; acres and owner held (a bare map attribute is not support)         |
| **13** | `f7e5859` | $2.24 | 15 of 22 answered        | **8 of 8**               |                 **8** | The final code: the same 8 values as run 12                                                          |

**Runs 12 and 13 in detail** (the final code; 29 and 30 launches, 122 and
133 model requests including 18 support reviews each):

- Both published the same 9 values, all verified: APN, state, boundary,
  zoning code and name, front and side setbacks, max height, and flood zone.
  The 8 the report has all agree; the boundary is not in the report.
- Held with the reviewer's reason: gross acres and owner (right, but their
  only support is a bare map-service attribute such as `"LOT_AREA":80.0`),
  the rear setback (right, but its quote is the side-yard rule; the
  ordinance's rear-yard line says only that the side-yard provisions apply),
  and the planning agency and allowed uses (the answers that differed from
  the report in run 8).
- Statuses: lot coverage `not-applicable` (matches the report); county,
  controlling entity, and overlays `not-found`; max density and minimum lot
  area `not-found` or `requires-document`, because the specialist did not
  reach the table that states them.

**Run 8 in detail** (before the merge with `main`; 28 launches, 124 model
requests including 11 support reviews, 91 tool calls):

- 14 fields got a value and 7 got an explicit status, all with sources: 21 of 22. `standards.rear_setback` stayed remaining because the specialist derived
  it, and model arithmetic is never a finding.
- 12 of the 14 values agree with the reference. 7 are verified and correct:
  `jurisdiction.controlling_entity`, `land_use.base_zoning_code`,
  `land_use.base_zoning_name`, `parcel.apn`, `parcel.state`,
  `physical.flood_zone`, `standards.side_setback`. The other five agree but are not verified: the reviewer did not accept the support for owner, gross acres, and min lot area (`unsupported`), and nothing could settle front setback and max height (`unverifiable`).
- 2 disagree: `jurisdiction.planning_agency` names a division rather than the
  department (scope), and `standards.allowed_uses` gives the zone's list where
  the report gives one use.
- `standards.max_lot_coverage` is `not-applicable`, which matches the
  reference. Sphere of influence, General Plan, county, max density, and the
  boundary got `not-found` or `requires-document`.
- Every full run after the first fix had no reply rejected for its JSON
  format; each later failure had a different cause, fixed in turn.

All paid PB-068 runs on December 6, smoke tests included, cost about $28.55.

## 4. Known issues

| #   | Issue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Impact                                                                                                                                                                                                                                                      | Workaround                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Jurisdiction and APN matching is stricter (#130).** Two names at different declared levels never match, so a county-level source named "Fresno" is refused for a city-level permitting jurisdiction "Fresno". Only the text before the first comma counts, so anything after it ("Fresno, CA", "Sanger, Fresno County") is ignored. APNs keep leading zeros, so `0123456789` and `123456789` do not match.                                                                                                                                                                                           | False wrong-jurisdiction or wrong-parcel refusals are possible; the candidate is recorded in `rejectedCandidates` and the field goes `outOfScope` rather than being answered. A qualifier after a comma that actually distinguishes two places is not seen. | Check `rejectedCandidates` when a field is unexpectedly out of scope. Make sure resolvers declare the correct `jurisdiction.level`, and put the distinguishing part of a name before any comma. Rule is in `src/schemas/place-identity.ts` and `docs/zoning-planning.md`. |
| 2   | **`find` needs an exact phrase on one line (#128).** `read`/`web_fetch` `find` matches within a single line (case-folded). A phrase split across a line break, or with different spacing, is not located; the reply's `note` now says so.                                                                                                                                                                                                                                                                                                                                                              | An agent may miss a passage that is on the page, spending a turn or reporting not-found.                                                                                                                                                                    | The agent can search a shorter phrase that fits on one line, or page through with `next` / `page`. Fix option: whitespace-normalized cross-line matching.                                                                                                                 |
| 3   | **Budget-stopped runs save partial results (#125).** A `budget-exhausted` run now saves a result with the compiled fields and every other field as remaining ("the run budget ran out before this field was completed").                                                                                                                                                                                                                                                                                                                                                                               | Intended behavior, but a reader of the result alone may take it as a complete run. An `interrupted` (Ctrl+C) run still saves nothing.                                                                                                                       | Always read the receipt's outcome and stop reason with the result. Resume the run to reopen the cut-off fields and save a new result.                                                                                                                                     |
| 4   | **Runtimes sharing one budget do not see each other's in-flight requests** (`docs/claude-integration.md`). A runtime subtracts its own in-flight reservations, but two runtimes on one `BudgetController` each check against the same remaining amount.                                                                                                                                                                                                                                                                                                                                                | Concurrent launches on separate runtimes could together exceed the remaining budget by up to one reservation each.                                                                                                                                          | Use one runtime per budget (the Lead command does), or run launches sequentially. Fix option: track reservations in the shared budget object.                                                                                                                             |
| 5   | **`src/documents/captured-pdf.ts` imports `textHasFindMatch` from `src/tools/text-window.ts`.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Harmless today; it makes `documents` depend on `tools`, which is the wrong direction for layering.                                                                                                                                                          | None needed. Could move the matcher to a neutral module (for example under `src/documents/` or a shared text utility).                                                                                                                                                    |
| 6   | **Resolved (#133): hand-supplied copies were labeled "fetched by an agent" when scoring.** `sourceOrigins` in `src/evaluation/score-lead-run.ts` now reads the capture entry's `supplied` record: the copy is `supplied by hand`, with who supplied it and whether it came with the request or after a refused fetch of its URL. The same PR scores the latest `lead:follow-up` pass's result (and says which pass), and makes support count only the adopted packet's evidence, with a contradicted or unsupported claim outranking a verified one. `docs/run-scoring.md` describes PB-076 as landed. | None now. Before #133, the PB-075 scorecard's "where each answer came from" column misreported hand-supplied sources, a follow-up pass's result was not scored, and a field with one verified and one contradicted claim scored as verified.                | None needed.                                                                                                                                                                                                                                                              |
| 7   | **`README.md` "Current limitations" is out of date.** It says research execution and source retrieval are unimplemented and the Lead is a skeleton.                                                                                                                                                                                                                                                                                                                                                                                                                                                    | New readers get a wrong picture of what works.                                                                                                                                                                                                              | Read `docs/workspace-lead.md` and this document instead; update the README.                                                                                                                                                                                               |
| 8   | **Some specialist docs say "`runLeadStep` is untouched"** although PB-066/069 built the Lead driver. Still accurate in effect (the specialists are not called by `lead:run`), but confusing.                                                                                                                                                                                                                                                                                                                                                                                                           | Confusion about what the Lead runs.                                                                                                                                                                                                                         | See section 3, "Specialist agents inside the Lead command".                                                                                                                                                                                                               |
| 9   | **Test-suite flakiness.** Some tests (for example `ocr.test.ts`, `lead-start.test.ts`, and the 25 ms deadline test in `claude-tool-loop.test.ts`) time out under full-suite load on slow machines and pass on rerun (PRs #125, #128, #130). `failure-injection.test.ts` fails in a checkout that has the git-ignored Sanger extras (`county-parcels.geojson` etc.) present (PRs #110, #111). Three tests fail on Windows only (`verify-installation`, `typed-writers`, `lead-resume`).                                                                                                                 | Spurious red local runs. CI (clean Linux checkout) passes.                                                                                                                                                                                                  | Rerun the failing file alone; use a clean worktree; rely on CI for Windows-only failures.                                                                                                                                                                                 |
| 10  | **Each turn's input is capped** (49,152 bytes for the Lead, the adapter's maximum; 32,768 for the other stages) and `TURN_OVERHEAD_BYTES` (1,500) is an estimate. A turn that overflows is refused and the launch fails; conversations are never truncated (PB-062 decision).                                                                                                                                                                                                                                                                                                                          | Long pages or many tool calls can end a launch early.                                                                                                                                                                                                       | Tools reply in about 4,000-byte windows; the per-launch reply allowance shrinks them further. Raising the cap is a cost decision.                                                                                                                                         |
| 11  | **Number matching in verification is textual.** A number must be written in the cited passage as a number: "25.0 ft" and "25 feet" match `25`, but a fraction ("1/20" for 0.05), a word ("twenty-five"), a unit conversion (square feet for acres), or a code written differently ("AE-20" for "AE20") does not. The Lead now computes `max_density`, `min_lot_area`, and `gross_acres` from cited inputs and verifies them by re-derivation instead (`docs/workspace-lead.md`).                                                                                                                       | A correct value can verify as `unsupported`.                                                                                                                                                                                                                | Review `unsupported` verdicts by hand. (`docs/claim-verification.md`)                                                                                                                                                                                                     |
| 12  | **A stopped Lead run cannot be resumed from the command line.** `lead:run` writes an attempt marker and refuses a second drive of the same workspace (`writeAttemptMarker` in `src/orchestration/lead-run.ts`), so one paid authorization pays for one run. Resuming (which reopens stopped fields, #115) is only reachable by calling `runLeadResearch` from code.                                                                                                                                                                                                                                    | After a `budget-exhausted` stop the operator cannot continue from the CLI; only fields waiting on a document can continue via `lead:supply` + `lead:follow-up`.                                                                                             | Call `runLeadResearch` on the same workspace from a script, or start a new workspace. Roadmap: an explicit, separately authorized `lead:resume` command.                                                                                                                  |
| 13  | **Paid Lead runs vary.** Runs 8 and 9 used the same code and the same request, and answered 21 and 19 fields, with different fields right. Runs 12 and 13 answered 16 and 15.                                                                                                                                                                                                                                                                                                                                                                                                                          | One run is not a stable measure of the engine.                                                                                                                                                                                                              | Run more than once and compare scorecards. Code checks (typing, verification, support review) keep each answer honest but cannot make the research repeat.                                                                                                                |
| 14  | **Fields the PB-068 runs still miss.** `parcel.county` comes back not-found (the parcel layer has no county attribute, and the request's own input is not a citable source); `standards.rear_setback` is held because the ordinance gives it only by reference to the side-yard rule; owner and gross acres agree but the reviewer does not accept a bare map-service attribute line as support; max density and minimum lot area need a table the specialists rarely reach (a long ordinance PDF can exceed extraction's page limit).                                                                 | These fields stay unanswered or unsupported.                                                                                                                                                                                                                | A deterministic rule for the rear setback (like PB-060's site fields); a citable source for the county; reviewer support for map-service attributes (PB-058).                                                                                                             |

## 5. Roadmap

Sizes: S = a few days for one person, M = about a week or two, L = several
weeks or more than one person.

### P1 — needed before the engine can be trusted on a new property

| Item                                                                                                   | Size | Reason                                                                                                                           |
| ------------------------------------------------------------------------------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------- |
| Repeat the Sanger run several times on the merged code to measure the spread                           | S    | Runs 8 and 9 on the same code answered 21 and 19 fields, and runs 12 and 13 answered 16 and 15; one run is not a stable measure. |
| Record the cost and results of every paid run in a doc (receipt figures, Console balance before/after) | S    | Section 3a now records the PB-068 runs; the Nov 18 run's figures exist only in PR #95's description.                             |
| Run the live entitlement audit on a paid run with the support reviewer                                 | S    | D6 lists it as not run; the correction loop has only seen scripted runtimes.                                                     |
| Update `README.md` limitations and the specialist docs' "`runLeadStep` is untouched" notes             | S    | Handoff readers start from the README, which is stale.                                                                           |

### P2 — wider coverage

| Item                                                                                                                                                        | Size | Reason                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------ |
| Route the Lead's per-field plan to the D5 specialist runners (site-parcel, document, planning-history, case scouts, land-use, physical-services, standards) | L    | The specialists exist and run on Claude (PB-065) but `lead:run` uses three generic roles.                                |
| A second jurisdiction beyond Sanger/Fresno County: a request bundle, reference, and resolvers or Lead run                                                   | L    | Every real-data result so far is from one county; the jurisdiction rule (#130) and the resolvers are untested elsewhere. |
| Live resolvers for code hosts and planning-case portals (PB-029, PB-030)                                                                                    | L    | Both stages run on fixtures only.                                                                                        |
| Compile non-`evidenced` outcomes (`requires-document`, `unavailable`) as limitation findings in the evaluation runner, as the Lead now does                 | M    | The evaluation runner still scores them as misses.                                                                       |
| Sources for ownership, General Plan designation, overlays, and sphere of influence (including OCR for image-only maps)                                      | L    | These are the fields the consulting report answers and the engine cannot.                                                |
| Shared in-flight reservations across runtimes on one budget (known issue 4)                                                                                 | S    | Removes the concurrency gap before parallel launches are used.                                                           |
| Per-parcel references and reference binding for scoring                                                                                                     | M    | Scoring covers only the anchor task, and nothing ties a reference to a Lead run.                                         |

### P3 — quality and operations

| Item                                                                                                                     | Size | Reason                                                               |
| ------------------------------------------------------------------------------------------------------------------------ | ---- | -------------------------------------------------------------------- |
| A report viewer for results, receipts, and verification records                                                          | M    | Outputs are JSON files read by hand; no UI exists.                   |
| Cross-line, whitespace-normalized `find`, and non-textual number matching in verification                                | M    | Known issues 2 and 11 cause missed passages and false `unsupported`. |
| Resume an interrupted live evaluation run                                                                                | M    | An interrupted run needs a new authorization and a full rerun.       |
| Model-backed conclusion rewriter for the audit loop                                                                      | M    | The loop stops `awaiting-synthesis` without one.                     |
| Get sponsor answers: budget defaults, existing findings on resume, nonempty `existingFindings` format, comparables field | S    | Several team decisions are still provisional pending the sponsor.    |
| Move `textHasFindMatch` to a neutral module (known issue 5)                                                              | S    | Cleans up the `documents` → `tools` dependency.                      |
| Reduce test timeouts under load; make `failure-injection.test.ts` independent of git-ignored bundle files                | S    | Spurious local failures slow down review.                            |
| Retire or migrate `runWorkspaceLeadSkeleton` off the legacy fixture catalog                                              | S    | Two Lead paths with different catalogs invite confusion.             |
