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
12. In progress: PB-032 (Ian), PB-033 (Kamal), PB-038 (Olivia)
13. Test run on made-up data (Jin)
14. Conclusion and Next Steps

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

<!-- What question this stage answers and which catalog fields it covers. -->

### 3.2 Implementation

<!-- Key decisions and how they work. Main files. -->

### 3.3 Verification

<!-- Number of tests and what they cover; demo command if any. -->

## 4. PB-027: Physical conditions and services lookup (Rishi)

PR #46 · Docs: `docs/site-services.md`

### 4.1 Overview

<!-- What question this stage answers and which catalog fields it covers. -->

### 4.2 Implementation

<!-- Key decisions and how they work. Main files. -->

### 4.3 Verification

<!-- Number of tests and what they cover; demo command if any. -->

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

<!-- What the agent does and which fields it covers. -->

### 8.2 Implementation

<!-- Key decisions and how they work. Main files. -->

### 8.3 Verification

<!-- Number of tests and what they cover; demo command (`pnpm site-parcel:example`). -->

## 9. PB-035: Documents and Title Research Agent (Olivia)

PR #40 · Docs: `docs/document-research.md`

### 9.1 Overview

<!-- What the agent does and which fields it covers. -->

### 9.2 Implementation

<!-- Key decisions and how they work. Main files. -->

### 9.3 Verification

<!-- Number of tests and what they cover; demo command (`pnpm document-research:example`). -->

## 10. PB-037: Configurable Case Scout agents (Olivia)

PR #41 · Docs: `docs/case-scouts.md`

### 10.1 Overview

<!-- What the scouts do. -->

### 10.2 Implementation

<!-- Key decisions and how they work. Main files. -->

### 10.3 Verification

<!-- Number of tests and what they cover; demo command (`pnpm case-scouts:example`). -->

## 11. Anthropic model route (Olivia)

PR #45

### 11.1 Overview

<!-- What the route adds and why. -->

### 11.2 Implementation

<!-- Key decisions and how they work. Main files. -->

### 11.3 Verification

<!-- How it was tested. -->

## 12. In progress

### 12.1 PB-032: Land Use and Legal Controls Agent (Ian)

<!-- Status, what works so far, what remains. Builds on PB-029's quotations. -->

### 12.2 PB-033: Development Standards Agent (Kamal)

<!-- Status, what works so far, what remains. -->

### 12.3 PB-038: Claim verification (Olivia)

PR #49 (open)

<!-- Status, what works so far, what remains. -->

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
property such as the sponsor's example APN in Los Angeles County.
