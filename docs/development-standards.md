# PB-033: development-standards synthesis stage

Branch `feat/pb-033-development-standards`, based on `integration/d5`.

Reads the PB-029 code-and-statute outcome, builds one land-use assignment per
`standards.*` field, launches the land-use specialist, validates the result,
rejects any reading that rests on waiver-only evidence, and adopts the packet
into PB-021. Fields outside `standards.*` are silently skipped. Fields whose
PB-029 evidence has not yet been adopted into the store are refused before any
model call is made.

**Cost note:** the stage issues one model call per `standards.*` field.
20 fields = 20 model calls. No per-call cost estimates are stated here.

## API

`src/orchestration/standards-stage.ts` exposes:

- `runStandardsSynthesis(workspacePath, taskId, inputs, optionsInput)` — runs
  the synthesis loop and returns a `StandardsSynthesis` record.
- `STANDARDS_DOMAIN` (`'standards'`) — domain constant.
- `StandardsSynthesisOptions` — Zod schema for `optionsInput`.
- `StandardsSynthesisInputs` — interface for `inputs` (includes `handoffs.law`,
  optional `runtime`, optional `packetIdFor`, optional `questionFor`).
- `StandardsFieldOutcome` — discriminated union of per-field results.
- `StandardsSynthesis` — returned record (`taskId`, `outcomes`,
  `attemptedFieldIds`, `remainingFieldIds`).

`src/calculations/standards.ts` exposes pure arithmetic helpers:

- `calcMaxUnits(densityUnitsPerAcre, grossAcres)` — floors `density × acres`.
- `calcBuildableArea(far, lotSqft)` — floors `far × lotSqft`.
- Both, and `calcMaxUnitsRatio`, floor with `floorWhole`: a product within
  floating-point error of a whole number counts as that number. Before the
  code review fix, 49 acres at 1 unit per 49 acres gave 0 units
  (`49 × (1/49)` is 0.9999999999999999) and a FAR of 0.29 on 100 sq ft gave 28.

Both functions throw `RangeError` on negative inputs.

**PB-040 boundary:** PB-040 ("Complete requested fields and derived
calculations") owns the field-coverage integration that calls these arithmetic
functions and produces `ProposedFact` records for density and dimensional
fields. PB-033 provides the arithmetic only. The stage does **not** call
`calcMaxUnits` or `calcBuildableArea` directly.

## Caller sequence

The caller (run driver, Ian — PB-043) must follow this order:

1. Run PB-028 (zoning/planning) and call `appendEvidence(ws, zoning.proposals)`.
2. Run PB-029 (code/statute search) and call `appendEvidence(ws, law.proposals)`.
3. Call `runStandardsSynthesis`. The stage reads the store to verify precondition
   and calls `adoptLandUseResult` internally — the caller does not call
   `appendEvidence` again for standards fields.
4. After `runStandardsSynthesis` returns, PB-040 runs deterministic arithmetic
   on the adopted facts.

Skipping step 2 before step 3 causes `precondition-failed` outcomes for every
standards field that has evidence.

## Routing note

`DOMAIN_ROLES['standards']` in `lead-plan.ts` currently maps to `'zoning-scout'`.
This stage uses `'land-use-researcher'`. Until that table is updated, invoke
this stage directly from the run driver rather than routing through Lead
dispatch. Owners: **Rishi (PB-016)** for Lead routing, **Ian (PB-043)** for
the run driver.

## Decision table

| Condition                                                                         | Stage action                                                | Outcome kind                   |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------ |
| Field ID is not `standards.*` or is unknown in the catalog                        | Silently skipped; not in `outcomes`                         | —                              |
| Duplicate field ID in `requestedFieldIds`                                         | Second occurrence silently dropped                          | —                              |
| All evidence for this field has `treatment === 'guidance'` (waiver/variance only) | Refuse; field added to `remainingFieldIds`                  | `waiver-only`                  |
| PB-029 evidence IDs not yet in the store (`dryRun: false` only)                   | Refuse; field added to `remainingFieldIds`                  | `precondition-failed`          |
| `composeLandUseAssignment` refuses (no evidence after filtering)                  | Refuse; field added to `remainingFieldIds`                  | `refused`                      |
| `dryRun: true`                                                                    | Computes assembly metrics but skips all I/O and model calls | `planned`                      |
| `launchSubagent` throws                                                           | Field added to `remainingFieldIds`                          | `failed` (stage: `'launch'`)   |
| Reply is not valid JSON and `structured` is undefined                             | Field added to `remainingFieldIds`                          | `failed` (stage: `'validate'`) |
| `structuredParseError` is set                                                     | Field added to `remainingFieldIds`                          | `failed` (stage: `'validate'`) |
| `validateLandUseResult` throws                                                    | Field added to `remainingFieldIds`                          | `failed` (stage: `'validate'`) |
| `conclusion.reading.basisEvidenceIds` cites only guidance IDs                     | Field added to `remainingFieldIds`                          | `waiver-reading-rejected`      |
| `adoptLandUseResult` throws                                                       | Field added to `remainingFieldIds`                          | `failed` (stage: `'adopt'`)    |
| Adoption succeeds                                                                 | Field added to `attemptedFieldIds`                          | `adopted`                      |

## Waiver rule

PB-029 provisions with `treatment === 'guidance'` represent variance or waiver
memos, not binding code. The stage enforces two checks:

1. **Pre-assembly:** if a field has no `binding-requirement` evidence at all,
   the field is `waiver-only` and no model call is made.

2. **Post-validation:** if the validated result has a `conclusion.reading` whose
   `basisEvidenceIds` are all guidance IDs, the reading is `waiver-reading-rejected`
   and the field is not adopted. The field stays in `remainingFieldIds`.

A field with both binding and guidance evidence passes check 1. If the model
draws a reading that correctly cites binding evidence, it is adopted. If the
model draws a reading that cites only the guidance IDs, check 2 fires.

Note: `validateLandUseResult` already enforces "a reading needs a binding
passage; guidance alone stays unavailable", so in practice guidance-only
readings are rejected at the `validate` stage before check 2 is reached.

## Field table

All 20 `standards.*` fields in the catalog, each eligible for one model call:

| Field ID                     | Label                            | valueKind |
| ---------------------------- | -------------------------------- | --------- |
| `standards.allowed_uses`     | Allowed uses                     | list      |
| `standards.max_density`      | Maximum residential density      | number    |
| `standards.max_units`        | Maximum unit count               | number    |
| `standards.max_far`          | Maximum floor area ratio         | number    |
| `standards.max_height`       | Maximum building height          | number    |
| `standards.max_stories`      | Maximum stories                  | number    |
| `standards.max_lot_coverage` | Maximum lot coverage             | number    |
| `standards.min_lot_area`     | Minimum lot area                 | number    |
| `standards.front_setback`    | Front setback                    | number    |
| `standards.side_setback`     | Side setback                     | number    |
| `standards.rear_setback`     | Rear setback                     | number    |
| `standards.open_space`       | Open-space requirement           | text      |
| `standards.landscaping`      | Landscaping requirement          | text      |
| `standards.parking`          | Parking requirement              | text      |
| `standards.loading`          | Loading requirement              | text      |
| `standards.design_review`    | Design review requirement        | text      |
| `standards.inclusionary`     | Inclusionary housing requirement | text      |
| `standards.affordability`    | Affordability requirement        | text      |
| `standards.unit_mix`         | Unit mix requirement             | text      |
| `standards.impact_fees`      | Development impact fees          | list      |

Fields with a `number` `valueKind` whose values are derived from density or
dimensional inputs are subject to PB-040 arithmetic after adoption.

## Test coverage

`tests/orchestration/standards-stage.test.ts` (9 tests):

| Tag      | Description                                                                         |
| -------- | ----------------------------------------------------------------------------------- |
| `[A]`    | Non-`standards.*` field IDs are silently ignored                                    |
| `[A]`    | No `standards.*` in `requestedFieldIds` → zero outcomes                             |
| `[B]`    | Guidance-only field stays in `remainingFieldIds`; agent not called                  |
| `[B]`    | Base + waiver proceeds past the waiver gate                                         |
| `[C]`    | `precondition-failed` when PB-029 evidence not yet in store                         |
| `[D]`    | Binding evidence → at least one `adopted` outcome                                   |
| `[G]`    | Every adopted proposal has non-empty `sourceId` and `supportingLocator`             |
| `[H]`    | Stage never calls `appendEvidence` directly; store updated via `adoptLandUseResult` |
| `[E]`    | Guidance-only conclusion reading is not adopted (rejected at validation)            |
| `[F]`    | Idempotent re-run returns same artifact path and `repeated: true`                   |
| `dryRun` | `planned` outcomes; no agent launches; store unchanged                              |
