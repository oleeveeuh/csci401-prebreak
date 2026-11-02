# Prebreak — Deliverable 5: Research Stages and Specialist Agents

Team 2 · Olivia Liau, Ian Gravallese, Jin Yang, Kamal Nallandighal, Rishi Sujit · CSCI 401 Fall 2026 · Project 2

> Draft. Each owner fills in their own sections under the headers below, in
> the same Overview / Implementation / Verification shape as D3. Sections 6,
> 7, and 13 (Jin) are written out in full as a model.

## Table of Contents

1. Introduction
2. PB-025: Parcel and assessor lookup (Kamal)
3. PB-026: GIS and physical site lookup (Rishi)
4. PB-027: Physical conditions and services lookup (Rishi)
5. PB-028: Zoning and planning document lookup (Kamal)
6. PB-029: Municipal code and statute search (Jin)
7. PB-030: Planning case and comparables search (Jin)
8. PB-031: Site and Parcel Research Agent (Olivia)
9. PB-035: Documents and Title Research Agent (Olivia)
10. PB-037: Configurable Case Scout agents (Olivia)
11. Anthropic model route (Olivia)
12. In progress: PB-032 (Ian), PB-033 (Kamal), PB-036 and PB-038 (Olivia), PB-045 (Ian)
13. Test run on made-up data (Jin)
14. Conclusion and Next Steps
15. Deliverable 6 test case and plan (Ian)

## 1. Introduction

Deliverable 4 built the engine's foundation: the research workspace,
per-field coverage, execution budgets, the Workspace Lead, delegation rules,
and retry and resume. Deliverable 5 adds the research layer: lookup stages
that gather source-backed evidence for each group of catalog fields, and the
first specialist agents that turn that evidence into findings.

Every lookup stage follows one pattern:

1. Read the subject property's location (PB-024).
2. Ask a pluggable data source (a "resolver") for records.
3. Check the answer's shape; a malformed answer or a failed source is
   recorded as `unavailable`, never guessed around.
4. Reject records from the wrong jurisdiction.
5. Save an immutable, hash-addressed record of what was found.
6. Return evidence in the evidence store's format (PB-021), with a source
   cited for every fact. The caller stores it; a stage never writes to the
   store itself.

In this deliverable every resolver returns made-up data written by the team.
That lets us check the whole flow, from request to output, without depending
on outside websites or paying for API calls. Real research against live
sources is the goal of the next deliverable.

The merged work is on `main` at `58d637b` (November 1, 2026), where GitHub CI
passes. The test run in section 13 is on branch `feat/fixture-run`. Locally
the full suite is 1,123 tests passing, with 3 Windows-only failures that
pass on CI, as in D4.

## 2. PB-025: Parcel and assessor lookup (Kamal)

PR #39 · Docs: `docs/parcel-assessor.md`

### 2.1 Overview

<!-- What question this stage answers and which catalog fields it covers. -->

### 2.2 Implementation

<!-- Key decisions and how they work. Main files. -->

### 2.3 Verification

<!-- Number of tests and what they cover; demo command if any. -->

## 3. PB-026: GIS and physical site lookup (Rishi)

PR #43 · Docs: `docs/site-gis.md`

### 3.1 Overview

PB-026 answers "what do the maps say about this parcel?" It asks a GIS data
source for the parcel's shape and for the map layers that cover it, for 20
catalog fields:

- parcel geometry: location, boundary, gross acres, lot dimensions, frontage;
- terrain: topography, slope, soil;
- hazards: flood, fault, liquefaction, landslide, wildfire;
- environmental context: wetlands, waters, habitat, contamination, noise,
  historic resources;
- transit access (`services.transit`).

Fields that belong to another stage (zoning overlays go to PB-028; net acres
needs a customer document) are listed as out of scope, not proposed.

### 3.2 Implementation

- **The right parcel only.** A layer counts only when it matches PB-024's
  APN by APN or by parcel boundary. A layer matched only by a map point
  proposes nothing, even if it names the right APN, because a point inside a
  parcel does not prove which parcel it is. This rule is shared with PB-027
  (`parcelMatchProblem`).
- **No data is not a clear result.** Each layer is `covered`, `not-covered`,
  or `unavailable`, and only a covered layer may carry values. "No flood data
  here" never becomes "not in a flood zone"; gaps are recorded with the
  fields they affect.
- **Every requested field is accounted for**: proposed, a coverage gap, an
  unconfirmed layer, an invalid value, or out of scope.
- **Values fit their field.** Numbers, ranges, lists, and coordinates are
  checked against the catalog's value kind; a value that does not fit is
  recorded and not proposed.
- **Conflicts across stages.** A GIS value that disagrees with evidence
  already in the store, such as the assessor's acreage, becomes a conflict
  record instead of overwriting it. Section 13's `parcel.gross_acres` (0.25
  assessor vs 0.52 GIS) shows this kind of disagreement. Numbers within 1%
  count as agreeing, so rounding is not a conflict.
- **Files.** `src/orchestration/site-gis.ts`, `scripts/fixture-gis.mjs`,
  `docs/site-gis.md`.

### 3.3 Verification

29 tests in `tests/orchestration/site-gis.test.ts`:

- each layer group;
- point-only and wrong-APN matches proposing nothing;
- not-covered and unavailable layers recorded as gaps;
- source and retrieval metadata;
- scope;
- malformed resolver output, a missing source, and invalid values;
- conflicts between layers and with stored assessor evidence;
- the 1% rounding tolerance;
- identical inputs reusing one saved record, and tampering detected.

Olivia's review fixes added tests for unparseable stored values, every
field being accounted for, and long conflict values. The stage also runs in
the fixture run (section 13).

## 4. PB-027: Physical conditions and services lookup (Rishi)

PR #46 · Docs: `docs/site-services.md`

### 4.1 Overview

PB-027 answers "what utilities and public services reach this parcel, and
what is physically on the site?" It covers 29 catalog fields in four groups:

- services: water and sewer providers and service, stormwater, electric,
  gas, telecom, fire, police, schools, refuse;
- capacity: water, sewer, and electric capacity;
- site conditions: access, road conditions, utility poles, overhead and
  underground lines, pipelines, wells or septic, encroachments, trees;
- environmental: geotechnical, drainage, protected species, cultural
  resources, air quality.

Together, PB-026 and PB-027 cover every `physical.*` and `services.*` field in
the catalog.

### 4.2 Implementation

- **Availability is not capacity.** A service-area map shows a parcel _can_
  be served; only a will-serve letter or capacity study shows there is
  capacity for the project. A capacity claim from any other source becomes
  `requires-document`, naming the letter to ask for, with no evidence
  proposed. More generally, each group lists the kinds of source that can
  support it, so a site condition is never filled from a service-area map.
- **An explicit outcome for every field**, with a reason:
  - `supported`, linked to its evidence;
  - `not-found`;
  - `unavailable`;
  - `requires-document`, naming the documents;
  - `unknown`.

  Unanswered capacity and site-condition fields default to
  `requires-document` (a will-serve letter, or a site survey or photos),
  because only a document or a visit can answer them.

- **The right parcel only**, using PB-026's rule; a point-only match becomes
  `unknown`.
- **Only accepted answers are quotable.** The saved record keeps the
  resolver's raw answers for provenance, including declined ones, but
  consumers quote only `proposedServicesValues`.
- **Conflicts.** Disagreeing supported values, or a value that disagrees with
  evidence already stored, become a conflict record.
- **Files.** `src/orchestration/site-services.ts`,
  `scripts/fixture-services.mjs`, `docs/site-services.md`.

### 4.3 Verification

23 tests in `tests/orchestration/site-services.test.ts`:

- each service supported from a source that can show it;
- a capacity claim from a map turned into `requires-document`;
- capacity confirmed by a will-serve letter;
- site conditions from records versus a survey request;
- every supported field linked to its evidence;
- one explicit outcome per field;
- point-only matches;
- scope, including leaving GIS fields to PB-026;
- invalid values, missing sources, and malformed findings;
- conflicts with another source and with stored evidence;
- identical inputs reusing one saved record, and tampering detected.

Olivia's review fixes added tests for duplicate answers and long conflict
values. The fixture data includes a deliberate mistake (a water map that
claims capacity), and the stage correctly refuses it.

A follow-up, PR #52, makes re-running PB-026 or PB-027 and storing the
results again work cleanly. Before it, the evidence store rejected the
second save as a duplicate with different content. #52 adds one regression
test to each suite. It was merged to `main` on November 1 (`8a64401`).

## 5. PB-028: Zoning and planning document lookup (Kamal)

PR #42 · Docs: `docs/zoning-planning.md`

### 5.1 Overview

<!-- What question this stage answers and which catalog fields it covers. -->

### 5.2 Implementation

<!-- Key decisions and how they work. Main files. -->

### 5.3 Verification

<!-- Number of tests and what they cover; demo command if any. -->

## 6. PB-029: Municipal code and statute search (Jin)

PR #48 · Docs: `docs/code-statute-search.md`

### 6.1 Overview

PB-029 finds the local ordinances and state statutes that govern what can be
built on the site, for the `land_use.*` and `standards.*` fields: zoning
rules, height limits, setbacks, density, lot splits. It quotes each provision
word for word with its exact section number (for example `Sec. 17.20.040.A`
or `Gov. Code § 66411.7(a)`).

PB-029 searches; it does not interpret. Turning "No main building shall
exceed 35 feet" into a maximum height of 35 belongs to the Land Use and
Legal Controls Agent (PB-032) and the Development Standards Agent (PB-033).

### 6.2 Implementation

- **Verbatim quotations only.** Each current provision becomes one fact whose
  value is the provision's exact text and whose locator is the pin cite. A
  provision bearing on several requested fields (height and stories, say) is
  one fact with one evidence item per field.
- **Only law in force.** Provisions are `current`, `superseded`, or
  `not-yet-effective`. Only current ones become evidence; the others stay in
  the saved record with their amendment history so a reader can see what
  changed. A stated status that contradicts the stated dates is rejected.
- **Weight of the source.** Each source's authority classification decides
  its treatment: statutes, regulations, and municipal codes are `binding`;
  agency guidance is `guidance`; secondary write-ups are `summary`. The
  output is shaped to feed PB-032 directly.
- **Jurisdiction checks.** City and county sources must match the site's
  permitting jurisdiction, its county, or a jurisdiction the caller names
  with a reason (for example an annexation path). State sources must match
  the site's state.
- **No invented conflicts.** Two quotations cannot disagree as field values,
  so the stage writes no conflict records. When two copies of the same
  section read differently (an official code and a commercial copy), it
  flags them for confirmation against the official code.
- **Files.** `src/orchestration/code-statute-search.ts`,
  `scripts/fixture-code-statute.mjs`, `docs/code-statute-search.md`.

### 6.3 Verification

30 tests in `tests/orchestration/code-statute-search.test.ts`: verbatim
quotation and locators; superseded and not-yet-effective provisions kept out
of evidence; status/date contradictions rejected; binding, guidance, and
summary treatment; wrong-jurisdiction sources rejected with their searches
dropped; text disagreements between copies flagged; unavailable, malformed,
and failing sources; identical inputs reusing one saved record.

## 7. PB-030: Planning case and comparables search (Jin)

PR #47 · Docs: `docs/planning-history.md`

### 7.1 Overview

PB-030 finds past planning cases on the site, such as variances,
conditional use permits, subdivisions, denials, and appeals, for the ten
`history.*` fields. For each case it records what was requested, the
decision, who decided it, conditions attached, and key dates. It also
collects comparable nearby projects and their outcomes.

### 7.2 Implementation

- **No guessing on outcomes.** A case counts as approved or denied only when
  the source states a decision. Pending or unclear cases go to `unresolved`
  instead of `history.approvals_denials`.
- **Disagreements stay visible.** When sources disagree about the same case
  (decision, decision date, or retained units), every version is kept with
  its own source as a conflict. Case numbers are compared after normalizing
  punctuation, so `VAR 2017-002` and `VAR-2017-002` match.
- **Right place only.** City and county records must belong to the site's
  jurisdiction, and a source that echoes a different APN or address is
  rejected.
- **Comparables.** The sponsor's catalog has no field for comparable
  projects, so they are kept in the saved record and not exported. This is
  marked provisional and raised with the sponsor.
- **Files.** `src/orchestration/planning-history.ts`,
  `scripts/fixture-planning-history.mjs`, `docs/planning-history.md`.

### 7.3 Verification

39 tests in `tests/orchestration/planning-history.test.ts`: one fact per
case; per-case conflicts; confirmed, pending, and unstated outcomes;
wrong-jurisdiction and wrong-APN rejection; ambiguous, not-found,
unavailable, malformed, and failing sources; long case summaries trimmed
deterministically; identical inputs reusing one saved record.

## 8. PB-031: Site and Parcel Research Agent (Olivia)

PR #44 · Docs: `docs/site-parcel-research.md`

### 8.1 Overview

PB-031 is the first specialist that turns the lookup stages' evidence into
research findings. It interprets what the completed stages made available —
the saved request subject, PB-024's jurisdiction proposals, PB-025's parcel
and assessor proposals, PB-026's parcel-matched GIS layers, and any existing
PB-021 evidence records — for specific requested field IDs, and returns one
validated research packet per field. It covers the parcel, ownership,
assessment, transfer, jurisdiction, and GIS-scoped fields of the catalog.

Like every agent in the pipeline, it proposes; it never certifies. Verification
stays a later stage, and the caller appends its output to the evidence store
explicitly.

### 8.2 Implementation

- **One established pattern, nothing new.** Only the Workspace Lead launches
  the `site-parcel-researcher`, exactly one level deep, with an allowlist of
  exactly `read`. Its budget is PB-014's controller; an exhausted budget means
  the specialist is never launched. PB-031 adds no new framework, permission
  layer, budget system, or evidence store.
- **The assignment is bound by hash.** Deterministic orchestration builds the
  assignment from verified metadata only: task identity, requested fields,
  saved subject, tools, budget, expected result format, PB-024/PB-025/PB-026
  proposals, and existing PB-021 records for those fields. A reply echoing a
  different assignment hash is rejected whole.
- **Only canonical text is quotable.** Every source must match the canonical
  source derived from a verified artifact, and every fact must quote an exact
  field-bound provenance entry. PB-031 reuses the dependencies' deterministic
  identities so citations collapse onto earlier PB-021 records instead of
  creating duplicates.
- **The GIS boundary is enforced, not imitated.** GIS-exclusive fields such as
  parcel boundary, frontage, terrain, and hazards can carry only values PB-026
  proposed from parcel-matched layers. If PB-026 has not run or recorded a
  coverage gap, PB-031 reports that exact limitation; a gap is never treated
  as a clear condition. `parcel.location` and `parcel.gross_acres` remain
  dual-scope and can be supported by PB-025.
- **Disagreements remain visible.** A result that disagrees with existing
  PB-021 evidence becomes `conflicting` and cites both sides; no winner is
  selected. Invalid replies publish and store nothing. Content-derived
  identities make identical findings and appends repeat-safe.
- **Files.** `src/schemas/site-parcel-research.ts`,
  `src/orchestration/site-parcel-research.ts`,
  `src/agents/site-parcel-researcher.ts`,
  `scripts/demo-site-parcel-research.mjs`, `docs/site-parcel-research.md`.

### 8.3 Verification

45 focused tests in `tests/schemas/site-parcel-research.test.ts` (27) and
`tests/orchestration/site-parcel-research.test.ts` (18) cover the assignment
contract and deterministic identities, verbatim quotations, field-bound
provenance, both PB-026 dependency states, assessor-only runs, conflicts with
existing evidence, the deterministic PB-021 handoff, budget gating, child-
agent refusal, and reject-whole paths. The merged PR's complete suite passed
965 tests across 55 files. `pnpm site-parcel:example` runs PB-024 → PB-025 →
PB-026 → one bounded delegation → explicit PB-021 append and includes a
rejected GIS claim.

## 9. PB-035: Documents and Title Research Agent (Olivia)

PR #40 · Docs: `docs/document-research.md`

### 9.1 Overview

PB-035 is a bounded specialist that interprets supported customer documents —
title records, plans, studies, PB-020 extraction segments, and PB-023 OCR pages
— for specific requested fields. It returns typed Research Packets as
proposals. It reuses the existing workspace, dispatch, extraction, OCR,
delegation, permissions, budget, and evidence-store contracts rather than
adding another document processor or storage path.

The specialist is launched only when PB-022 confirms at least one supplied
document is present, readable, and eligible. Its output remains unverified:
the caller must explicitly append the PB-021 proposal batch, and nothing
advances coverage or triggers PB-019 export.

### 9.2 Implementation

- **Read-only and Lead-controlled.** The `document-researcher` role holds
  exactly `read`; only the Workspace Lead can launch it, at depth 1. It has no
  write, shell, web, export, or delegation tool, and a child-agent result is
  refused whole.
- **Verified input chain.** `runDocumentResearch` revalidates the workspace,
  PB-022 dispatch receipt, PB-020 extraction snapshot, and optional PB-023 OCR
  snapshot through their hash-bound readers. No confirmed document means no
  agent launch.
- **Hash-bound assignment and deterministic identity.** The assignment names
  only verified dispatched documents and requested field IDs, plus their
  hashes and artifact paths. The reply must echo its SHA-256. Task, packet,
  source, fact, and evidence identities are content-derived, while measured
  runtime usage stays outside stored packets so equivalent reruns reproduce
  the same bytes.
- **Mechanical provenance checks.** Every source must be an assigned document,
  and every fact must cite an exact `document:<id>;sha256:<hash>;page|line|ocr-page:<n>`
  locator with a verbatim passage and a value quoted from that passage.
  Invented documents, locators, passages, fields, or usage are rejected.
- **Honest limitations and conflicts.** `not-found`, `unavailable`, and
  `requires-document` packets require explicit limitations. Low-confidence
  OCR is disclosed deterministically and stored with low confidence.
  Conflicting document-derived values remain separate; no winner is selected.
- **Trust boundary.** Document text is untrusted evidence, not instruction.
  The assignment, tool set, and scope are fixed before content reaches the
  model, so embedded prompt-injection text cannot widen the run.
- **Files.** `src/schemas/document-research.ts`,
  `src/orchestration/document-research.ts`,
  `src/agents/document-researcher.ts`,
  `scripts/demo-document-research.mjs`, `docs/document-research.md`.

### 9.3 Verification

41 focused tests (16 orchestration and 25 schema tests) cover the no-document
gate, bounded delegation, exact locator resolution, artifact reuse, inert
prompt-injection text, field and document scope, write denials, no
subdelegation, conflicts, explicit limitations, low-confidence OCR, repeat
safety, and lossless PB-021 handoff. At merge, typecheck, lint, formatting,
build, harness verification, and the full 785-test suite passed.
`pnpm document-research:example` demonstrates dispatch → extraction → OCR →
one bounded specialist → validated packet → explicit repeat-safe PB-021 append
→ explicit PB-019 preparation; a dishonest echo reply is rejected whole.

## 10. PB-037: Configurable Case Scout agents (Olivia)

PR #41 · Docs: `docs/case-scouts.md`

### 10.1 Overview

A Case Scout resolves one narrow discovery question for a declared set of
requested field IDs and returns typed findings — proposed sources and open
questions, never facts. PB-037 makes scouts configurable: the Workspace Lead
binds each launch to a question, fields, exact tool allowlist, per-scout
budget, and expected structured result, so separate runs of the same role can
have different scopes without changing the global policy table.

The findings remain proposals. The caller alone stores eligible source
candidates; a scout never advances coverage or triggers export.

### 10.2 Implementation

- **Lead-only launch and assignment-scoped tools.** Every scout goes through
  the PB-017 guard as the Workspace Lead at depth 1. The configured allowlist
  must narrow the role policy; delegation, shell, and canonical-write tools
  are never configurable, and denied calls do not reach their handlers.
- **Assignment and reply are bound together.** Deterministic code builds the
  assignment from verified metadata and records its SHA-256, deterministic
  findings ID, fields, and timestamps. A reply that widens the question,
  adds a field, changes the assignment, or invents an identity is rejected
  whole.
- **Each scout owns its budget.** An exhausted budget returns
  `budget-limited` without launching. Honest `limited` and `unresolved`
  results are retained with their reasons; a reply claiming `complete` after
  crossing its measured limit is rejected. Runtime measurements stay outside
  stored identity.
- **Completion is evidence-based.** `complete` requires at least one source
  candidate with storable provenance; `unresolved` requires an open question;
  `limited` requires a limitation or failure.
- **Deterministic parent-side handoff.** Only provenance-complete candidates
  become PB-021 sources, through an explicit caller append. Exact repeats
  collapse onto the prior artifact and transaction.
- **Parallel failure isolation.** Multiple scouts can run concurrently, but
  each keeps its assignment, tools, budget, denials, and result. One timeout,
  malformed reply, or crash fails only that launch.
- **Files.** `src/schemas/scout-assignment.ts`,
  `src/schemas/scout-findings.ts`, `src/orchestration/case-scout.ts`,
  `src/agents/case-scout.ts`, `scripts/demo-case-scouts.mjs`,
  `docs/case-scouts.md`.

### 10.3 Verification

68 new credential-free tests cover assignment schemas and identities,
backward-compatible findings, mock/live permission parity, Lead-only launch,
scope bounding, budget paths, the PB-021 handoff, repeat and resume identity,
parallel independence, and failure isolation. At merge, typecheck, lint,
formatting, build, harness verification, and all 853 tests passed.
`pnpm case-scouts:example` runs two disjoint scouts, an eligible and ineligible
candidate, an honest unresolved result, a budget-limited launch, a denied tool
call, and a rejected dishonest reply, then reads back unverified proposals.

## 11. Anthropic model route (Olivia)

PR #45

### 11.1 Overview

The pinned DeepSeek Harness already includes a multi-provider adapter, but its
SDK profile did not configure an Anthropic route. PR #45 adds that route so a
live run can select a Claude model with `ANTHROPIC_API_KEY` while leaving the
default DeepSeek route unchanged. This is configuration of an existing
harness capability, not a second runtime or agent framework.

### 11.2 Implementation

- **Config-only route patch.** `src/harness/anthropic-route-patch.ts` names
  `ANTHROPIC_API_KEY`; it contains no credential, endpoint, model list, or wire
  protocol. Models come from the installed adapter's catalog, and the patch is
  inert unless the caller selects `provider: 'anthropic'`.
- **Minimal environment boundary.** `ANTHROPIC_API_KEY` is added to the child
  environment allowlist. The adapter still replaces the child environment, so
  unrelated host variables are not exposed.
- **Composes with delegation safety.** The live adapter installs the route
  patch beside PB-017's no-delegation patch and removes both when it closes.
- **Explicit CLI selection.** The example workspace command accepts
  `--provider` and `--model`, checks the matching provider key, requires a
  model for Anthropic, and refuses unknown or unconfigured routes.
- **Known boundary.** Web search remains on the DeepSeek route; an Anthropic-
  only run can use Claude for the model turn but cannot use the DeepSeek web
  search provider.

### 11.3 Verification

Verification was credential-free: tests prove the profile diff changes only
the intended provider row, the real harness completes initialization for an
Anthropic model without sending a prompt, the patch contains no secret, and
environment passthrough works only when configured. A deliberately fake key
produced Anthropic's 401 event, proving the request reached the intended
provider without claiming a successful paid model response. Typecheck, lint,
formatting, the full test suite, and harness verification passed before merge.

## 12. In progress

### 12.1 PB-032: Land Use and Legal Controls Agent (Ian)

Branch `integration/d5` (unmerged; it carries `main` at `58d637b` merged on
November 1 and the land-use branch `integration/claude-land-use`) · Docs:
`docs/land-use-agent.md`

#### Overview

PB-032 turns the law the lookup stages found into a finding for one
`land_use.*` or `standards.*` field at a time. It is the only consumer of
PB-028's zoning proposals and PB-029's quoted provisions. The agent is
implemented on fixtures, on the same footing as PB-031, PB-035, and PB-037,
and `pnpm land-use:example` demonstrates it end to end on a scripted runtime.
What exists: an assignment builder and result validator (October 26); deterministic bridges
from PB-029's provisions and PB-028's zoning proposals into one assignment,
with explicit adoption of a validated result into the PB-021 store (November
1); a validator change so that quoted provisions are evidence rather than
competing values (November 1); and, later the same night, the synthesis step
a run driver calls, a provisional contract for conclusions drawn from
passages, the payload rule, and the decision that assessments live in a
sidecar. No model call has been made. A driver calls the synthesis step;
the Workspace Lead does not route to this specialist yet (PB-016).

#### Implementation

- **Assignment and validation (October 26).** `buildLandUseRequest` turns a
  one-field assignment (task, jurisdictions, and evidence items that each
  carry a `ProposedFact`, its `SourceRecord`, and an assessment
  `{ evidenceId, treatment, effectiveOn? }`) into a tool-free, depth-1 request
  for the `land-use-researcher` role. `validateLandUseResult` rejects a result
  that changes any fact, source, date, or treatment, cites a search it did not
  run, drops a candidate, or picks a winner between disagreeing values.
  Treatment is `binding-requirement`, `guidance`, `inference`, or
  `unresolved`; a binding label needs a statute, regulation, or municipal code
  behind it, and unresolved applicability forces a legal-counsel question.
- **Bridge from PB-029 (November 1).** `buildLandUseAssignmentFromLaw` reads
  a PB-029 outcome and builds the assignment for one field: each current
  provision PB-029 proposed under that field becomes one evidence item, with
  the verbatim text as the fact and passage, the pin cite as locator, the
  stage's source, and PB-029's own evidence, fact, and source IDs, so PB-021
  adoption can refer to the same records. PB-029 `binding` maps to
  `binding-requirement` and `guidance` to `guidance`. I chose to exclude
  PB-029 `summary` provisions (secondary sources, commercial databases)
  rather than relabel them as `inference`: a blog's summary is not evidence of
  the law, and the exclusion is written into the assignment's limitations.
  Superseded and not-yet-effective provisions are reported as excluded;
  effective dates come only from the provision. When PB-029 found nothing, was
  unavailable, or recorded no current provision for the field, the bridge
  refuses and the field stays in `remainingFieldIds`.
- **Value candidates from PB-028 (November 1).** `landUseEvidenceFromZoning`
  turns each PB-028 evidence item for the field into a value candidate,
  unchanged, with PB-028's IDs. Treatment follows the source's legal weight by
  one shared rule: a value read from the zoning code is a
  `binding-requirement`, a value read from an agency record or GIS layer is
  `guidance` because the record reports the law without being it, and a
  secondary-source or commercial-database value is excluded. Only a PB-028
  date marked `effective` becomes `effectiveOn`. `buildLandUseAssignment`
  joins the two bridges, so one assignment holds PB-028's "R-1" beside
  PB-029's prezoning provision; a stage that supplied nothing contributes its
  reason as a limitation, and when neither stage has evidence the field is
  refused.
- **Explicit PB-021 adoption (November 1).** `adoptLandUseResult` validates
  the result again and appends one transaction with the task, sources, facts,
  evidence, and packet. Evidence IDs are the stages' own: items the store
  already holds (because the driver adopted PB-028's and PB-029's proposals
  first, as Jin's fixture run does) are reused unchanged, and a tampered
  result is rejected before any write. The assessments, which the store's
  schema cannot hold, are published as a hash-bound sidecar under
  `research/land-use/` and read back with `readLandUseAssessments`.
- **Passages are evidence, not values (November 1).** PB-029 quotes
  provisions verbatim and, by design, never produces field values; my October
  validator would have treated two different provision texts as a conflict.
  Now a fact is a value candidate or a quoted passage by its `derivation`:
  `direct-source-quotation` is a passage that survives verbatim in
  `supportingPassages` and never competes; anything else (PB-028's
  `source-extracted-value`) is a candidate. Conflicts are detected only among
  candidates, after trimming and whitespace collapse, and must cite exactly
  the competing candidates' evidence IDs. I used the derivation rather than a
  new flag because PB-021 already stores it and it cannot drift from the fact.
- **No packet without evidence.** The October rule produced an `unavailable`
  packet with zero sources when no evidence was supplied. The export schema
  (`UnavailableFinding` needs a source ID) and Olivia's claim verification (an
  `unavailable` packet must name its holding source) both reject that, so an
  empty assignment now fails the schema before any launch and the field stays
  in `remainingFieldIds`. Evidence that is only passages, or is `unresolved`,
  stays `unavailable` with every holding source cited, a limitation, and an
  open question.
- **Locators for saved documents.** Claim verification can re-prove only
  locators of the form `document:<id>;sha256:<hash>;page:N` whose citation
  equals the `document:<id>;sha256:<hash>` token. The fixture's
  `Sec. 17.20.040.A` locators are `unverifiable` by design; the saved-source
  resolvers over the Fresno County ordinance (PB-047) must quote with page
  locators.
- **Treatment and effective date live in a sidecar, permanently.** PB-021's
  `EvidenceBatch` and `EvidenceItem` have no field for them, and adoption
  reuses the stages' stored evidence items unchanged in an append-only store,
  so those items could never carry an assessment. The hash-bound sidecar
  under `research/land-use/` is therefore the home; `listLandUseAssessments`
  gives export and verification one map from evidence ID to assessment.
- **Conclusions from passages (November 1, provisional).** When no value
  candidate was supplied, the specialist may return a `conclusion`: one
  reading, stated as the packet's `evidenced` value, or competing readings
  when binding passages disagree, stated as `conflicting`. The validator
  requires each reading to sit verbatim inside a cited passage (what claim
  verification can re-prove) and to rest on at least one binding passage;
  guidance alone stays `unavailable` and now requires a legal-counsel
  question. This is PB-032's side of the contract PB-033 consumes, written
  so `standards.allowed_uses` can be answered from Table 2-2; Kamal has not
  reviewed it yet.
- **Payload rule (November 1).** Refuse, never truncate: the assembly
  measures the request it would send and refuses when it exceeds the
  adapter's 32 KB maximum, naming the largest passages so the resolver can
  split them into subsections.
- **Synthesis step (November 1).** `runLandUseSynthesis` is the first slice
  of Lead dispatch, written as a function for the PB-043 driver: per field,
  build, launch, validate, adopt, with one outcome each (refused, planned,
  adopted, failed) and a dry run that writes nothing. Per-field task and
  packet IDs follow the PB-031 convention so one workspace task holds one
  assignment per field.
- **Files.** `src/orchestration/land-use.ts`,
  `src/orchestration/land-use-from-law.ts`, `src/agents/land-use.ts`,
  `docs/land-use-agent.md`.

#### Outside this card

Evaluation against real records: PB-046 (saved public sources) and PB-047
(saved-source resolvers) feed the PB-043 run, and PB-044 scores it; anything
that turns up is a bug against this agent, not unfinished scope. Kamal's
review of the provisional conclusion contract (PB-033). Workspace Lead routing
to this specialist (PB-016). The card's original checklist lines on approvals,
decision makers, pathways, and environmental review named no catalog field;
on November 1 they were rewritten to the catalog's vocabulary, and the three
special-regime fields (coastal, airport, tribal) are noted as accepted but
without a producing stage yet.

#### Verification

52 tests, all offline. 18 in `tests/orchestration/land-use.test.ts`: request
shape and hash; exact support; invented sources, dates, quotations, and
treatments rejected; wrong jurisdiction and unsupported binding treatment;
both sides of a conflict kept, with a passage beside a conflict not counted
as a third side; complementary passages kept verbatim with no conflict;
passages alone `unavailable` with the holding sources cited;
whitespace-normalized agreement; the no-evidence refusal; legal-counsel
escalation; invented usage and claimed searches rejected; one reading drawn
from complementary binding passages accepted only when verbatim and cited;
competing readings kept `conflicting` with both named; a guidance-only reading
refused and counsel required. 9 in
`tests/orchestration/land-use-from-law.test.ts`, which drive the real PB-029
stage over `scripts/fixture-code-statute.mjs`: one provision; several
complementary provisions; superseded, summary, and other-field provisions
excluded; a wrong-field request rejected; a pending provision, `not-found`,
and `unavailable` refused; a text disagreement carried as a limitation. 9 in
`tests/orchestration/land-use-from-zoning.test.ts`, which drive the real
PB-028 stage over `scripts/fixture-zoning.mjs`: one candidate with its IDs,
source weight, and effective date; the stored overlay form; both sides of a
PB-028 conflict kept and validated as `conflicting`; ambiguous, split-zoned,
wrong-jurisdiction, not-found, and unavailable outcomes refused; an
unproposed field refused. 6 in `tests/orchestration/land-use-assembly.test.ts`:
a PB-028 candidate beside a PB-029 passage; a stage refusal carried as a
limitation; joint refusal; task mismatch, missing handoff, and wrong field
rejected; the byte-cap refusal; the law-only form unchanged. 4 in
`tests/orchestration/land-use-adopt.test.ts`: stored stage evidence reused
with the packet and sidecar written, a repeat as a no-op, and the sidecar
listing; evidence created when absent and a later stage append colliding; a
tampered result and a missing date rejected before any write; an empty
listing. 4 in `tests/orchestration/land-use-run.test.ts`, driving the real
adapter with a scripted reply behind a fake transport: three fields built,
launched, validated, and adopted with one outcome each and the run budget
recording both launches; a dry run that launches and writes nothing; a failed
launch reported with its usage while the next field proceeds; duplicate fields
and a live run without a runtime rejected first. 2 in
`tests/integration/claude-land-use.test.ts` through the PB-045 adapter with a
synthetic reply. The demo `pnpm land-use:example` runs PB-024, PB-028, and
PB-029 on fixtures, adopts their proposals, and synthesizes eight fields on a
scripted runtime: six evidenced (three from PB-028 candidates, three from
scripted readings of binding passages), one unavailable with a legal-counsel
question (guidance only), one refused (a provision not yet in force); seven
packets rest on the stages' own evidence items. On the branch at the end of
November 1: typecheck, lint,
format, and build pass; 70 test files, 1,228 tests, 1,221 passing, 3 skipped,
3 pre-existing Windows-environment failures in tests I did not touch
(`verify-installation`, `typed-writers`, `lead-resume`), and two tests that
time out only under full-suite load on my machine and pass alone (the PB-023
OCR deadline test at its 5-second limit, and a harness boot in the Anthropic
route-patch test at its 20-second limit).

### 12.2 PB-033: Development Standards Agent (Kamal)

<!-- Status, what works so far, what remains. -->

### 12.3 PB-036: Planning History and Comparables Research Agent (Olivia)

PR #54 (open; both GitHub CI checks passed November 1) · Branch
`feat/pb-036-planning-history-research-complete` · Docs:
`docs/planning-history-research.md`. PB-030, PB-016, PB-021, PB-035, and
PB-037 are merged dependencies, so the PR is standalone on current `main`.
The work is complete but is not part of `integration/d5` until review and
merge.

#### Overview

PB-036 is the bounded specialist that interprets PB-030's saved planning-case
and comparable-project records. Its assignment can cover prior applications,
approvals and denials, permits, enforcement, hearings, staff reports, votes,
conditions, environmental filings, supported appeals or litigation, and
comparable projects. The intended output is a structured, validated proposal
batch for PB-021, never a verified finding or direct export.

The central distinction is between a source's recommendation and the actual
decision. A staff recommendation does not become an approval; a pending or
unstated outcome becomes an unresolved question. Comparable projects also
need a documented relevance basis rather than proximity alone.

#### Implementation

- **Specialist contract and role.** The implementation adds a
  `planning-history-researcher` specialist with exactly `read`, assignment and
  result schemas, deterministic task identities, a static prompt, and
  registration in the shared permission table.
- **Verified PB-030 input.** The runner reads PB-030 only through
  `readPlanningHistory`, and an additive reader change exposes the artifact's
  retrieval date and resolver identity so PB-036 can reproduce PB-030's
  canonical source records rather than minting disconnected citations.
- **Bounded Lead delegation.** The Workspace Lead launches one depth-1
  specialist through the existing guard and PB-014 budget controller. The
  assignment binds requested history fields, the verified artifact, existing
  evidence, comparable-selection criteria, tools, and expected result by
  SHA-256.
- **Parent-side validation.** The validator rejects invented cases,
  changed outcomes, unsupported unit counts, missing conflict sides,
  fabricated relevance passages, comparables outside the requested criteria,
  and claimed outcomes for records that state none. Conflicting or amended
  records must remain visible.
- **Proposal boundary.** A valid result is converted deterministically into a
  PB-021 `EvidenceBatch`; only the caller may append it. The specialist and
  runner do not write PB-021, advance coverage, or trigger PB-019 export.
- **Files.** `src/schemas/planning-history-research.ts`,
  `src/agents/planning-history-researcher.ts`,
  `src/orchestration/planning-history-research.ts`, focused schema and
  orchestration tests, a fixture extension, and
  `scripts/demo-planning-history-research.mjs`.

#### Verification and what remains

The final committed branch passes typecheck, lint, formatting, build, harness
verification, 65 focused schema/orchestration/permission tests, and the full
suite (**62 files / 1,169 tests**). The PB-036 demonstration passes and shows
a confirmed site outcome, pending and staff-recommendation distinctions,
passage-grounded comparable relevance, an unresolved comparable, preserved
conflicts, rejection of a pending-to-approved overclaim, unchanged coverage,
and no export. The PB-031, PB-035, and PB-037 demonstrations also pass on the
same tree. Both GitHub CI runs completed successfully. The only remaining
step is review and merge of PR #54; live-model behavior and additional source
retrieval remain outside this card.

### 12.4 PB-038: Claim verification and finalized output contract (Olivia)

PR #49 (open; both GitHub CI checks passed November 1) · Docs:
`docs/claim-verification.md`, `docs/adr/0001-output-contract.md`. The output-
contract work previously tracked separately as PB-042 is now included in this
single PB-038 delivery. Combined PR #51 was closed without merge.

#### Overview

PB-038 is the explicit verification stage that judges stored proposals rather
than trusting them. `verifyTaskClaims` reads PB-021 evidence and the PB-020/
PB-023 artifacts it cites, re-proves identities, hashes, locators, quotations,
typed values, and packet status forms, and publishes one immutable,
content-addressed verification record. It never rewrites evidence, chooses a
winner between conflicts, advances coverage, or exports a finding.

The same delivery finalizes the provisional PB-004 output choices. The
stakeholder contract remains version 1, while new internal snapshots use
`research-result-2`; legacy version-1 snapshots remain readable under their
original rules and are never rewritten.

#### Implementation

- **Four explicit verdicts.** Each claim is `verified`, `unsupported`,
  `contradicted`, or `unverifiable`, then bridged to the existing advisory
  assessment contract. The stakeholder finding-status enum is unchanged.
- **Retrieval is not truth.** A claim must pass scope, source identity,
  hash-bound locator retrieval, OCR confidence, verbatim quotation, value
  containment, derivation, typed-value, and semantic-support checks. Text
  containment alone never verifies a field claim.
- **Injected semantic boundary.** A bounded `PassageSupportReviewer` decides
  whether a cited passage supports, contradicts, or is insufficient for the
  field. Without a reviewer, no claim is promoted to `verified`. Tests and
  demos use deterministic reviewers and require no credentials.
- **Conservative failure handling.** Low-confidence OCR, unrecomputable
  derivations, unsupported negative claims, and sources outside the saved
  manifest remain `unverifiable`. Conflicting candidates are checked
  independently and preserved.
- **Deterministic audit record.** The verification identity binds the task,
  PB-021 state hash, artifact paths, typed mappings, reviewer identity, and
  caller-supplied date. Runtime measurements are excluded, so unchanged runs
  reuse the same `verification/claim-<sha256>.json` artifact.
- **Final output rules.** All seven value kinds are now validated; `controls`
  is always present and empty; `authoritySearches` has a typed shape and only
  carries explicitly known authority levels; candidates belong only on
  conflicting findings; nonempty `inputFactIds` belongs only on derived or
  not-applicable findings.
- **Files.** `src/evidence/verify-claims.ts`,
  `src/schemas/verification.ts`, output and finding schemas,
  `src/output/research-result.ts`, `src/evidence/prepare-output.ts`,
  `scripts/demo-claim-verification.mjs`, and
  `scripts/demo-output-contract.mjs`.

#### Verification and what remains

Local verification reported typecheck, lint, formatting, build, harness
verification, all 1,174 tests across 61 files, and the claim-verification,
output-contract, and integrated-chain demonstrations passing. GitHub reports
both CI runs completed successfully. The remaining step is review and merge of
PR #49. A production semantic reviewer and recomputation of arithmetic or
tool-derived claims remain future work; without them, those claims correctly
stay `unverifiable`.

### 12.5 PB-045: direct Claude adapter and run guard (Ian)

Branch `integration/d5` (unmerged) · Docs: `docs/claude-integration.md` ·
Renumbered from PB-038 to PB-045 on the board on November 1, because PB-038
is Olivia's verification card.

#### Overview

A text-only adapter for the Anthropic Messages API behind the shared
`HarnessRuntime` interface, so a research stage can make one bounded
synthesis call per delegation without going through the harness. It is the
path I chose for the few text-only calls the first real run needs (section
15). The harness's Anthropic route (section 11) stays the path for giving
agents the harness's tools later.

#### Implementation

- **One request per delegation.** Built on native `fetch`: no SDK, no tools,
  no retries, no prompt caching, no provider fallback. A reply is rejected
  unless `stop_reason` is `end_turn`, so a truncated or tool-use reply never
  becomes data.
- **Models and prices.** `claude-sonnet-5-5` (default) and
  `claude-haiku-5-5`, at $2/$10 and $0.10/$0.50 per million input/output
  tokens, checked against the official pricing page on November 1. Only these
  two IDs are accepted.
- **Limits**, validated and lowerable, with hard maxima: `maxInputBytes`
  16,384 (max 32,768); `maxOutputTokens` 2,048 (max 4,096);
  `maxRequestCostUsd` 1; `maxTotalCostUsd` 5; `maxRequests` 1 (max 100).
  Cost is reserved before HTTP from a conservative estimate and charged from
  the provider's reported usage afterwards; unknown usage is never counted as
  zero.
- **Durable smoke test.** `pnpm claude:smoke` plans one synthetic request. An
  attempt file written before HTTP prevents a second paid call, and a receipt
  records usage afterward. The dry run reserves $0.031736 against the $1
  per-request cap. The live test has not been run, and no key has been used.
- **Run budget (PB-014), added November 1.** The runtime takes the run's
  `BudgetController` as `budget`. Before anything is sent, the reservation
  must fit the budget's remaining cost and tokens and the timeout is clamped
  to its remaining time; nothing is sent or recorded otherwise. Afterwards the
  budget records the provider's measured usage, or the reservation when the
  provider reported none, so unknown usage is never zero. The adapter's own
  caps bound one runtime; the budget bounds the run.
- **Provider errors, added November 1.** A 401 or 403 is reported as a
  rejected credential, a 429 as a rate limit, a 5xx or 529 as overload, each
  by status code only and never with the response body. None is retried, every
  one keeps its reservation, and a request aborted by `close()` is reported as
  cancelled rather than timed out.
- **Relation to the harness route (section 11).** Olivia's route reads the
  same `ANTHROPIC_API_KEY` and will give agents the harness's tools; web tools
  stay on the DeepSeek route; its per-delegation limits are accepted by the
  interface but not forwarded, and cost is not computed. Mine offers no tools
  and computes and caps estimated cost locally. The two differ in purpose, not
  setup; `.env.example` and the README now explain the variable once. I wrote
  the decision down in `docs/claude-integration.md`: the first real run uses
  the direct adapter for its few text-only synthesis calls; the harness route
  stays the path for tool-using agents once a permission-controlled tool loop
  exists. Neither is merged into the other.
- **Files.** `src/harness/claude-adapter.ts`, `src/harness/claude-config.ts`,
  `src/harness/claude-smoke.ts`, `scripts/claude-smoke.ts`.

#### Verification

46 tests, all offline with a fake transport: 39 in
`tests/harness/claude-adapter.test.ts` (request wiring, model routing,
permissions and depth, byte and cost limits, synchronous reservation under
concurrency, truncated and malformed replies, usage preservation, missing
credentials, timeout, cancellation by `close()`, six HTTP statuses classified
without quoting the body, run-budget preflight and recording of measured
usage, the reservation recorded when usage is unknown, a crossing after a
valid response reported with its usage, and the timeout clamped to the
remaining run time) and 7 in `tests/harness/claude-smoke.test.ts` (dry-run
plan, one-attempt guard, receipt). On November 1 I merged `main` at `58d637b`
into the branch; the only conflicts were the three role lists in
`src/harness/tool-permissions.ts`, resolved by keeping `document-researcher`,
`site-parcel-researcher`, and `land-use-researcher`. Typecheck, lint, format,
and build pass; the branch's full suite stands at the numbers in section 12.1.

#### What remains

The authorized live check, which needs the credit administrator's agreement
on a ceiling before any call; generalizing the smoke command's attempt and
receipt files into the run guard the PB-043 driver will use for every paid
call; and a decision on the dated Haiku example id in the README's
harness-route section.

## 13. Test run on made-up data (Jin)

Branch `feat/fixture-run` · Docs: `docs/fixture-run.md`

### 13.1 Overview

For the first time, one command takes a research request all the way to a
research output in the sponsor's format. The run uses made-up data so we can
check the flow from start to finish: that every lookup stage runs, that
their evidence lands in the store, and that the output passes the sponsor's
contract. It needs no API credits and contacts no outside source, so it
shows the stages connect, not that the engine can find real records. Real
research is planned for the next deliverable.

```bash
pnpm build
pnpm fixture-run:example                     # sponsor example, all 139 fields
pnpm fixture-run:example path/to/input.json  # a request's own fields
```

### 13.2 What the run does

1. Reads the sponsor's sample request (`examples/sponsor/input.example.json`)
   and creates a research workspace (PB-003, PB-008, PB-009, PB-010).
2. Runs the lookup stages in order on made-up data: subject location
   (PB-024), assessor (PB-025), GIS (PB-026), services (PB-027), zoning
   (PB-028), code and statute search (PB-029, given PB-028's zoning
   district), and planning history (PB-030).
3. Stores every stage's evidence in the evidence store (PB-021).
4. Decides each requested field with fixed rules:
   - values that agree → `evidenced`, citing every source;
   - values that disagree, or a recorded conflict → `conflicting`, every
     candidate kept with its own source, no winner chosen;
   - anything else → left in `remainingFieldIds` with a stated reason.
5. Records per-field coverage (PB-011) and writes the research output
   (PB-019), which is checked against the sponsor's contract on save and
   again on reload.

The rules never output `not-found` or `unavailable`: the export step only
accepts those with an explicit research record, which the lookup stages
don't write yet. PB-029 quotations are not read as field values; that
interpretation belongs to PB-032 and PB-033.

### 13.3 Results

Requesting all 139 catalog fields: **61 evidenced, 2 conflicting, 76
remaining**, from 76 evidence items across 28 sources.

| Example field               | Status      | Value                                                          |
| --------------------------- | ----------- | -------------------------------------------------------------- |
| `parcel.apn`                | evidenced   | 0123-456-789                                                   |
| `land_use.base_zoning_code` | evidenced   | R-1                                                            |
| `physical.flood_zone`       | evidenced   | Zone X (area of minimal flood hazard)                          |
| `history.entitlement_cases` | evidenced   | CUP-2019-004 (approved with conditions); PA-2026-031 (pending) |
| `parcel.gross_acres`        | conflicting | 0.25 (assessor) vs 0.52 (GIS)                                  |
| `parcel.situs_address`      | conflicting | 100 Main St (request) vs 100 N Main St (assessor)              |

Remaining fields: 71 had no evidence from any stage (title, documents,
calculated fields, and others no stage covers yet), and 5 had only PB-029
quotations awaiting interpretation.

The two conflicts come from made-up data written separately for different
stages. The engine reported both values with their sources instead of
picking one, which is the intended behaviour for real disagreements.

The sponsor's original five-field request also runs: 2 evidenced, 3
remaining.

### 13.4 Verification

12 tests in `tests/evidence/finding-rules.test.ts`: value conversion for
every value kind, agreeing and disagreeing values, recorded conflicts,
combined lists, excluded quotations, unreadable values, dropping unrequested
evidence, and one test that
runs the real stages through to a saved, contract-valid output.

### 13.5 Not covered

No AI agents or Workspace Lead (PB-002, PB-012–PB-018), no document reading
(PB-020, PB-022, PB-023), no calculated fields, and made-up data only.

## 14. Conclusion and Next Steps

Deliverable 5 gives the engine its research layer: six lookup stages that
gather jurisdiction-checked, source-cited evidence, and the first specialist
agents that read it, all validated and saved immutably. A test run now
connects them: one command takes the sponsor's sample request to a
contract-valid research output, with every value sourced and disagreements
kept. This deliverable uses made-up data on purpose, to check the flow
before connecting real sources.

The next deliverable moves to real research. In dependency order: the
remaining specialist agents (PB-032, PB-033, PB-034, PB-036); claim
verification (PB-038) and real source retrieval (PB-039); storing agent
results (PB-040); conflict review (PB-041); and running the test run's path
through the Workspace Lead, first on made-up data and then on a real
property: the Sanger four-parcel assemblage in Fresno County (section 15).

## 15. Deliverable 6 test case and plan (Ian)

Plan written November 1. No run exists yet; everything below is planned, and
the only outputs that exist today are the fixture run in section 13 and the
offline tests above.

### 15.1 The test case

The Sanger four-parcel assemblage from the stakeholder's September 2026
consulting report: APNs **332-080-39, 332-100-04, 332-100-22, 332-100-23**,
"E Central Ave at S Bethel Ave", unincorporated Fresno County, outside all
city limits and inside the City of Sanger sphere of influence; zoning AE20
(Exclusive Agricultural) on all four; about 187 acres; three parcels
contiguous and one detached across the S Indianola right-of-way. The report's
values are used only when writing the comparison, never as input, and the
report itself is never in the source bundle.

The request contract takes one subject per request, and the report's site
findings only make sense across the assemblage, so the case is staged as:

- **Request S (site)**, anchored on 332-100-04 (the 80-acre central parcel,
  which carries a Williamson Act contract), with `jurisdiction` and `county`
  both exactly "Fresno County" (PB-024 resolves county-level permitting only
  when they match), state CA, "City of Sanger" passed to PB-029 as a related
  jurisdiction for the annexation path, and the four APNs plus the
  one-site instruction in `projectContext.notes`.
- **Requests P1 to P3** for 332-080-39, 332-100-22, and 332-100-23, with
  deterministic parcel-identity fields only (`parcel.apn`,
  `parcel.gross_acres`, `parcel.county`, `parcel.state`,
  `ownership.vesting_owner`, `land_use.overlay_zones`,
  `jurisdiction.sphere_or_annexation`) and no model calls. 332-080-39 is the
  negative case: no Williamson Act contract of record, and the engine must not
  invent one.
- **An assemblage manifest** linking the four task IDs and their roles, so
  the four exports roll up into one comparison table without changing the
  engine contract. Adjacency is checked from parcel geometry by the roll-up
  script, not asserted by a model.

### 15.2 Requested fields, tiered

Tier 1, required for the first output, each with a public source:

| Field(s)                                                                                               | Producer                            | Source to save                                                       | Model call?   |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------- | -------------------------------------------------------------------- | ------------- |
| `parcel.apn`, `parcel.gross_acres`, `parcel.county`, `parcel.state`                                    | PB-025 over a saved-source resolver | Fresno County parcel layer export; DOC Williamson Act 2025 features  | No            |
| `jurisdiction.controlling_entity`, `jurisdiction.planning_agency`, `jurisdiction.sphere_or_annexation` | PB-024 / PB-026                     | County city-limits layer; Fresno LAFCo sphere-of-influence map       | No            |
| `land_use.base_zoning_code`, `land_use.base_zoning_name`, `land_use.general_plan_designation`          | PB-028                              | County zoning layer; Article 2 Table 2-1; County General Plan map    | No            |
| `land_use.overlay_zones`                                                                               | PB-026 / PB-028                     | DOC Williamson Act 2025 enrollment; County contract attribute; FMMP  | No            |
| `standards.allowed_uses`                                                                               | PB-029 provisions + PB-032          | Article 2 Table 2-2 (AE row, single-family dwelling), Sec. 808.2.020 | Yes, bounded  |
| `standards.max_density`, `min_lot_area`, `front/side/rear_setback`, `max_height`, `max_lot_coverage`   | PB-029 provisions + PB-033 mapping  | Article 2 Table 2-3 (AE column), text in the March 2026 PDF          | Preferably no |
| `physical.flood_zone`                                                                                  | PB-026                              | FEMA NFHL query for the parcel polygon                               | No            |

If the County parcel layer reports three Williamson Act contracts and the
State's 2025 layer records none, as the report notes, the engine should
reproduce that as a `conflicting` finding rather than choose. Tier 2, if the
source is captured: `ownership.vesting_owner` (expected `unavailable`;
ownership is not online), `physical.wetlands`, the `services.*` utility
fields, `standards.parking` and `standards.landscaping`, `parcel.boundary`.
Outside the first run: `history.*` precedents, the annexation route and
timeline, market acceptance, and statutory by-right analysis (left as an open
question with the legal-counsel flag).

### 15.3 Sources

Collected by a person, saved under a manifest (URL, retrieval time, SHA-256,
publisher, as-of date, licence note), with no source bytes edited and every
finding citing a manifest entry. Verified publicly reachable on November 1:
the Fresno County Zoning Ordinance Article 2, "Final Zoning Ordinance, March
2026" PDF (Chapter 808.2, with Table 2-2, Table 2-3, and 808.2.030 Williamson
Act Contracts; native text, about 137 pages, so PB-020's default page cap
must be raised); the City of Sanger 2035 General Plan page and land use map;
the California Department of Conservation Williamson Act Enrollment 2025
FeatureServer; the Fresno County GIS Online portal and shapefile hub; and
Fresno LAFCo. Standard public services still to be captured: FEMA NFHL, USFWS
NWI, FMMP 2022, CEC utility territories, the County General Plan (February
2024).

### 15.4 Board mapping

- **PB-046** (new): the Sanger request bundle and saved public sources. The
  first tranche is the ordinance PDF, the parcel, zoning, and city-limit
  exports, the Williamson Act features, the FEMA query, and the General Plan
  maps.
- **PB-047** (new): saved-source resolvers for PB-024, PB-025, PB-026,
  PB-028, and PB-029 over the bundle, through the existing resolver contracts,
  with no live HTTP and no stage code changes; PB-029 provisions quoted with
  `document:<id>;sha256:<hash>;page:N` locators.
- **PB-043**: the run driver, built on Jin's `scripts/demo-fixture-run.mjs`
  with the fixture resolvers swapped for PB-047's, adding `prepare`,
  `lookups`, `standards`, `synthesis --dry-run|--live`, `adopt`, `verify`, and
  `export`, a run record (stage outcomes, artifact hashes, model receipts,
  unattempted fields), and a live step that refuses to run without an
  authorization file naming the ceiling.
- **PB-039, PB-040, PB-042, PB-044**: first-run slices only, as commented on
  those cards on November 1: adopt the dry run's proposals through PB-021
  with conflicts preserved and no winner; move every requested field to an
  honest attempted or remaining outcome; freeze the provisional output
  encoding for the run; score the run against the report field by field,
  classifying each disagreement (scope, date, project assumption, source
  change, our error, possible report error).
- **PB-032 and PB-045** (mine, sections 12.1 and 12.5): the synthesis
  contract and the bounded live call.

### 15.5 Checkpoints and spending

Deliverable 6 is assumed due November 16; the checkpoints move with it.

| Window       | Work                                                                                                                 | Checkpoint                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Nov 2        | D5 and Status Report 9 submitted; board reflects this plan                                                           | D5 in                                                      |
| Nov 3 to 5   | PB-046 first tranche; PB-045 decision record; claim-verification review (the PB-032 validator fix landed Nov 1)      | Nov 5: bundle hashed and listed                            |
| Nov 6 to 9   | PB-047 resolvers; PB-033 Table 2-3 mapping; PB-039 and PB-040 slices; PB-043 `prepare` and `lookups`                 | Nov 9: lookups dry run writes artifacts for all four tasks |
| Nov 10 to 11 | PB-043 `standards`, `adopt`, `verify`, `export` with no model; findings view draft; credit check; authorization file | Nov 11: **run-00** (deterministic only) exported           |
| Nov 12 to 13 | `--live` synthesis at or under $5: **run-01**; verification; export                                                  | Nov 13: run-01 exported with receipts                      |
| Nov 14 to 15 | Comparison notes; D6 package; team review                                                                            | Nov 15: D6 ready                                           |

Run-00 is the minimum route to output and the fallback if the live step
slips: every Tier 1 field except `standards.allowed_uses` is deterministic,
and that field is shown `unavailable` with the Table 2-2 passage attached. The
live step uses `claude-sonnet-5-5` through the PB-045 adapter, serially, one
attempt per field, with `maxRequests` set to the number of synthesis fields
(one to five), $1 per request and $5 per run as local ceilings, and an
order-of-magnitude cost near $0.20 for five calls. Before any call I will
confirm the run budget with the credit administrator and record the Console
balance before and after; the ceiling is a local estimate, not a
provider-enforced cap. Success means every Tier 1 field has a cited value or
an explicit status with a reason, at least one real conflict is preserved or
both sources are shown to agree, no finding cites the report or a fixture,
deterministic artifacts are byte-identical on rerun, verification verdicts
are shown per field with `unverifiable` allowed and explained, and the run
cost is recorded within the authorized ceiling.
