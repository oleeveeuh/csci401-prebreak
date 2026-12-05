# Evaluation runner (PB-043)

One command that takes an evaluation case through the engine and leaves a
record PB-044 can score. A case is a directory such as
`examples/evaluation/sanger-run-01/`: `requests/*.json` (one stakeholder
request per task) and `sources.manifest.json` (the saved public records, with
URL, retrieval time, SHA-256, publisher, as-of date, licence, and whether the
file is in git). The runner lives in `src/evaluation/run-case.ts`; the CLI is
`scripts/run-evaluation-case.mjs`.

```bash
pnpm build
pnpm evaluation:run                                                  # Sanger case, dry run
pnpm evaluation:run -- --reference tmp/sanger-reference.json       # record the reference's hash
pnpm evaluation:run -- --live --authorization authorization.sanger-run-01.json
pnpm evaluation:run -- --live --authorization authorization.sanger-run-01.json --support-reviewer
```

The last form is PB-049's full live step (see [docs/pb-049.md](pb-049.md)
for the authorization recipe and what the reviewer adds).

Run it under plain `node` on the compiled build, as the PB-047 doc says: under
`tsx` the PDF worker runs out of heap on the 138-page Article 2 ordinance.

## What "both systems" means

We cannot execute the comparison system. The stakeholder's consulting report is
that system's output, and we have no way to run it. "Both systems" here means:

1. **Our engine's run** over the case, saved per task as a stakeholder
   workspace with its PB-019 result snapshot and PB-038 verification record.
2. **A comparison-record slot** that points at a PB-044 `RunReference` file a
   person transcribes later from the private report. The runner records the
   file's path and SHA-256 and that the comparison system was
   `not-executed; reference supplied externally`. The engine never reads the
   file's contents, and the file is never committed.

The record says this in `comparison` and in `limitations`, so a reader cannot
mistake the run for a head-to-head execution.

## What the runner does, per request

In file order (`request-p1.json`, `request-p2.json`, `request-p3.json`,
`request-site.json` for Sanger):

1. `buildDocumentManifestFromRequest` + `initializeStakeholderWorkspace` under
   `workspaces/` in the run directory. Requests are loaded unchanged.
2. PB-020 `extractWorkspaceDocuments` with `maxPages: 500` (Article 2 has 138
   pages; the default limit is 100). It runs even for a request without
   documents, because PB-038 binds to an extraction snapshot.
3. PB-024, PB-025, PB-026, PB-028 on the case's resolvers, then PB-029 when the
   request asks for any `land_use.*` or `standards.*` field. PB-029's
   `zoningDistricts` come from PB-028's `land_use.base_zoning_code` proposals,
   falling back to the case configuration (`['AE20']` for Sanger). The first
   district is also passed to `runStandardsSynthesis` as `zoneDesignation` for
   normalization gating and deterministic density arithmetic.
4. After each stage, `limitToRequested` drops evidence for unrequested fields
   and `ingestResearchBatch('stage-proposals')` (PB-039) stores the batch.
5. `runLandUseSynthesis` (PB-032) for requested `land_use.*` fields and
   `runStandardsSynthesis` (PB-033) for requested `standards.*` fields, from
   the PB-028 and PB-029 outcomes. In dry-run mode both plan their assignments
   (bytes, evidence count, hash) and launch nothing. In live mode they launch
   on the supplied runtime and adopt validated results with
   `adoptLandUseResult`, the function `ingestResearchBatch('land-use-result')`
   wraps; PB-039's precondition holds because every stage batch was ingested
   first. The steps expose no hook to route adoption through PB-039 itself.
   Two gates run before any paid launch in `runStandardsSynthesis`:
   (a) `standards.max_lot_coverage` is always blocked pre-launch because
   Table 2-3's footnote (10) is absent from the saved source, so its
   normalization is always `indeterminate`; and
   (b) `standards.max_density` is skipped when `ingestDeterministicDensity`
   has already written arithmetic evidence into the store from the AE-zone
   formula, and `standards.allowed_uses` when `ingestUseTable` (PB-059) has
   written its list. Neither gate fires in dry-run mode.
6. Fields no stage covers get a per-field reason: `no producing stage or
resolver: ...`, with the case note (ownership, general plan, overlays,
   sphere for Sanger), the GIS coverage gap, or the
   stage's `unavailable`/`not-found` note. `services.*` fields say that this
   case has no PB-027 resolver, so PB-034 cannot run.
7. `decideFindings` over the store, excluding PB-029 quotation evidence (the
   rule Jin's fixture driver applies; PB-040 may replace it), then
   `prepareEvidenceOutput`, PB-011 coverage transitions, `saveResearchResult`,
   and `readResearchResult` to prove the snapshot reads back.
8. `verifyTaskClaims` with `verifiedOn` = the run date, no reviewer, and the
   case's saved-record reader (PB-058; `sangerSavedRecordReader` for Sanger).
   No document passage is `verified`. A value read from a saved lookup record
   (parcels, zoning, city limits, FEMA) is `verified` when the reader
   re-derives the same value from the hash-checked record, with basis
   `saved-record`. A value only the request supplied (`parcel.state`) stays
   `unverifiable` with basis `request`. The record says all of this. Each
   `standards.allowed_uses` item is checked the same way, against its
   Table 2-2 cell (see below). The runner also injects PB-033's density
   re-deriver (PB-057, `deterministicDensityRederiver`): the computed
   `standards.max_density` is `verified` with basis `derivation` when the
   density rule, re-run from the stored quotation and zone code, gives the
   same value. A quotation whose value is its whole passage, with no typed
   value, is checked for source and
   wording only and does not set its field's verdict.
9. `assemblage.json` links the task IDs with roles `anchor` (the configured
   anchor request file, `request-site.json`) and `identity`.

A stage that throws, including one whose resolver cannot be built, is
recorded `failed` with its error and counted; the task goes on without it,
and the fields that stage serves name the failure in their reasons. The run
ends `failed-partial`. PB-024 is the exception: every later stage needs its
location, so a PB-024 failure fails the task, and the run continues with the
next request.
An `EvaluationInterrupt` (or an aborted `signal`) stops the run at once; the
record is written with status `interrupted` and the error, and `events.jsonl`
shows which stages completed.

## Layout

```
tmp/evaluation/<caseId>/<runId>/
  run-record.json          evaluation-run-1, rewritten after every stage
  events.jsonl             one line per event, appended as the run goes
  assemblage.json          evaluation-assemblage-1: task IDs and roles
  live-attempt.json        live mode only: written before the first launch
  live-receipt.json        live mode only: written when the run ends
  workspaces/<task dir>/   one stakeholder workspace per request
    output/research-result-<sha256>.json
    verification/claim-<sha256>.json
    research/...           stage artifacts, extraction snapshot, land-use sidecars
    evidence/...           the PB-021 store
```

`runId` is `<UTC stamp>-<8 hex>`, e.g. `20261108T213000Z-3fa9c0d1`. A run never
reuses or overwrites a directory; a second run of the same case gets a new ID
and lists the earlier ones in `priorRunIds`. `tmp/` is gitignored.

The run date every workspace artifact carries (`configuration.runDate`)
defaults to today in Pacific time (America/Los_Angeles), so an evening run is
not stamped with the next day; `--run-date` overrides it. Timestamps
(`startedAt`, `recordedAt`, the run ID) stay UTC.

## The record

`src/schemas/evaluation-run.ts` validates `run-record.json`
(`formatVersion: 'evaluation-run-1'`). Fields:

| Field                               | What it holds                                                                                                                                                                                                                                              |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `caseId`, `runId`, `mode`, `status` | `dry-run` or `live`; `running`, `completed`, `failed-partial`, or `interrupted`                                                                                                                                                                            |
| `startedAt`, `finishedAt`           | Wall-clock stamps from the CLI's clock. Workspace artifacts never see the clock; they carry `configuration.runDate`.                                                                                                                                       |
| `priorRunIds`                       | Earlier runs of the case found in the output root                                                                                                                                                                                                          |
| `engine`                            | `package.json` name and version, and the git HEAD the CLI read (`git rev-parse HEAD`, or `unknown`)                                                                                                                                                        |
| `harness`                           | `@deepseek-ai/dsh` and its version from `package.json`                                                                                                                                                                                                     |
| `provider`                          | The adapter's name, version, and profile and the model IDs of the configuration actually used; `null`/empty in a dry run                                                                                                                                   |
| `tools`                             | Resolvers by name and version, stages run, synthesis steps run, the finding rules, the verifier                                                                                                                                                            |
| `configuration`                     | Case directory, run date, extraction and synthesis limits, fallback zoning districts, the budget ceiling and authorization hash (live), every manifest source as `verified` or `absent`                                                                    |
| `tasks[]`                           | Per request: workspace path, extraction, stages (resolver, outcome, stored/dropped/conflicts, error), synthesis outcomes per field, per-field outcome and reason, attempted and remaining field IDs, `resultPath`, `verificationPath`, verification counts |
| `metrics`                           | Wall time, model requests, input/output tokens, estimated cost, retries, failures, `failedFieldIds` (field IDs whose per-field synthesis launch failed, kind `'failed'`), and the cost the PB-014 controller recorded                                      |
| `limitations`                       | What this run could not do, in sentences                                                                                                                                                                                                                   |
| `comparison`                        | `status: 'not-executed'`, the note, and the reference slot                                                                                                                                                                                                 |
| `artifacts`                         | The run's own files, relative to the run directory                                                                                                                                                                                                         |

### The meaning of `unavailable`

Every metric is either a measured number or
`{ "value": "unavailable", "reason": "..." }`. Nothing unknown is written as 0.
In a dry run `modelRequests` is 0 (nothing was launched, which is known) while
tokens and cost are `unavailable` (no request was sent, so there is no usage to
measure). In live mode the totals come from the usage the runtime reported;
when the adapter's `incomplete` flag says a launch reported no usage, the token
and cost totals carry `"floor": true` and a note, because the adapter charged
its reservation to the budget and the recorded total is a lower bound.
`retries` is always 0 by design: the Claude adapter never retries.
`failures` increments once per field whose per-field synthesis launch fails
(kind: `'failed'`); `failedFieldIds` lists those field IDs (may contain
duplicates when the same field fails across multiple tasks). PB-033
`normalization-rejected` outcomes that occur **before** a paid launch (Scope 2:
`standards.max_lot_coverage` always blocked pre-launch) are **not** counted in
`modelRequests` because no model call was made; post-launch
`normalization-rejected` outcomes are counted. The run record's `limitations`
carries a note when any pre-launch normalization rejection occurred.
A launch refused before anything was sent (an interrupt, or a run budget
refusal before the launch's first request) is not counted in `modelRequests`
either, and does not make the usage totals a floor; a refusal partway through
a launch counts, with the usage the launch already spent (code review fix).
`budgetRecordedCostUsd` is what the PB-014 controller saw (measured usage, or
the reservation when the provider reported none); it is `unavailable` in a dry
run.

### Per-field outcomes

`tasks[].fields[]` gives every requested field one of `evidenced`,
`conflicting`, or `remaining`, the cards whose stored evidence bears on it, the
synthesis step's outcome when one ran (`PB-032 planned`, `PB-033 refused`,
`PB-033 adopted`, ...), and a reason. Remaining fields say why: the fixed
rule's reason (`only PB-029 quotations; ...`), the synthesis refusal (for
example an assignment over the 32,768-byte payload cap), or
`no producing stage or resolver: ...`.

In live mode an adopted packet whose value was read from quotations becomes a
finding through `decideAdoptedPackets`, but only after code types the reading:
Table 2-3 standards through `normalizeDevelopmentStandard` with the parcel's
zone, other fields through `readAdoptedValue`. A list field (such as
`standards.allowed_uses`) takes only a JSON array of non-empty strings; a
sentence is refused rather than wrapped as a one-item list, which the second
live Sanger run showed would export the sentence introducing Table 2-2 as the
allowed use. Every evidence item the packet
rests on maps to that typed value, and the same mappings go to PB-038, so the
support reviewer judges the typed value, not the whole quotation. A quotation
whose value is its whole passage, with no typed value, claims nothing: PB-038 checks its source and wording but
does not review it or let it set the field's verdict (PB-057). A packet
that cannot be typed, is not `evidenced`, shares its field with another packet
or a stored conflict stays remaining, and the field's reason says why. PB-040
field discipline may replace these rules.

`standards.allowed_uses` no longer depends on a model reading (PB-059). PB-020's
text keeps reading order only, so a Table 2-2 row's permit codes lose their zone
columns, and neither code nor a model can tell which zone a lone `P` is under.
After PB-029, when the request asks for the field and the case has a
`useTable` resolver, `sangerUseTable` re-reads the hash-checked Article 2 PDF
with text positions and drawn row lines (`src/documents/use-table.ts`), and
`ingestUseTable` (`src/orchestration/allowed-uses.ts`) writes one evidence item
per use the site's column allows, such as `Single-Family Dwelling: P (permitted
use)`, citing the ordinance source PB-029 recorded and the locator `TABLE 2-2,
page 15, column AE, row "Single-Family Dwelling"`. `decideFindings` merges the
items into one list. Any part of the table the reader cannot place refuses the
whole list, since a list missing a row would still read as complete; so do a
split-zoned site and a district with no column. The PB-029 stage note says how
many uses were read, or why none were. In verification, the saved-record reader
re-hashes the PDF and re-reads each item's cell, so every item gets its own
verdict and the record names any item that fails.

## How PB-044 consumes a run

`scoreSavedRun(workspacePath, taskId, { resultPath, verificationPath, reference })`
reads one task. From the record:

- `workspacePath` = `<run dir>/` + `tasks[i].workspacePath`
- `taskId` = `tasks[i].taskId`
- `resultPath` = `tasks[i].resultPath` (`output/research-result-<sha256>.json`)
- `verificationPath` = `tasks[i].verificationPath` (`verification/claim-<sha256>.json`)
- `reference` = the `RunReference` file whose path and hash are in
  `comparison.reference`; the scorer, not the runner, parses it.

The Sanger reference is transcribed from the private report and is never
committed. Keep it under the gitignored `tmp/` or outside the checkout: a
reference saved anywhere else in the repository is not gitignored. Pass its
path with `--reference` so the record names the exact bytes scored.

## Dry run and live step

The default is a dry run: no model adapter is constructed, no key is read, and
the synthesis steps plan without launching. Its output is the complete record
above plus four result snapshots and verification records for Sanger.

Live mode spends shared credits and is gated:

1. `--live` needs `--authorization <file>`. The file is
   `{ caseId, ceilingUsd, maxRequests, model, authorizedBy, date }`; its
   `caseId` must match the case and its `date` must equal the run date, or
   nothing runs. Its SHA-256 goes in `configuration.authorizationSha256`.
2. `ANTHROPIC_API_KEY` comes from the environment or a local `.env`
   (gitignored). The CLI builds a `ClaudeHarnessRuntime` with
   `defaultModel` = the authorized model, `maxRequests` and `maxTotalCostUsd`
   from the authorization, `maxInputBytes: 32768` (the assembly's payload cap),
   and a PB-014 `BudgetController` whose `maxEstimatedCostUsd` is the ceiling.
   `ClaudeConfig` refuses a ceiling above its own caps (5 USD, 160 requests)
   rather than lowering it silently. Each synthesis launch gets
   `DEFAULT_SYNTHESIS_LIMITS` (PB-050): 16,384 output tokens and 120 seconds,
   at `output_config.effort` `low`. The prompt makes the model echo every
   supplied fact, source and passage, so the smallest valid Sanger reply runs
   to about 6,900 tokens (`standards.allowed_uses`); the earlier 2,048-token
   cap paid for replies that were then rejected as truncated. The most the
   code reserves for the 10 Sanger launches is $2.17 ($0.53 input, $1.64
   output; $0.25 for the largest single launch), about $2.43 with the 6
   support-review calls at PB-051's 2,048-token reviewer cap ($0.26 reserved
   for them). Before PB-057 the site task made 12 review calls ($0.51); the
   six dropped were all on quotations that claim no value.
   Two of the 10 launches are never sent (`max_density` is computed in code,
   and `max_lot_coverage` is refused before launch), so a live Sanger run
   sends 8 and reserves at most about $1.73, or about $1.99 with the support
   reviewer (D6 §12 gave $2.24 for the 12 calls).
3. A second live run of a case stops before anything is sent (PB-053). The
   runner reads every earlier run of the case under the same `--out` root; one
   whose `live-attempt.json` exists sent at least one request. If any did, a
   live run is refused unless `--allow-rerun` is passed, and even then one
   authorization never pays twice. An authorization is identified by a hash
   of its parsed contents, so reformatting the file (whitespace, key order)
   does not make it new; a run under a spent one is refused, as is any run
   when an earlier `live-attempt.json` cannot be read. A live run that never
   sent a request does not count, and dry runs are never affected. Another
   paid run needs `--allow-rerun` and a new authorization file dated that
   day.

   **The ledger.** Because the case directory depends on `--out`, the CLI
   also records every authorization that paid for a run in a ledger outside
   it: `~/.csci401-prebreak/live-authorizations/` (or the directory in
   `PREBREAK_LIVE_LEDGER`), one file per authorization, printed at start.
   A run claims its authorization there with an exclusive create before its
   run directory exists, so two runs started at once cannot both claim it,
   and a run that ends without sending a request gives the claim back. A
   spent authorization is refused under any `--out`, and a spent run of the
   case in the ledger needs `--allow-rerun` just as one in the case
   directory does. An entry that does not read blocks paid runs. A run
   killed hard before its first request leaves its claim; delete that file
   by hand only if the receipt and provider console confirm nothing was
   sent.

   **The date.** The authorization's date must equal today's Pacific date
   from the clock, as well as the run date: `--run-date` cannot replay an
   old authorization.

4. Before the first request, a synthesis launch or a support review, the
   runner writes `live-attempt.json` with an exclusive create and fsync (the
   `claude:smoke` pattern), so an attempt is never silently reused. It holds
   the run ID, the parsed authorization, its SHA-256 and content hash
   (`authorizationId`), and the first request's
   role. When the run ends it writes `live-receipt.json` with the request
   count and usage totals.
5. Ctrl+C stops the run before its next model request. The record ends
   `interrupted` and, in live mode, `live-receipt.json` records what was sent
   (zero requests included). A request already in flight finishes, and may be
   billed, first. A synthesis step interrupted between its fields stops at
   the next launch: its record says `interrupted` (not `completed`), counts
   only the launches sent, and the fields it did not launch are neither
   failures nor requests (code review fix). Support reviews run synchronously inside a task's
   verification step, so Ctrl+C there takes effect when that step ends. A
   second Ctrl+C exits at once, leaving the record at `running` and no
   receipt; use it only if the first does not return.
6. `--support-reviewer` (PB-049) injects the Claude passage-support reviewer
   into PB-038 verification: one bounded model call per claim, on the same
   PB-014 cost budget as the synthesis launches. Its request cap is its own:
   the runtime and the reviewer each allow up to `maxRequests`. It is refused
   without `--live`, and a dry run never carries a reviewer — the
   reviewer-less limitation note stays byte-for-byte as before. Without the
   flag, live verification behaves exactly as before PB-049.

Tests drive live mode with a scripted runtime that returns synthetic results
and usage, exactly as the PB-032 and PB-045 tests do; no test reaches a
network. The live step itself has not been run as of this card.

### Exit codes

| Code | When                                                                    |
| ---- | ----------------------------------------------------------------------- |
| 0    | the run finished and its record is `completed`                          |
| 1    | the run finished with any other status, or it threw before a record     |
| 2    | a usage or configuration error; nothing was run                         |
| 130  | Ctrl+C: the run was interrupted (first Ctrl+C), or a second Ctrl+C exit |

After a run, the runner sets `process.exitCode` and lets Node end on its own
instead of calling `process.exit()` (PB-061). On Windows, calling
`process.exit()` after `fetch` activity (the Langfuse export, or a live model
request) could abort the process with `Assertion failed: !(handle->flags &
UV_HANDLE_CLOSING), file src\win\async.c` and exit code 127, after everything
had been written. Usage errors still exit at once, before any request. A
second Ctrl+C still exits at once, so on Windows it can end in that assertion
rather than 130 when a request is in flight. The console's metrics list
`failedFieldIds` as the field IDs it holds, or `none`.

## What the Sanger dry run shows

On a checkout without the files kept out of git (`county-parcels.geojson`, the
Williamson Act exports, the two large PDFs):

- Site request (anchor): `parcel.apn`, `parcel.county`, `parcel.state`,
  `jurisdiction.planning_agency`, `land_use.base_zoning_code` (AE20),
  `land_use.base_zoning_name` (Exclusive Agricultural),
  `standards.max_density` (computed in code from the ordinance, PB-052), and
  `physical.flood_zone` are evidenced: eight fields. PB-038 verifies the
  `max_density` value by re-running the density rule from the stored
  quotation and zone code (`derivation-recomputed`, PB-057); it is judged
  as a derivation, not as a quotation. `parcel.gross_acres` and
  `parcel.boundary` need the parcel export. The other seven `standards.*`
  fields are planned for PB-033; `standards.allowed_uses` quotes only Table 2-2's
  residential pages so its request fits the payload cap. `standards.allowed_uses`
  is also evidenced from the table read by position: 100 AE uses, each verified
  against its cell (PB-059). Its subject verdict follows those values and is
  `verified`: the three Table 2-2 quotations PB-029 records for the same field
  claim no value, so they are checked for source and wording but do not set
  the verdict (PB-057). Standards fields that have only quotations and no
  reading (in a dry run, every planned one) are `unverifiable` with a
  "no value is claimed" note, and no review call is made for them.
  Ownership, general plan, overlays, and sphere have no producing stage or
  resolver.
- Parcel-identity requests: `parcel.apn`, `parcel.county`, `parcel.state` are
  evidenced; acreage needs the parcel export; ownership, overlays, and sphere
  have no producing stage.

With `node scripts/sanger-bundle.mjs fetch` run first, PB-025 finds each APN
and PB-026 computes acreage from the parcel layer.

## Boundaries

- No stage, resolver, agent, or store module changes. The runner only calls
  them.
- No scoring (PB-044), field discipline (PB-040), or audit (PB-041).
- No live model call in tests or CI. No network.
- The stakeholder report is never read, transcribed, or bundled.
