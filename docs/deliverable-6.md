# Prebreak — Deliverable 6: The Sanger Evaluation Run

Team 2 · Olivia Liau, Ian Gravallese, Jin Yang, Kamal Nallandighal, Rishi Sujit · CSCI 401 Fall 2026 · Project 2

## Table of Contents

1. Introduction
2. The Sanger test case
3. PB-046: Sanger request bundle and saved public sources (Jin)
4. PB-047: Saved-source resolvers (Jin)
5. PB-043: Evaluation-case runner (Ian)
6. PB-039 and PB-040: Packet ingestion and field completion (Kamal)
7. PB-033: Standards normalization and deterministic density (Kamal)
8. PB-042 and PB-048: Verified release and diagnostics (Olivia)
9. PB-049: Claude passage-support reviewer and release review (Olivia, Rishi)
10. PB-041: Entitlement audit, correction loop, and Claude judge (Rishi)
11. PB-044: Scoring a run against a reference (Rishi)
12. PB-050: Claude answer limits for live runs (Jin)
13. PB-051: Support-reviewer hardening (Ian)
14. PB-052: Standards adoption and honest run accounting (Kamal)
15. PB-054: Windows path redaction (Jin)
16. Run results
17. Evaluation against the consultant report
18. Success criteria
19. Known limitations
20. Conclusion and recommendation

## 1. Introduction

Deliverable 5 built the research layer and tested it on made-up data.
Deliverable 6 runs the same engine on a real property: the Sanger four-parcel
assemblage in unincorporated Fresno County. Every fact in the run comes from
official public records that the team found, saved, and hashed, and every
value cites one of them.

The sources were **supplied, not discovered**. A person collected them before
the run, and the engine reads them offline. This run therefore tests whether
the engine reads, cites, keeps conflicts, and assembles a contract-valid
output over real data. It does not test whether the engine can find sources
for a new property on its own (section 19).

The cards in this deliverable fall into four groups:

- **Real data:** the saved source bundle (PB-046) and the resolvers that feed
  it into the existing lookup stages (PB-047).
- **Running and scoring a case:** the evaluation runner (PB-043), packet
  ingestion and field completion (PB-039, PB-040), development standards
  (PB-033), and scoring against a reference (PB-044).
- **Checking the output:** the verified release and diagnostics (PB-042,
  PB-048), the Claude support reviewer (PB-049), and the entitlement audit
  (PB-041).
- **Preparing the paid run:** answer limits (PB-050), reviewer hardening
  (PB-051), standards accounting (PB-052), and Windows path redaction
  (PB-054).

All of this is merged to `main` at `59fa804` (PR #88), where GitHub CI
passes: 105 test files, 1,950 tests passed and 3 skipped. On a Windows
machine the same three environment-only failures as in D4 and D5 remain
(`verify-installation`, `typed-writers`, `lead-resume`), and a few tests can
time out under full-suite load.

## 2. The Sanger test case

The case is the one planned in D5 section 19: APNs 332-080-39, 332-100-04,
332-100-22, and 332-100-23, zoned AE20 (Exclusive Agricultural), outside all
city limits and inside the City of Sanger sphere of influence. The
stakeholder's September 2026 consulting report on the same site is the
reference for scoring. It was never used as a source, and it is not in the
repository.

The case is four requests, because the input contract takes one subject per
request:

- **Site request**, anchored on 332-100-04, asking for 22 fields: parcel
  identity, jurisdiction, zoning and General Plan, the eight
  `standards.*` fields, and the flood zone.
- **Three parcel requests** for the other APNs, each asking for seven
  parcel-identity fields with no model calls.
- An **assemblage file** links the four tasks so their results can be read
  together.

## 3. PB-046: Sanger request bundle and saved public sources (Jin)

PR #63 · Bundle: `examples/evaluation/sanger-run-01/` · Docs:
`examples/evaluation/sanger-run-01/sources.md`

### 3.1 Overview

PB-046 is the real data for the run. It holds the four requests and every
public record the engine reads, saved exactly as each publisher returned it.
The goal is a run anyone on the team can repeat and check: the same bytes,
with a record of where each one came from.

### 3.2 Implementation

- **Official sources only.** Every source came from its publisher's own site
  or service: the County of Fresno (parcels, zoning, city limits, the Zoning
  Ordinance Article 2, the General Plan), the California Department of
  Conservation (Williamson Act enrollment, farmland mapping), FEMA's National
  Flood Hazard Layer, Fresno LAFCo, and the City of Sanger. The consulting
  report was not used to find, choose, or check any source.
- **A manifest for every file.** `sources.manifest.json` records each source's
  URL, retrieval time, SHA-256, publisher, as-of date, licence note, and
  whether the file is in git. Map queries are reproducible: the manifest
  keeps each query, and for POST queries the request body too.
- **Reproducible downloads.** `node scripts/sanger-bundle.mjs fetch`
  downloads the scripted sources again, and `manifest` re-hashes every saved
  file, so a changed upstream file shows as a hash mismatch rather than a
  silent change. The County website refuses scripted downloads, so Article 2
  and the County General Plan were saved by hand from the manifest's URLs.
- **Licences respected.** Five files are hashed in the manifest but kept out
  of git: the County parcel layer (no stated licence), the Williamson Act
  exports (no redistribution without permission), and two large General Plan
  PDFs. A fresh clone restores them with `fetch`.
- **What could not be obtained is written down.** Ownership is not published
  online (the County cites Government Code section 6254.21). The County parcel
  layer has no Williamson Act field and no acreage attribute. The State's 2025
  enrollment layer has no record for any of the four APNs.
- **Kept current.** PR #77 refreshed the manifest after the public records
  were fetched again.

### 3.3 Verification

The runner checks every file against its manifest hash before any stage reads
it, and records each source as `verified` or `absent` in the run record. On a
machine with all files restored, all 15 sources show `verified` (section 16).
Tests that need the files kept out of git are skipped when they are absent,
as on CI.

## 4. PB-047: Saved-source resolvers (Jin)

PR #64, fix #69 · Code: `src/evaluation/sanger-resolvers.ts` · Docs:
`docs/sanger-resolvers.md`

### 4.1 Overview

PB-047 connects the saved records to the engine. The lookup stages from D5
(PB-024 to PB-029) already take a pluggable data source, a "resolver". PB-047
adds resolvers that read the PB-046 bundle instead of made-up data, so the
merged stages run unchanged on real Fresno County records, offline and at no
cost.

| Stage  | Reads                           | Answers                                                        |
| ------ | ------------------------------- | -------------------------------------------------------------- |
| PB-024 | City-limit exports              | County and permitting jurisdiction                             |
| PB-025 | County parcel export            | `parcel.apn`                                                   |
| PB-026 | County parcel export, FEMA      | `parcel.boundary`, `parcel.gross_acres`, `physical.flood_zone` |
| PB-028 | County zoning export, Article 2 | `land_use.base_zoning_code`, `land_use.base_zoning_name`       |
| PB-029 | Article 2, through PB-020       | Exact AE zone provisions for the zoning name and `standards.*` |

### 4.2 Implementation

- **Saved bytes only.** Every read is checked against the manifest hash. A
  changed or missing file makes that resolver `unavailable`, with the reason.
  Nothing is fetched at run time.
- **One zone or no answer.** The zoning and FEMA queries cover the site's
  bounding box, so a value is tied to a parcel only when a single zone
  appears. Several zones give `split-zoned` instead of a guess.
- **Exact quotations.** Article 2 provisions are cut from PB-020's stored page
  text between fixed start and end strings. If a string is not on its page,
  the resolver reports `unavailable` rather than quoting something else.
  Locators use the `document:<id>;sha256:<hash>;page:N` form that claim
  verification (PB-038) parses.
- **Arithmetic in code.** Acreage is the layer's shape area divided by 43,560,
  rounded to two places, and a test checks it against each parcel's outline.
- **One APN, one spelling.** The County writes `33210004`. The resolver
  returns `332-100-04` and keeps the raw form in the supporting passage, so
  one number written two ways is not reported as a conflict.
- **Allowed uses fix (#69).** The first version quoted all of Table 2-2,
  which made the allowed-uses request too large for the model's input cap.
  It now quotes only the table's residential pages (9, 13 and 15), which
  brings that request to 19,471 bytes against a 32,768-byte cap. The cap is
  a hard limit: the engine refuses an oversized request rather than cutting
  it.

### 4.3 Verification

`tests/evaluation/sanger-resolvers.test.ts` covers each resolver's contract,
found and missing APNs, changed and missing files, split zones, and acreage.
It runs all five stages over the site request and four over the parcel
requests, and checks every quotation against the text PB-038 indexes.
Teammates later added AE-zone tests to the same file.

What the saved data cannot answer is listed in `docs/sanger-resolvers.md`:
ownership, General Plan designation (PDF maps only), overlays, sphere of
influence, controlling entity, and the County-versus-State Williamson Act
comparison.

## 5. PB-043: Evaluation-case runner (Ian)

PR #67 · Code: `src/evaluation/run-case.ts`, `scripts/run-evaluation-case.mjs`,
`src/schemas/evaluation-run.ts` · Docs: `docs/evaluation-run.md`

### 5.1 Overview

PB-043 is the one command that runs a whole case: `pnpm evaluation:run`. It
takes every request in a case folder through every stage and writes a run
record saying what ran, what it found, what it cost, and what was not
attempted. It runs as a free dry run by default, and its paid live mode is
locked behind an authorization file.

### 5.2 Implementation

- **Per request:** load the request unchanged; check every source against its
  manifest hash and record missing ones as `absent`; build a workspace; run
  PB-020 extraction and the PB-024 to PB-029 stages on the case's resolvers
  (PB-047 for Sanger); store their proposals through PB-039; plan (dry run)
  or send (live) the PB-032 and PB-033 model requests; decide findings; save
  the PB-019 result and the PB-038 verification record.
- **Output:** a validated `evaluation-run-1` record, an event log, and an
  assemblage file linking the tasks, under
  `tmp/evaluation/<caseId>/<runId>/`, outside git.
- **An honest record.** Every run gets a new folder and lists earlier runs of
  the case. A stage that throws is recorded and the task goes on without it
  (PB-024 excepted, since later stages need its location); the run ends
  `failed-partial`, and an interrupt leaves it `interrupted`. A metric that
  was not measured is
  `unavailable` with a reason, never 0.
- **Guarded live mode.** Live mode is refused without an authorization file
  naming the case, the cost ceiling, the request cap, the model, who approved
  it, and the date. The runner writes an attempt marker before the first
  request and a receipt with usage totals at the end.
- **Reference kept apart.** `--reference` records the hash of the private
  reference file, so a later score can prove which reference it used. The
  runner never reads the file's contents.

### 5.3 Verification

`tests/evaluation/run-case.test.ts` runs the Sanger case and covers the
record's schema, missing sources, failed and interrupted runs, and live mode
through a scripted model runtime. No test reaches a network. Section 16 has
the dry-run results.

## 6. PB-039 and PB-040: Packet ingestion and field completion (Kamal)

PRs #62, #66, #70, #71, #75, #81 · Code:
`src/orchestration/packet-ingestion.ts`, `src/orchestration/field-completion.ts`,
`src/calculations/acreage.ts`, `src/calculations/units.ts`

### 6.1 Overview

PB-039 is the one safe way every stage and agent writes into the evidence
store, and the place where disagreeing values become recorded conflicts.
PB-040 makes sure every requested field ends in a final state, and does the
arithmetic that combines cited facts, such as acreage and unit counts.

### 6.2 Implementation

- **One write path.** `ingestResearchBatch` takes every result kind: stage
  proposals, land use, physical services, document research, planning
  history, and case scouts. A synthesis result is refused until the evidence
  it cites is already stored. Writing the same batch twice changes nothing,
  and the order of batches does not matter.
- **Saved packets.** `readSavedPacketsAndIngest` validates every saved packet
  before writing any of them, so one malformed file stops the whole call
  rather than leaving a half-written store.
- **Conflicts, never a silent winner.** `detectAndRecordValueConflicts`
  compares numeric values within a tolerance (46.8 and 46.80 agree) and
  records a conflict for a real disagreement. Values in incompatible units
  are recorded as undecided.
- **Resolution history.** `recordConflictResolution` appends a resolution
  naming who decided, why, when, and which candidates were kept. The original
  conflict stays in the store. The fields for this (#75) are optional, so
  every existing record keeps its hash; a test pins that.
- **Every field ends somewhere.** `checkFieldCoverage` and
  `finalizeFieldCoverage` check that each requested field is either completed
  with a finding or explicitly remaining.
- **Arithmetic in code.** Total acreage reads the cited parcel facts: matching
  values from two sources count once, and different values return
  `conflicting-values` instead of a sum (#71). Maximum units is
  `floor(density × acres)`. Each derived fact records its assumptions and a
  calculation version.

### 6.3 Verification

`tests/orchestration/packet-ingestion.test.ts` covers repeated writes, batch
order, malformed input, an interrupted write on a real filesystem, the
precondition, conflicts with tolerance and units, and resolution history.
`tests/calculations/acreage.test.ts`, `units.test.ts`, and
`tests/orchestration/field-completion.test.ts` cover the arithmetic and
coverage. The evaluation runner does not call the assemblage acreage and
unit helpers yet, so the Sanger run reports each parcel's acreage but no
four-parcel total.

## 7. PB-033: Standards normalization and deterministic density (Kamal)

PRs #56, #73, #74 · Code: `src/orchestration/standards-stage.ts`,
`src/calculations/standards-normalize.ts`, `src/calculations/standards.ts` ·
Docs: `docs/development-standards.md`

### 7.1 Overview

PB-033 is the Development Standards Agent. It turns the zoning code's quoted
standards (PB-029) into values: density, minimum lot size, setbacks, height,
and lot coverage. A model reads the passage, and code checks the reading
against the source before anything is stored. Where the number can be
computed directly, code computes it and no model is asked.

### 7.2 Implementation

- **One request per field.** `runStandardsSynthesis` refuses to run until
  PB-029's quotations are stored, sends one bounded model request per
  `standards.*` field, rejects a reading based only on a waiver, and adopts
  the result through PB-021.
- **A check before adoption.** `normalizeDevelopmentStandard` is plain code
  that checks a model's value against the quoted AE column of Table 2-3 for
  seven fields, and recognizes the zone's spellings (AE, AE-20, AE20). It runs
  before adoption because the store is append-only: a wrong value cannot be
  taken back later.
- **Lot coverage stays open.** Table 2-3 gives "None (10)" for the AE zone,
  and footnote 10 is not in the saved source. The engine will not turn that
  into 0 or "not applicable" without a person, so the field is always left
  remaining.
- **Density computed, not asked (#74).** `ingestDeterministicDensity` reads the
  quoted density provision and computes one unit per 20 acres, 0.05 dwelling
  units per acre, for AE20 (0.025 for AE-40). It cites the same source and
  page as the quotation. Tests confirm the floor arithmetic: 187 acres gives
  9 units and 200 gives 10.

### 7.3 Verification

`tests/calculations/standards-normalize.test.ts` covers each field's parsing,
the zone spellings, density exactness, and the lot-coverage block.
`tests/orchestration/standards-stage.test.ts` covers the field gate, waivers,
the precondition, adoption, repeated runs, citations, and 13 density cases.
Known limit: `standards.side_setback` maps to the interior side (20 ft); the
street side (35 ft) has no catalog field.

## 8. PB-042 and PB-048: Verified release and diagnostics (Olivia)

PRs #68, #72 · Code: `src/orchestration/verified-release.ts`,
`src/orchestration/diagnostics.ts`, `src/orchestration/checkpoints.ts` · Docs:
`docs/verified-release.md`, `docs/diagnostics.md`

### 8.1 Overview

PB-042 is the engine's final gate. `releaseVerifiedResponse` returns the
response only after every check passes. Otherwise it returns a rejection
naming the check that failed, and keeps every record. PB-048 adds structured
diagnostics and checkpoints, so a reader can tell what ran, what failed, what
was saved, and what to do next.

### 8.2 Implementation

PB-042 runs seven gates in order:

| #   | Gate                  | Checks                                                                                                  |
| --- | --------------------- | ------------------------------------------------------------------------------------------------------- |
| 1   | Workspace context     | The task, request, coverage, and evidence store read back consistently                                  |
| 2   | Release eligibility   | Every requested field is in a final state (PB-040)                                                      |
| 3   | Contract validation   | The response passes the sponsor's output schema (PB-019)                                                |
| 4   | Response invariants   | Every citation resolves in the store, provenance is honest, lists are exact, no local folder path leaks |
| 5   | Claim verification    | The PB-038 record matches the current evidence; only `verified` value claims are released               |
| 6   | Candidate publication | The one write: immutable, named by its hash, safe to repeat                                             |
| 7   | Review                | PB-041's audit and both reviews pass                                                                    |

- **Fails closed.** With no audit reader supplied, a run stops at
  `review-unavailable` with the candidate kept. Nothing pretends an audit
  happened.
- **Fixes from review (#72).** The schema now checks the verification
  reference's hash binding; the leak scan covers derived-method text and
  conflicting candidates; and the published response must be byte-identical
  to the one the gates checked, or the release fails as `snapshot-diverged`.

PB-048, in the same PR:

- **Diagnostic events** at every orchestration boundary, one JSON line each in
  `<workspace>/diagnostics/events.jsonl`, with stable codes, a 24-code error
  list, and a suggested next action for each.
- **Checkpoints** before and after every model request. An interrupted request
  is recovered with its attempt counted, not paid for again blindly.
- **Privacy.** One cleaning pass runs before any write: no absolute paths, no
  prompts or model replies, no control characters. PB-054 later extended the
  path rule to Windows.
- **Optional Langfuse export** for shared traces. If the network fails, the
  events are dropped and the run continues; the local file stays the record.
- **Additive.** With diagnostics off, every stage behaves exactly as before.

### 8.3 Verification

`tests/orchestration/verified-release.test.ts` and
`tests/schemas/release-review.test.ts` cover each gate and each rejection.
The diagnostics, checkpoint, and Langfuse tests check the cleaning against
both the local file and the network payload. `pnpm verified-release:example`
and `pnpm observability:example` run without credentials. The evaluation
runner passes a diagnostics recorder only when Langfuse keys are configured
(section 8.4); with none, the Sanger run writes no diagnostic events.

### 8.4 Langfuse evaluation run tracing (#91)

PR [#91](https://github.com/oleeveeuh/csci401-prebreak/pull/91) · Code:
`src/orchestration/diagnostics-langfuse.ts`,
`src/orchestration/model-call-observer.ts`,
`src/orchestration/run-event-bridge.ts` · Docs:
[team credentials and observability setup](team-observability-setup.md)

PB-048's export becomes a shared view of an evaluation run: one run is one
trace, correlated by the run ID, with the case ID as the session identity and
tags recording dry-run versus live and the committed revision. Teammates
opt in by setting both `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` in the
gitignored `.env` (`LANGFUSE_BASE_URL` selects a region or self-hosted
deployment); with no keys, no client is created and nothing about the run
changes.

- **Coherent run structure.** Run lifecycle, task, stage, extraction,
  synthesis, verification, failure, and completion events share one trace
  identity, with tasks and stages nested so the trace shows the evaluation's
  execution hierarchy rather than a flat event list.
- **Every paid model path.** Synthesis calls and PB-049 passage-support
  review calls are distinct Langfuse generations recording the model,
  timing, outcome, and measured token and estimated-cost usage when the
  provider reports it. Dry runs emit no provider generations.
- **Content-safe.** The exporter sends no prompts, model replies, cited
  passages, stakeholder content, authorization contents, credentials,
  absolute paths, stacks, or raw thrown errors; metadata is bounded and
  sanitized before buffering.
- **Fail-open delivery.** The buffer is bounded and drops lower-severity
  events first; retryable failures get one retry. Export and flush failures
  are counted but never alter the run result. The CLI flushes before exit
  and prints only accepted, sent, rejected, and dropped counts.

Verified without live Claude or Langfuse requests: typecheck, lint, format,
and build pass; a credential-free Sanger dry run completes with
`modelRequests: 0`; tests cover disabled and partial credentials, the OTLP
endpoint and headers, trace and session attributes, hierarchy, synthesis and
support-review generations, redaction, retry and rate-limit handling,
bounded buffering, flush, and fail-open behavior. With credentials
configured, a dry run exported 48 events, all accepted and sent, and remained
a dry run.

## 9. PB-049: Claude passage-support reviewer and release review (Olivia, Rishi)

PRs #79, #80 (Olivia), #87 (Rishi) · Code:
`src/harness/claude-support-reviewer.ts`,
`src/orchestration/review-bundle-reader.ts` · Docs: `docs/pb-049.md`

### 9.1 Overview

PB-038 verification had a slot for a reviewer that judges whether a quoted
passage supports a value, but no reviewer existed, so no claim could ever be
`verified`. PB-049 adds that reviewer, backed by Claude, and connects the
release gate (PB-042) to PB-041's real audit records.

### 9.2 Implementation

- **The reviewer (part A).** One bounded, text-only request per claim. The
  reply must be a verdict (`supports`, `contradicts`, or `insufficient`) with
  a reason. A cut-off, malformed, or tool-using reply fails the call; a
  failure is never turned into a verdict. Requests run in a child process
  with the key only in its environment, and every request is charged to the
  run's PB-014 budget. The reviewer's name and version are part of the
  verification ID.
- **Opt-in.** The reviewer runs only with `--live --support-reviewer`. A dry
  run's records are byte-for-byte what they were before.
- **The release reader (part B).** `EntitlementReviewBundleReader` finds the
  one published audit that matches the release's verification record, and
  one review from each reviewer. Every file is re-hashed. No match, or
  several, is `unavailable`, never a guess. Its tests use real PB-041
  records as fixtures.
- **Correction loops (#87).** After PB-041's correction loop ran several
  rounds, the reader found one audit per round and refused to choose. It now
  follows the loop record to its final round, and reports the loop as
  `complete` or `budget-limited`. It fails closed when two loops end on the
  same verification, or when a loop record is unreadable or forged.

### 9.3 Verification

`tests/harness/claude-support-reviewer.test.ts` covers verdict validation,
HTTP errors, and the budget, using a local loopback server in place of the
provider. `tests/orchestration/review-bundle-reader.test.ts` (8 tests) and
`review-bundle-reader-loop.test.ts` (9 tests) run through the real release
gate; seven deliberately broken loop rules were each caught by a test.

## 10. PB-041: Entitlement audit, correction loop, and Claude judge (Rishi)

PRs #61, #82, #89 · Code: `src/orchestration/entitlement-audit.ts`,
`src/orchestration/audit-correction-loop.ts`, `src/harness/claude-audit-judge.ts`
· Docs: `docs/entitlement-audit.md`

### 10.1 Overview

PB-041 checks the engine's conclusions before release. It turns a
verification record into an audit whose every conclusion links to evidence,
has two reviewers return `pass`, `redo`, or `escalate`, and sends requested
corrections back through bounded retries.

### 10.2 Implementation

- **The audit (phase 1).** Each conclusion is `deterministic`, `observed`, or
  a flagged judgment, linked to its evidence. Sufficiency, limitations,
  questions, and warnings come from fixed rules; framing and recommendations
  are accepted only as flagged judgments. A read-only verifier checks claim
  support, citations, conflicts, parcel and jurisdiction identity, and
  unknowns. Stale inputs are refused. Audits are internal records under
  `audit/`, because the sponsor's contract has no slot for them.
- **The correction loop (#82).** `runCorrectionLoop` audits, reviews, and acts
  on corrections. A research correction reopens the field through PB-018 and
  waits for new research; a wording correction goes to a rewriter. It stops on
  an escalation, after at most 3 rounds by default, when nothing changes, or
  when a retry is refused. Each loop is published as a record that PB-049
  reads.
- **The Claude judge (#89).** `ClaudeAuditJudge` makes one request per
  conclusion, with no tools and no retry; any failure becomes a
  `judge-failed` escalation. `pnpm audit:run` audits a saved run with an
  offline judge by default.

### 10.3 Verification

Phase 1 has 20 tests over a real store, extraction, and verification record,
with 10 deliberately broken rules each caught. The loop's 12 broken rules and
the judge's 5 were each caught. The judge first used a role the runtime's
permission table did not know, so every live request would have been refused
before sending; it now uses the registered `audit` role, and a test sends a
request through the real Claude runtime (with a faked network) to prove it.
**The live audit was not run.** On a dry run no claim is verified, so the
judge has nothing to review; it needs the live run with the support reviewer.

## 11. PB-044: Scoring a run against a reference (Rishi)

PRs #65, #76, #78 · Code: `src/evaluation/score-run.ts`,
`src/evaluation/score-evaluation-run.ts`, `src/evaluation/failure-injection.ts`
· Docs: `docs/run-scoring.md`

### 11.1 Overview

PB-044 measures a run. It scores the output field by field against an
independent reference, keeping accuracy (does it match the reference?)
separate from support (does the cited source back it?). It also injects
failures to see whether the engine recovers without changing or inventing
values.

### 11.2 Implementation

- **The scorecard.** The contract gate is pass or fail on its own. Then
  coverage, accuracy, information the reference has and the run missed,
  citation coverage, and the authority of cited sources. Claims are sorted
  into supported-but-wrong, correct-but-uncited, unsupported, and
  unverifiable. Text matches ignore case and spacing; numbers agree within
  1%. Each disagreement is classified as scope, date, project assumption,
  source change, our error, or possible report error.
- **Whole runs (#76).** `scoreEvaluationRun` scores every task in a PB-043
  run; the reference scores the site task. It refuses a reference whose hash
  differs from the one the run recorded, or one for another case. A failed
  task is still scored, with its fields remaining.
- **Failure injection (#76).** Faults go in through the runner's own extension
  points: a resolver that throws or returns malformed data, a failing model
  runtime, extraction timeouts, and an abort followed by a restart. Each
  faulted run is compared with a clean one, field by field. On the Sanger dry
  run, no injected fault changed or invented a value, and a restart after an
  abort reproduced the clean run exactly. Three weaknesses showed:
  - a resolver that cannot be built failed the whole task, losing 17 answers
    that other stages had produced. Fixed in the runner (#93): the stage is
    recorded `failed` and the task goes on, so it now costs only its own
    fields;
  - when the zoning stage fails, `land_use.base_zoning_name` loses its value
    but its recorded reason does not name the failed stage;
  - the finding rules never mark a field `unavailable`, so a field whose
    source failed shows as `remaining`, the same as one never attempted.
- **#78** made those tests independent of which optional source files a
  checkout has.
- **Disagreement classifications.** `examples/evaluation/sanger-run-01/classifications.json`
  classifies the three disagreements in section 17 for the scorer's
  comparison table. It holds no text or values from the report.

### 11.3 Verification

18 tests for phase 1 and 23 for phase 2, with 12 and 14 deliberately broken
rules each caught. Section 17 uses this scorer.

## 12. PB-050: Claude answer limits for live runs (Jin)

PR #83 · Code: `src/harness/claude-config.ts`, `src/harness/claude-adapter.ts`,
`src/evaluation/run-case.ts` · Docs: `docs/evaluation-run.md`,
`docs/claude-integration.md`

### 12.1 Overview

In live mode the engine asks Claude to read the quoted provisions and fill in
fields such as setbacks and allowed uses. The reply must repeat back the
facts, sources, and passages it was given, so even the shortest valid reply
is long: about 6,900 tokens for allowed uses. The output limit was 2,048
tokens, so replies would have been cut off, failed validation, and still been
billed. PB-050 makes sure a paid reply fits and is kept.

### 12.2 Implementation

- **Output limit.** Synthesis requests may now use up to 16,384 output tokens,
  with 120 seconds to arrive. The configuration schema caps the limit at
  16,384, because the request is not streamed and longer replies risk a
  timeout. The runner and the run record read the same constant, so the limit
  that was used is the limit that is recorded.
- **Effort.** Every request sets `output_config.effort` to `low`. This model
  defaults to high effort, and its thinking counts toward the same token
  limit, so low effort leaves the room for the answer.
- **Null usage counts.** The API may return `null` for some token counts in
  its usage report. The adapter treated that as an error and would have
  discarded a reply that had already been paid for. It now reads `null` as
  zero.
- **Cost bound in the docs.** The runner reserves, before each request, the
  most that request could cost. In live mode it sends 8 synthesis requests,
  which can reserve at most about $1.73, or about $2.24 with the 12
  support-review calls. That is under half of the $5 per-run ceiling.

### 12.3 Verification

Tests in `tests/harness/claude-adapter.test.ts` check that the request body
carries effort `low` and no thinking setting, that the 16,384 cap is sent,
that the configuration rejects values outside its bounds, and that `null` in
each usage field, alone and all at once, is accepted.
`tests/evaluation/run-case.test.ts` checks that the default limits are used
and recorded. No live request was sent to test this card.

## 13. PB-051: Support-reviewer hardening (Ian)

PR #85 · Code: `src/harness/claude-support-reviewer.ts`,
`src/evidence/verify-claims.ts` · Docs: `docs/pb-049.md`,
`docs/claim-verification.md`

### 13.1 Overview

PB-051 prepares the PB-049 reviewer for the paid run. Before it, one failed
review call failed the whole site task and no verification record was
written. Now a failed call costs only that one claim's review, and replies
are read more tolerantly.

### 13.2 Implementation

- **Request.** Effort `low` and an output cap of 2,048 tokens, as PB-050 does
  for synthesis.
- **Tolerant reading.** The verdict is read from the first `{` to the last
  `}`, so a reply in a code fence or with a leading sentence still counts.
  The verdict schema itself is unchanged and strict.
- **Null usage counts** are read as zero.
- **Failures cost money too.** A failed call is charged to the run's shared
  budget: its measured usage, or its reservation if none was reported.
- **No leaks.** The child process reports a failure by exit code only, and its
  error output is not collected. A key that is not one clean line is refused
  before anything starts. Every failure has one fixed category, and after a
  key or budget failure no further call is sent.
- **One claim, not the task.** A failed review leaves that claim
  `unverifiable`, with a note naming the failure. The other claims are still
  reviewed, the record is still written, and the counts appear in its
  limitations and the run's failures metric. The task stays `completed`.

### 13.3 Verification

`tests/harness/claude-support-reviewer.test.ts`,
`tests/evidence/verify-claims.test.ts`, and `tests/evaluation/run-case.test.ts`
cover each failure category, the budget charge, and the one-claim rule, using
a local loopback server. Records made without a reviewer, or where every
review succeeds, are byte-identical to before.

## 14. PB-052: Standards adoption and honest run accounting (Kamal)

PR #88 · Code: `src/evaluation/run-case.ts`,
`src/orchestration/standards-stage.ts` · Docs: `docs/evaluation-run.md`

### 14.1 Overview

PB-052 connects the PB-033 standards work to the runner correctly and makes
the run record count requests and failures honestly. Its main effect on cost:
the live run sends 8 standards and zoning requests instead of 10.

### 14.2 Implementation

- **The zone reaches the standards step.** The runner passes PB-028's zoning
  code (AE20) to PB-033, so the normalization check and the density
  calculation know which column of Table 2-3 to read.
- **No request that cannot succeed.** `standards.max_lot_coverage` is checked
  before launch, and because its footnote is missing it is refused with no
  request sent. `standards.max_density` is skipped when its computed value is
  already stored.
- **Honest counts.** `modelRequests` counts only requests that were launched.
  A per-field failure adds to `failures` and is listed in the new
  `failedFieldIds`.

### 14.3 Verification

New tests in `tests/orchestration/standards-stage.test.ts` and
`tests/evaluation/run-case.test.ts` cover the pre-launch refusal, the density
skip, request counting, and failure accounting.

## 15. PB-054: Windows path redaction (Jin)

PR #86 · Code: `src/orchestration/diagnostics.ts`,
`src/orchestration/verified-release.ts` · Docs: `docs/diagnostics.md`

### 15.1 Overview

The engine writes diagnostics and run records that the team may share.
Before release it replaces the run's local folder path with a placeholder,
because the path can show a username and how a machine is laid out, and the
release gate refuses output that still contains it. Both checks only
understood macOS and Linux paths such as `/home/student/...`. On Windows the
same path can be written several ways, so it could slip through, and three
tests failed on Windows machines.

### 15.2 Implementation

- **Every Windows spelling.** For a Windows path the code builds a pattern
  that matches backslashes or forward slashes, the doubled backslashes JSON
  writes, any letter case, and network paths (`\\server\share`). Regex
  characters in folder names are escaped.
- **One shared check.** `containsPath` is used by both the redaction and the
  release gate's leak check, so the two cannot disagree about what counts as
  the path.
- **No change elsewhere.** macOS and Linux paths are handled exactly as
  before.

### 15.3 Verification

Nine new cases in `tests/orchestration/diagnostics.test.ts` use a fixed
Windows path and cover each spelling: separators, JSON doubling, case,
network paths, regex characters, nested detail, and `containsPath`. All nine
fail on the previous code. The three Windows-only failures in the
diagnostics and verified-release tests now pass.

## 16. Run results

### 16.1 Dry run (no model calls)

A dry run sends no model requests and costs nothing. It runs every
deterministic stage, plans the model requests, and writes the full output.
These figures are from a dry run on `main` at `59fa804` on a machine with all
15 sources present and `verified`.

| Task              | Status    | Fields attempted | Remaining | Stages                                          |
| ----------------- | --------- | ---------------- | --------- | ----------------------------------------------- |
| Site (332-100-04) | completed | 10 of 22         | 12        | PB-024 to PB-029 all found                      |
| Parcel 332-080-39 | completed | 4 of 7           | 3         | PB-024, PB-025, PB-026 found; no zoning sources |
| Parcel 332-100-22 | completed | 4 of 7           | 3         | Same                                            |
| Parcel 332-100-23 | completed | 4 of 7           | 3         | Same                                            |

- **Site fields with a value:** `parcel.apn`, `parcel.gross_acres` (78.76),
  `parcel.county`, `parcel.state`, `parcel.boundary`,
  `jurisdiction.planning_agency`, `land_use.base_zoning_code` (AE20),
  `land_use.base_zoning_name` (Exclusive Agricultural),
  `standards.max_density` (0.05 dwelling units per acre, computed in code),
  and `physical.flood_zone` (Zone X).
- **Citations:** every value cites a source in the same output (10 of 10 on
  the site, 4 of 4 on each parcel). The sources cited are agency databases,
  primary documents, and the municipal code.
- **Contract:** all four outputs pass the sponsor's output schema.
- **Conflicts:** none. Where two sources give the APN, they agree.
- **Repeatable:** two dry runs on the same commit produced byte-identical
  results and verification records for all four tasks.
- **Planned model requests:** 10 on the site task. In live mode 8 are sent,
  because `max_density` is already computed and `max_lot_coverage` is refused
  before launch.
- **Verification:** with no reviewer, claims are recorded `unverifiable`, as
  the run record's limitations explain.
- **Run time:** about one second after the first build.

### 16.2 Live run

The pipeline is ready for the final run with Claude. The dry run passes with
all 15 sources verified, and the paid run is capped at about $2.24 against the
$5 ceiling: 8 synthesis requests, plus 12 review requests with the support
reviewer. It will be run once the team confirms who runs it and approves the
spend. Until then, sections 17 and 18 report the dry run.

## 17. Evaluation against the consultant report

PB-044 scores the run against a private reference file transcribed from the
consulting report. The file is kept out of git, and the comparison below
gives results only, not the report's text. The report covers the site parcel
only, so only the site task is compared.

On the dry run:

- **Agree (6):** `parcel.apn`, `parcel.county`, `parcel.state`,
  `land_use.base_zoning_code`, `land_use.base_zoning_name`,
  `standards.max_density`.
- **Disagree (3):**
  - `parcel.gross_acres`: the engine computes 78.76 acres from the County
    layer's outline, and the report gives a round figure.
  - `jurisdiction.planning_agency`: the engine says "Fresno County", and the
    report names the County department. A difference in naming level, not in
    substance.
  - `physical.flood_zone`: the engine gives FEMA's full label, "Zone X (area
    of minimal flood hazard)", and the report gives "Zone X". The same zone,
    worded differently.

  All three are classified `scope` (a difference of precision or naming, not
  of substance) in `examples/evaluation/sanger-run-01/classifications.json`,
  which the scorer shows in its comparison table.

- **Answered by the report, not by the run (11):** ownership, controlling
  entity, sphere of influence, General Plan designation, overlays, and the
  `standards.*` fields other than density. Most of these have no saved
  machine-readable source (section 4.3), and the standards fields are the
  ones the live run's model requests would answer.

## 18. Success criteria

Checked against the criteria set in D5 section 19.5.

| Criterion                                                                | Result on the dry run                                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Every Tier 1 field has a cited value or an explicit status with a reason | Partly. 10 site fields have cited values; the other 12 are `remaining` with a reason in the run record |
| At least one real conflict kept, or both sources shown to agree          | Met by agreement: the APN's two sources agree. No conflict arose                                       |
| No finding cites the report or a fixture                                 | Met. Every citation is a PB-046 public source                                                          |
| Deterministic artifacts byte-identical on rerun                          | Met (section 16.1)                                                                                     |
| Verification verdicts shown per field, `unverifiable` explained          | Met. Without a reviewer every claim is `unverifiable`, and the record says why                         |
| Run cost recorded within the authorized ceiling                          | Not yet measured: the paid run has not been made                                                       |

## 19. Known limitations

- **No discovery.** The engine cannot yet research a new property: sources
  were collected by hand. Live source retrieval (PB-039's retrieval slice) is
  not built, and the Claude route has no tool loop for web tools.
- **Model answers do not reach the output yet.** Fields answered by the paid
  synthesis requests are recorded per field in the run record and the
  evidence store, but the result snapshot still comes from the fixed finding
  rules. Coverage in the scorecard stays the same until PB-040's field
  discipline replaces them.
- **Allowed uses.** The standards check that runs before a model value is
  adopted does not recognize `standards.allowed_uses`, so a value the model
  returns for it is rejected.
- **An interrupted live run is not resumed.** It leaves an `interrupted`
  record, and its authorization counts as used once a request was sent, so
  finishing needs a new authorization and a new run. Running the same
  authorization twice is refused (#93).
- **The live audit was not run.** It needs the live run with the support
  reviewer, because on a dry run no claim is verified and the judge has
  nothing to review.
- **Gaps in the public data:** ownership is not online, the General Plan is
  PDF maps only, and there is no County Williamson Act field to compare with
  the State's layer.

## 20. Conclusion and recommendation

Deliverable 6 runs the engine end to end on a real property. From supplied
public records it produces contract-valid, fully cited output for all four
parcels, repeatably, with arithmetic in code rather than from a model, and
with every unanswered field left honestly open instead of guessed. Where it
answers, it mostly agrees with a professional due-diligence report; the three
disagreements are a measurement difference and two differences of wording.

Where it falls short is coverage and discovery: about half the site's fields
need either a source the public data does not provide or the model step,
whose answers do not yet reach the output.

### Recommendation

We do not have Prebreak's current pipeline, so this comparison is against the
consulting report, not against Prebreak's own output.

Where this approach is stronger:

- **Every value can be checked.** Each value cites a saved, hashed source and
  a page or record, so a reviewer can open the exact passage.
- **It does not guess.** Arithmetic is code, disagreements are kept as
  conflicts, and a field without a source stays open with a reason.
- **Failures are visible.** Failed stages, refused requests, and failed
  reviews are recorded and counted, and injected faults did not change or
  invent values.
- **It is cheap to repeat.** The deterministic run costs nothing and gives
  byte-identical results; the model step is bounded at a few dollars.

Where the consulting report is stronger:

- It covers the fields public machine-readable data does not answer:
  ownership, General Plan designation, overlays, and the annexation path.
- It reads the code as a whole, for example in judging what a use or a
  footnote means, where the engine leaves the field open.

What Prebreak could adopt now, independent of the rest of the engine:

1. **The source manifest:** URL, retrieval time, hash, and licence for every
   source, checked before each run.
2. **Arithmetic in code**, with each derived value recording its inputs and
   calculation version.
3. **The release gate:** no value is released unless its citation resolves
   and its claim verification is current.
4. **Conflicts kept, not resolved silently**, with any later resolution
   recorded beside the original.
