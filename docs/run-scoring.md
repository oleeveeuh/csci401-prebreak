# PB-044: scoring runs, and measuring recovery from failures

Scores a saved research run against an independent reference, field by
field, and prints the first-run comparison table: our value, the
reference's, the result, and why they differ. Phase 2 adds scoring a whole
PB-043 evaluation run and injecting failures into one to measure recovery
([below](#scoring-a-pb-043-run)).

Everything here is offline: no model, no network. Scoring is read-only;
failure injection writes only new run directories.

## Running it

```bash
pnpm build
pnpm fixture-run:example                      # prints "Result artifact: …"
node scripts/score-run.mjs <result-artifact> examples/evaluation/fixture-reference.json
```

Optional third and fourth arguments:

- the PB-038 verification record, relative to the workspace, which turns
  support checks on;
- a JSON array of classifications, `{ fieldId, category, note }`, from the
  person reviewing the table.

From code: `scoreSavedRun(workspacePath, taskId, options)` reads a saved
run, and `scoreRun(input)` is the pure core. Both live in
`src/evaluation/score-run.ts`. `renderComparisonTable(scorecard)` renders
the table.

## The reference

`run-reference-1` (`src/schemas/run-scoring.ts`) lists, per catalog field,
what the reference says:

| `outcome`                                                         | `values`                                   |
| ----------------------------------------------------------------- | ------------------------------------------ |
| `value`                                                           | one or more acceptable encodings           |
| `conflicting`                                                     | the competing values (at least two)        |
| `not-found`, `unavailable`, `requires-document`, `not-applicable` | none                                       |
| `not-addressed`                                                   | none; the reference is silent on the field |

Each entry has a `referenceLocator` (page, section, or table). The file
also gives the reference's own date (`referenceAsOf`) and whether it is
`fictional`.

A reference is never an engine input. `examples/evaluation/fixture-reference.json`
is a made-up reference for the fixture run. Its values deliberately include
agreements, a disagreement, a conflict, a field no stage covers, and a
limitation.

**The Sanger reference stays out of git.** It is transcribed from the
stakeholder's private consulting report. Keep it outside the repository,
or in a git-ignored file, the way PB-046 keeps unlicensed sources out.

## What is scored

The scores are kept separate on purpose.

- **Contract gate.** Does the output pass the sponsor contract? This is
  pass/fail with the issues, and never part of a quality score. A run whose
  shape is valid but breaks a cross-field rule fails the gate and is still
  scored. Only an unreadable shape stops scoring.
- **Accuracy**, against the reference:

  | Result                        | Meaning                                                                                         |
  | ----------------------------- | ----------------------------------------------------------------------------------------------- |
  | `agree`                       | Same value, same conflict, or same limitation status                                            |
  | `disagree`                    | A different value, a single value where the reference has a conflict, or a different limitation |
  | `conflict-includes-reference` | The run kept a conflict, and one candidate is the reference value                               |
  | `missed`                      | The reference has a value; the run reported a limitation                                        |
  | `not-attempted`               | The field is remaining, or was not requested                                                    |
  | `no-reference`                | The reference does not cover the field                                                          |

  Text ignores case and spacing, and lists ignore order. Numbers and ranges
  agree within 1% (`numberTolerance`), except counts and years
  (`EXACT_NUMBER_FIELDS`: `standards.max_units`, `standards.max_stories`,
  `land_use.housing_element_capacity`, `assessment.year`), which must be
  equal. Locations agree within 100 m (`locationToleranceMeters`), measured
  as great-circle distance. Before the code review fix, coordinates used 1%
  of their degrees, which let points about 110 km apart agree, and 100 and
  101 units agreed.

  The reference format checks each value's kind against the field catalog
  (a `text` value for a list field could never agree, so it scored every
  answer as wrong), and a `conflicting` entry needs at least two different
  values.

- **Support**, from PB-038, without looking at the reference: the worst
  verdict among the cited evidence, so a `contradicted` or `unsupported`
  claim outranks a `verified` one (`contradicted`, then `unsupported`, then
  `verified`, then `unverifiable`: an unchecked claim does not count against
  a verified one). Only the evidence the verification judged counts:
  evidence of a packet the record names superseded (a Lead retry replaced
  it) is left out, as verification left it out, and so is a candidate that
  does not set its subject's verdict (a quotation that states no value, or
  an unverified request basis beside a verified fact). It is `not-checked`
  without a verification record.
- **Claim class**, which combines the two: `supported-and-correct`,
  `supported-but-wrong`, `supported-no-reference`, `correct-but-uncited`,
  `unsupported`, `unverifiable`.
- **Coverage:** requested, attempted, and remaining fields. **Recoverable**
  counts fields the reference answers that the run missed or did not attempt.
- **Citations:**
  - coverage: value claims that cite a source;
  - accuracy: cited sources with verified evidence;
  - the authority mix of cited sources.
- **Uncertainty:** for each conflict or limitation the reference records,
  whether the run reported the same one; also how often the run reported
  each non-value status.

## The comparison table

There is one row for each field the reference covers, with disagreements
first. Fields with no reference entry are counted, not listed. A row needs
a person's classification when the run and reference differ, or when the
reference covers a field the run did not attempt. The categories are
`scope`, `date`, `project-assumption`, `source-change`, `our-error`, and
`possible-report-error`.

The scorer suggests a category only when a fixed rule decides:

| Rule                                                        | Suggests                |
| ----------------------------------------------------------- | ----------------------- |
| The field was not requested                                 | `scope`                 |
| PB-038 found the cited evidence unsupported or contradicted | `our-error`             |
| A cited source is dated after the reference                 | `date`                  |
| The run's value is verified and still disagrees             | `possible-report-error` |

Otherwise the row says "to classify". A supplied classification is shown
in bold. A classification for a field with no difference is listed as
unused, not applied.

## Limitations

- The fixture run does not run PB-038, so support shows `not-checked`.
  Even with PB-038, lookup-stage evidence stays `unverifiable` until PB-039
  verifies those sources.
- The fixture run's finding rules never export `requires-document` or
  `unavailable`, so a field like `services.water_capacity` scores as `not-attempted`
  even though PB-027 produced a `requires-document` outcome. The table
  surfaces this.
- A reference describes one subject, so in a PB-043 run it scores only the
  anchor task. Per-parcel references for the identity tasks are not
  supported yet.
- PB-043's finding rules do not export `unavailable` either: a field the
  runner explains as unavailable (for Sanger, `ownership.vesting_owner`)
  scores as `remaining`, so a reference that records it as unavailable shows
  a miss.

## Scoring a PB-043 run

```bash
pnpm build
pnpm evaluation:run -- --reference /private/sanger-reference.json   # records the file's SHA-256
node scripts/score-evaluation-run.mjs tmp/evaluation/sanger-run-01/<runId> /private/sanger-reference.json
```

`scoreEvaluationRun(runDir, { referencePath })`
(`src/evaluation/score-evaluation-run.ts`) reads `run-record.json` and scores
every task with `scoreSavedRun`, using the task's PB-038 record for support.

- **The reference scores the anchor task** (the site). The identity tasks
  describe other parcels, so they are scored against an empty reference:
  gate, coverage, citations, and support, with no accuracy.
- **The reference must be the file the run recorded.** Its bytes must hash
  to the SHA-256 in the record's `comparison.reference`, or scoring refuses
  (`ReferenceMismatch`). A reference for another case is refused too. A run
  started without `--reference` can still be scored; the result says
  `not-recorded-by-run`.
- **A task with no saved result** (failed, interrupted, never started) is
  reported with its status and error, and every requested field remaining,
  read from its request. It never makes scoring throw.
- `limitations` lists what a reader needs before quoting the numbers: a
  fictional reference, a dry run (synthesis planned, not launched), a run
  that did not complete.

## Scoring a Lead research run (PB-075)

```bash
pnpm build
node scripts/score-lead-run.mjs <workspace> /private/sanger-reference.json [classifications.json]
```

`<workspace>` is the workspace `lead:run` drove. A Lead run writes no
evaluation run record, so `scoreLeadRun(workspace, { referencePath })`
(`src/evaluation/score-lead-run.ts`) reads its receipt,
`research/lead-receipt.json`, which names the saved result and the last
verification record, and scores them with `scoreSavedRun` unchanged. The
summary lines and the comparison table are the ones an evaluation run gets,
so a research run reads side by side with the paid evaluation runs.

- **Follow-up passes.** Each `lead:follow-up` pass writes its own receipt,
  `research/lead-follow-up-receipt-<n>.json`, and a new result covering the
  whole request. The scorer reads the latest receipt (highest `n`, the main
  run's receipt counting as pass 0) that names a saved result, and the score
  says which: `pass` (0 for the main run) and `receiptPath`, printed as
  "Scored: the result of follow-up pass 2 (…)". A later pass that saved no
  result is named in `limitations`.

- **Where each answer came from.** After the table, one row per field the
  result answers with a value names where its cited sources came from:
  `fetched by an agent` (in the run-time capture manifest,
  `research/captured/manifest.json`, with the URL fetched), `supplied by hand`,
  `the request`, or `not a saved document` (a citation no saved bytes back).
  A document reference counts only when its ID and SHA-256 both match the
  manifest entry. `supplied by hand` covers a document in the intake
  manifest (supplied with the request), the captured copy of it the Lead
  registers for agents to read, and a capture-manifest entry with a
  `supplied` record (PB-076, `lead:supply`): a capture-manifest entry is named by its
  display name, the original URL, and who supplied it, and says when it was
  handed in: `with the request` when the `supplied` record says so (its
  `how` or `by` reads "with the request"), `after a refused fetch` when
  `research/refused-fetches.json` records a refusal of the same URL, and
  nothing more when neither record says.
- **Nothing binds the reference to the run.** A Lead run records no case or
  reference, so the reference's hash and case are printed and a limitation
  says to check the request's subject against it. The reference stays out of
  the repository, as for evaluation runs.
- **Refusals** (`LeadRunNotScorable`, exit code 1): a workspace that does not
  exist, one with no receipt (not a Lead run, or one that exited without a
  receipt), and a run that saved no result, with the receipt's reason (the
  error, the last compilation limitation, or the stop reason).
- `limitations` also says when the run did not finish, when its last
  verification ran without the support reviewer, and which completed fields
  were left out of the result.

PB-076 records sources that refuse automated download and accepts a copy
supplied by hand: the copy is a capture-manifest entry with a `supplied`
record, so it is labelled `supplied by hand` (never `fetched by an agent`),
and the follow-up pass that uses it is scored from its own receipt.

## Failure injection and recovery

```bash
pnpm build
node scripts/inject-failures.mjs        # Sanger case, dry run, into tmp/evaluation-faults/
```

`src/evaluation/failure-injection.ts` injects one fault per run through the
runner's own extension points, so engine code runs unchanged. Every injected
error is an `InjectedFault`, so the records show it was injected.

| Kind         | Fault                                                                          |
| ------------ | ------------------------------------------------------------------------------ |
| `tool`       | A stage's resolver throws when called, or cannot be built                      |
| `validation` | A stage's resolver answers with a payload no schema accepts                    |
| `specialist` | The synthesis runtime throws, returns malformed output, or returns none (live) |
| `extraction` | PB-020 runs under a 1 ms timeout or a 1-page limit                             |
| `resume`     | The run is aborted after a chosen event, then started again                    |

Each faulted run is scored and compared, field by field, with a clean
baseline of the same case:

- `lost`: the baseline had a value and the faulted run has none.
  - `explained` when the field's task failed, or the field's reason names a
    stage whose outcome diverged from the baseline (a stage that catches its
    resolver's error ends `completed` with an `unavailable` outcome, so stage
    outcomes are compared, not just failures). When a stage or the
    extraction diverged, that upstream cause is the one the reason must name.
  - `collateral` when the targeted stage neither produced the field nor
    appears in its reason: the loss did not come through that stage's
    output.
- `changed` / `gained`: a value differs, or appears only under the fault.
- `status-changed`: only the non-value status moved (say, `remaining` to
  `unavailable`).

The verdict is the worst that applies: `corrupted` (a value changed or
appeared), `unattributed-loss` (a field's reason does not name the failure,
though the run may record it elsewhere), `contained-with-collateral`,
`contained`, `no-effect`, or `not-exercised` (the fault never fired). A
resume report also gives the interrupted run's status, how many stages it
finished, and whether the restart lists it as a prior run.

### What the Sanger dry run shows

`node scripts/inject-failures.mjs`, on a checkout without the county parcels
layer (kept out of git):

| Fault                                  | Run status       | Lost (collateral) | Verdict             |
| -------------------------------------- | ---------------- | ----------------- | ------------------- |
| PB-024 resolver throws / malformed     | `completed`      | 0                 | `no-effect`         |
| PB-025 resolver throws / malformed     | `completed`      | 0                 | `no-effect`         |
| PB-026 resolver throws / malformed     | `completed`      | 1 (0)             | `contained`         |
| PB-028 resolver throws / malformed     | `completed`      | 2 (0)             | `unattributed-loss` |
| PB-029 resolver throws / malformed     | `completed`      | 1 (0)             | `contained`         |
| PB-025 resolver cannot be built        | `failed-partial` | 0                 | `no-effect`         |
| Extraction times out / stops at 1 page | `completed`      | 3 (0)             | `contained`         |
| Aborted after 7 stages, started again  | `completed`      | 0                 | `no-effect`         |

No fault changed or invented a value. What it says about the engine:

- **Stages degrade instead of failing.** A resolver that throws or returns
  junk leaves its stage `unavailable` with the error in its note, the run
  goes on, and only that stage's fields are lost. PB-024 falls back to the
  request's own data (its saved artifact records the resolver failure), so
  no answer changes.
- **A resolver that cannot be built costs only its own stage.** The stage is
  recorded `failed`, the task goes on, and the run ends `failed-partial`.
  Before this was fixed it failed the whole task and lost 17 answers, all
  produced by other stages; PB-025 itself produces none in this checkout, so
  nothing is lost now. Aimed at PB-026, only `physical.flood_zone` is lost,
  and its reason names the failure. PB-024 still fails its task, because
  every later stage needs its location.
- **`land_use.base_zoning_name` does not say why it was lost** when PB-028
  fails. The stage records the failure, but the field's reason cites only
  PB-029 quotations and the PB-032 plan.
- **A lost extraction takes the zoning and standards answers with it**
  (PB-028 and PB-029 read Article 2), and their reasons say so.
- **A restart reproduces the baseline exactly** and lists the interrupted
  run, which keeps its record and events. PB-043 has no in-place resume.
- PB-025 shows `no-effect` only because the parcels layer is absent here,
  so its baseline is already `unavailable`.

The specialist faults run in the tests, on a scripted runtime in live mode.
There, PB-032 adopts values the fixed rules already reach from stage
evidence, so a failed, malformed, or empty reply removes no answer: each
failure is recorded per field, and nothing malformed is adopted.

### Limits

- The matrix covers the Sanger case's stages. Other cases need their
  resolvers registered in `knownCaseSetup`.
- Faults are one at a time. Combined faults and flaky (fail-then-succeed)
  resolvers are not covered; PB-043 does not retry stages.
- Specialist faults never run against a real model. A live fault comparison would need one
  authorization per paid run (baseline and each fault), because the runner
  refuses a second paid run under an authorization that already paid for
  one; the CLI is dry-run only.
