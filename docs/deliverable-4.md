# Deliverable 4

Deliverable 3 delivered the request contract, field catalog, finding format,
fixtures, and input adapter (see [the Deliverable 3 handoff](deliverable-3-integration.md)).
Deliverable 4 builds the engine's working foundation on top of it: the
research workspace, per-field progress tracking, execution budgets, the
Workspace Lead, delegation rules, and retry and resume.

**The deliverable is what is on `main`.** Every card below is merged.

## Status by card

| Card            | What it adds                                         | Owner  | Merged in                          | Docs                                                                                                                                             |
| --------------- | ---------------------------------------------------- | ------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| PB-009          | Internal document manifest                           | Olivia | #13 (fixes #18, #19, #20)          | [document-manifest.md](document-manifest.md)                                                                                                     |
| PB-010          | Stakeholder research workspace                       | Olivia | #14 (fixes #16, #17)               | [stakeholder-workspace.md](stakeholder-workspace.md)                                                                                             |
| PB-011          | Requested-field coverage                             | Jin    | #22                                | [field-coverage.md](field-coverage.md)                                                                                                           |
| PB-012          | Harness adapter boundary                             | Kamal  | #23                                |                                                                                                                                                  |
| PB-013          | Harness adapter completion                           | Kamal  | #30                                |                                                                                                                                                  |
| PB-014          | Execution budget                                     | Jin    | #21 (follow-ups #24 by Rishi, #32) | [execution-budget.md](execution-budget.md)                                                                                                       |
| PB-015          | Role-specific tool permissions                       | Olivia | #28                                | [tool-permissions.md](tool-permissions.md)                                                                                                       |
| PB-016          | Workspace Lead                                       | Rishi  | #25                                | [workspace-lead.md](workspace-lead.md)                                                                                                           |
| PB-017          | Only the Lead delegates, one level deep              | Rishi  | #26, #27                           | [delegation-depth.md](delegation-depth.md)                                                                                                       |
| PB-018          | Retry and resume                                     | Rishi  | #31 (fix #34)                      | [retry-resume.md](retry-resume.md)                                                                                                               |
| PB-019 – PB-021 | Research results, document text extraction, evidence | Ian    | with #29                           | [research-result-export.md](research-result-export.md), [document-extraction.md](document-extraction.md), [evidence-store.md](evidence-store.md) |
| PB-022 – PB-024 | Document dispatch, OCR, subject location             | Olivia | #29                                | [document-dispatch.md](document-dispatch.md), [document-ocr.md](document-ocr.md), [subject-location.md](subject-location.md)                     |

## How to verify

```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm build && pnpm test
pnpm workspace:example
```

On `main` at `4d6b0ef` (October 19, 2026), GitHub CI passes every check on
Linux. Locally, typecheck, lint, build and formatting pass, and
`pnpm workspace:example` runs the Workspace Lead skeleton end to end against
the credential-free mock runtime.

On Windows, three tests fail for platform reasons only; all three pass on CI:

- `tests/harness/verify-installation.test.ts` ("passes an explicit child
  environment through…") expects `/` in a home path.
- `tests/orchestration/lead-resume.test.ts` ("retries one remaining field…")
  skips files by `/`-separated name, but builds the names with Windows `\`.
- `tests/tools/typed-writers.test.ts` ("never overwrites through a symlinked
  file name") can't create a symlink without Windows admin rights or Developer
  Mode (`EPERM`).

## PB-011: requested-field coverage (Jin)

**What it does.** A request names the fields it wants. Coverage keeps one
internal record per requested field, saying where that field's research
stands. Unrequested catalog fields get no record, so nothing schedules them.
Each record copies the field's domain and value kind from the PB-005 catalog.

**Internal states.** `pending` → `assigned` → `attempted` → `completed`, with
`remaining` for fields left unfinished when a run stops. Only allowed moves are
accepted (`COVERAGE_TRANSITIONS`), and completing a field requires the
finished finding's status.

**Key decisions.**

- **Internal states never reach the output.** They are not finding statuses,
  and the `Finding` schema rejects them. The output sees coverage only as two
  lists: `completed` fields go into `attemptedFieldIds`, everything else into
  `remainingFieldIds`. A field researched without a finished finding stays
  remaining, so unfinished research is never presented as finished.
- **`coverage/field-coverage.json` is the source of truth** for each field's
  state. PB-010's lists in `plan/research-state.json` are the snapshot taken
  when the workspace was created.
- **`completed` and `remaining` are final within one run.** Reopening them is
  an explicit step (`reopenFields`, added for PB-018 in #31), not an ordinary
  move.
- **Existing findings in the request** leave a field `pending`, with the
  existing finding's status noted on its record. This is provisional until the
  sponsor says whether a resumed run should skip, re-check, or only reuse them.

**Where.** `src/schemas/field-coverage.ts`, `src/orchestration/field-coverage.ts`.

**Tests.** 39: `tests/schemas/field-coverage.test.ts` (10) and
`tests/orchestration/field-coverage.test.ts` (29). They include "coverage count
equals `requestedFieldIds` length", "internal states never appear as a finding
status", and rebuilding the sponsor example's attempted and remaining fields
from coverage.

## PB-014: execution budget (Jin)

**What it does.** Every run is bounded by six hard limits: research rounds,
delegation depth (exactly one level below the Lead), tokens, tool calls,
elapsed time, and estimated cost. When a limit is reached, the run stops and
records which limit stopped it.

**How it works.**

- `resolveBudgetLimits(overrides)` applies a run's overrides to safe defaults
  and validates the result. Invalid limits are rejected.
- `BudgetController` tracks usage during the run: `startRound()` counts
  research rounds, `record()` adds tokens, tool calls, time and cost, and
  `remaining()` shows what is left.
- Reaching a limit throws `BudgetError` carrying a **limitation record**: which
  limit, its value, the usage that crossed it, all totals, and a timestamp.
  After that no new round can start.
- The Workspace Lead saves a run stopped by its budget as `budget-exhausted`,
  with the limitation record in the run record (`RunRecord.limitations`), and
  writes no research result for the stopped work.
- Follow-ups: #24 (Rishi) lets a budget continue across Workspace Lead calls
  (`resumeState()` / `resumeFrom`); #32 documents exactly what `record()` does
  after each kind of limit.

**Where.** `src/orchestration/budget-controller.ts`, `src/schemas/run-record.ts`,
`src/orchestration/workspace-lead.ts`.

**Tests.** `tests/orchestration/budget.test.ts` (37),
`tests/schemas/run-record.test.ts` (6), and a budget-exhausted run in
`tests/orchestration/workspace-lead.test.ts`.

## PB-009: document manifest (Olivia)

_To be written by Olivia._

## PB-010: stakeholder workspace (Olivia)

_To be written by Olivia._

## PB-012 and PB-013: harness adapter (Kamal)

_To be written by Kamal._

## PB-015: role permissions (Olivia)

_To be written by Olivia._

## PB-016 – PB-018: Workspace Lead, delegation, retry and resume (Rishi)

_To be written by Rishi._

## PB-019 – PB-021: results, extraction, evidence (Ian)

### PB-019: research-result assembly and export

**What it does.** Builds the engine's `ResearchOutput` from prepared findings
and PB-011 coverage, using the PB-004 finding/output schemas and PB-005
catalog. The response contains findings, their sources, attempted and
remaining field IDs, and supporting artifact paths. Prebreak still owns
final dossier assembly and publication.

**How it works.**

- `buildResearchResult(request, coverage, prepared)` is a pure builder. Task
  IDs must agree, and coverage must match the request's selected fields and
  catalog metadata. Every completed field needs a finding with the same
  status; unfinished fields cannot carry exported findings.
- PB-011's mapping determines the public field lists: completed fields go
  into `attemptedFieldIds`, and all others go into `remainingFieldIds`.
  A finished outcome can be a conflict or limitation such as
  `requires-document`; completion does not require a single factual value.
- Existing output validation checks value kinds and source references. The
  builder also rejects duplicate patch IDs, inconsistent reuse of source
  IDs, and conflicts whose overall citations omit a candidate's sources.
- `saveResearchResult` reads the saved workspace and current coverage,
  checks that supporting artifacts are readable, and publishes
  `output/research-result-<sha256>.json`. The internal envelope records the
  task, request hash, coverage snapshot, and public output.
  `readResearchResult` validates the hash and saved coverage, so an earlier
  export remains readable after current coverage advances.

**Key decisions.** Findings and the summary are explicitly supplied by the
caller. The exporter validates consistency; it does not conduct research or
independently verify claims. Identical saves reuse the same artifact, while
changed results preserve earlier exports under different names.

**Where.** `src/output/research-result.ts`; API and examples in
[research-result-export.md](research-result-export.md).

**Tests.** `tests/output/research-result.test.ts` (19): complete and partial
fixtures, empty progress, conflicts, task/scope/coverage mismatches, citation
failures, and immutable save/reload with the original inputs preserved.

### PB-020: document text extraction and provenance

**What it does.** Extracts text from supplied PDF, plain-text, Markdown, CSV,
and JSON documents while preserving the PB-009 document identity, original
byte hash, and page or line location. The extracted text is a separate
derived artifact; originals and the intake manifest are unchanged.

**How it works.**

- `extractDocument` reuses PB-009's bounded `readReferencedDocument` reader.
  It compares the bytes' SHA-256 and size with the saved manifest before
  parsing that same buffer. Changed bytes produce `source-changed` with no
  extracted text; a new document version needs a new intake baseline.
- Strict UTF-8 decoding produces physical-line segments for text formats;
  JSON must also parse. PDF.js (`pdfjs-dist@6.4.299`) runs in a terminable
  worker and produces text segments by page. Each segment has a stable ID
  based on the document identity, original hash, method/version, and location.
- Results retain the baseline entry, observed hash, parser version, whether
  parsing was attempted, segments, and explicit outcomes. Missing,
  unreadable, unsupported, corrupt, encrypted, empty, changed, and
  limit-exceeded documents stay visible. Textless PDF pages with recognized
  raster-image operators are flagged `ocr-needed` for the later PB-023 stage.
- `extractWorkspaceDocuments` validates the task and saves
  `research/extractions/extraction-<sha256>.json`, bound to the saved manifest.
  `readDocumentExtractions` verifies the artifact's hash, task, and baseline.

**Key decisions.** Default bounds are 64 MiB per input, 100 PDF pages,
1,000,000 characters, 10,000 segments, and a 10-second PDF deadline, with at
most 100 documents per workspace invocation. Exceeding a bound is explicit;
truncated output is not labelled successful. PDF text ordering follows the
parser, and CSV/JSON extraction does not interpret fields as property facts.
PB-020 does not perform OCR or support Office/CAD files. PDF worker heap
limits do not fully bound native/image memory; parsing still requires an OS
sandbox. Extracted text requires later interpretation and verification.

**Where.** `src/documents/extraction.ts`, `src/documents/pdf-worker.mjs`,
and the shared reader in `src/orchestration/document-manifest.ts`; details in
[document-extraction.md](document-extraction.md).

**Tests.** `tests/documents/extraction.test.ts` (15): supported text formats,
synthetic text/blank/image/password-required PDFs, corrupt and changed files,
path containment, bounds, and persistence. The fixtures do not substitute
for the sponsor's missing example PDF. PB-009's existing configurable read
limit is preserved; the extraction phase applies its own ceiling.

### PB-021: evidence persistence and output preparation

**What it does.** Saves and reloads task-scoped proposed facts, sources,
evidence items, conflicts, specialist assignments, and Research Packets.
It preserves their provenance and limitations and provides an explicit
conversion step into PB-019-compatible prepared results.

**How it works.**

- `appendEvidence` validates the batch, indexes nested packet/evidence
  records, and merges by ID. Identical records collapse; different content
  under the same ID rejects the append. Facts must cite known sources,
  evidence must concern requested fields, conflicts must reference evidence
  on the same field, and packets must match registered assignments.
- An exclusive writer lock protects each append. Transactions are published
  under `evidence/store-1/transactions/<sequence>-<sha256>.json`, recording
  the request hash, batch hash, and previous transaction hash. Exact repeated
  batches return their earlier transaction instead of duplicating state.
  `readEvidenceStore` checks and replays the committed history; incomplete
  temporary files are ignored.
- `prepareEvidenceOutput` requires caller-supplied findings, selected
  evidence/packet IDs, typed value mappings, and a rationale. Public source
  metadata is supplied separately, so internal authority classification does
  not silently become a source type or `primary` flag. Recorded conflicts
  must retain their evidence and competing values; limitations need a packet
  with the corresponding resolution status.
- Preparation saves `evidence/prepared-<sha256>.json` with the decisions,
  patch, and evidence-state hash. It returns patches and supporting paths;
  the caller supplies the summary and updates coverage before PB-019 export.

**Key decisions.** Stored proposals and schema-valid findings are not
independently verified facts. The store does not choose conflict winners or
schedule research/resume work. Evidence, coverage, and export remain separate
operations owned by the caller. A stale evidence-writer lock requires
inspection rather than automatic reclamation. Initial limits are 10,000
transactions and 16 MiB per transaction, with full replay on reads.

**Where.** `src/evidence/store.ts`, `src/evidence/prepare-output.ts`, and
the existing evidence/Research Packet schemas; details in
[evidence-store.md](evidence-store.md).

**Tests.** `tests/evidence/store.test.ts` (27): record contracts, replay and
retries, identity collisions, reference/task checks, conflict preservation,
interrupted writes and locks, altered artifacts, missing public metadata,
and explicit finding conversion.

**Shared storage and demonstration.** All three features use
`src/orchestration/task-artifacts.ts` to validate the saved task, bound
artifact reads/writes, and publish complete immutable JSON files without
replacement. `tests/workspace/task-artifacts.test.ts` adds 3 tests, bringing
the total for these features and their shared helper to 64.
`scripts/demo-integrated-artifacts.mjs` connects extraction, evidence,
explicit preparation, coverage, export, and reload using synthetic inputs.
It checks that both conflicting zoning values survive and that the original
document and manifest remain unchanged. The demonstration makes the caller's
handoffs explicit; connecting the Lead's accepted packets to evidence and
export is still separate integration work. Non-text value encodings,
controls/authority-search shapes, and prior-finding handling retain their
existing provisional definitions.

## PB-022 – PB-024: dispatch, OCR, subject location (Olivia)

_To be written by Olivia._

## Known limitations

- **The cost limit cannot trigger yet.** The budget counts only cost that
  callers report, and the harness does not report one.
- **Elapsed time is reported, not measured.** The budget adds the time callers
  report and counts usage when a subagent returns, so it cannot stop a
  subagent mid-task. The harness SDK has no per-run timeout either, so a
  subagent's time limit is only recorded (`elapsedLimitExceeded`, PB-013).
- **No live harness run.** Tests use the mock runtime or a fake client; live
  DeepSeek behavior needs an API key and is not exercised by automated tests.
- **The default budget limits are the team's choice**, not yet confirmed by
  the sponsor.
- **How existing findings affect a resumed run** awaits the sponsor's answer
  (see PB-011 above).
- **The older Workspace Lead skeleton** (`runWorkspaceLeadSkeleton`) still
  plans from the legacy development catalog fixture, not the sponsor catalog.
