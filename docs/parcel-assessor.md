# PB-025: parcel assessor lookup

Branch `feat/pb-025-parcel-assessor-lookup`, based on `main` at `358aa46`.
Reads the PB-024 artifact, queries a county assessor resolver, and stores
findings through [PB-021](evidence-store.md).

## API

`src/orchestration/parcel-assessor.ts` exposes:

- `lookupParcelAssessor(workspacePath, taskId, options)` — reads PB-024
  subject-location artifact, builds a query, calls the injected resolver,
  processes the result, publishes an artifact, and returns
  `{ relativePath, path, repeated, result, proposals }`.
- `readParcelAssessor(workspacePath, taskId, relativePath)` — verified
  reader (content hash, task, and saved-request binding).
- `AssessorResolver` — injectable adapter interface. The implementor
  returns raw JSON; the stage validates it with `AssessorResolverOutput`.
- `ACRES_CONFLICT_THRESHOLD` — exported constant (0.05 = 5%) for the
  gross\_acres delta that triggers conflict handling.

`options`: `resolver` (required), `locationPath` (relative path to the
PB-024 artifact), `retrievedOn` (**required** — identical to PB-024;
never defaulted to wall clock). `retrievedOn` is also every stored record's
`recordedAt`, so re-running the same lookup and appending again does not
collide with the earlier records.

## Decision table

| Condition                                                                                 | Stage action                                                                 |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| County aspect outcome ≠ `resolved`                                                        | Publish `unavailable` artifact, return empty proposals                       |
| Both APN and normalized address null                                                      | Publish `unavailable` artifact, return empty proposals                       |
| Resolver throws                                                                           | Publish `unavailable` artifact (reason = error message)                      |
| Resolver output fails validation                                                          | Publish `unavailable` artifact                                               |
| Resolver returns `not-found`                                                              | Publish `not-found` artifact, return empty proposals                         |
| Resolver returns `unavailable`                                                            | Publish `unavailable` artifact, return empty proposals                       |
| Resolver returns `ambiguous`                                                              | Publish `ambiguous` artifact (candidates preserved), return empty proposals  |
| Resolver returns a field the task did not request                                         | `outOfScope` with reason "not requested by this task"; no evidence           |
| `parcel.net_acres` or `ownership.title_vesting` returned by resolver                      | `outOfScope` with reason "requires a customer document"; no evidence         |
| `parcel.boundary` or `parcel.frontage` returned by resolver                               | `outOfScope` with reason "belongs to PB-026 GIS"; no evidence                |
| Multiple resolver sources disagree on a field value                                       | Write `ConflictRecord` (inStore: true); both evidence items stored           |
| Assessor situs disagrees with PB-024 normalized address (and PB-024 evidence is in store) | Write `ConflictRecord` referencing both PB-024 and assessor evidence items   |
| Assessor cross-check field disagrees with PB-024 value (and PB-024 evidence NOT in store) | Artifact-only conflict (inStore: false); no ConflictRecord                   |
| Assessor `parcel.gross_acres` delta vs `existingFindings` > 5%                            | `outOfScope` + artifact-only conflict (inStore: false); see limitation below |

## Field table

| Field                                            | Notes                                                                                                       |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `parcel.assessor_id`                             | Assessor's internal record ID, distinct from APN (PB-024 proposes `parcel.apn`)                             |
| `parcel.situs_address`                           | Cross-checked against PB-024 `normalizedAddressLine`; mismatch → ConflictRecord if PB-024 evidence in store |
| `parcel.city`, `parcel.state`, `parcel.zip_code` | Cross-checked against PB-024 aspect values                                                                  |
| `parcel.gross_acres`                             | Cross-checked against `existingFindings` (see limitation below)                                             |
| `parcel.net_acres`                               | Out of scope: "requires a customer document"                                                                |
| `ownership.title_vesting`                        | Out of scope: "requires a customer document"                                                                |
| `parcel.boundary`, `parcel.frontage`             | Out of scope: "belongs to PB-026 GIS"                                                                       |
| `ownership.vesting_owner`                        | Special confidence rationale: "County assessor owner of record, not title vesting."                         |
| All other assessor fields                        | Proposed as medium-confidence evidence; "County assessor record. Proposals are unverified assertions."      |

## Reading numbers and acreage

Numbers are read whole, never by their leading digits (code review fix;
`parseFloat` read `"1,200"` as 1 and `"21,780 sq ft"` as 21 acres):

- `parcel.gross_acres` gets a normalized value in acres from
  `parseAreaToAcres` (`src/calculations/units.ts`): a bare number is acres,
  and square feet (`sq ft`, `SF`, `ft²`), square meters, and hectares convert.
  Text that is not one number and one known unit gets no normalized value, so
  `readAssemblageAcres` reports `missing-value` instead of summing a wrong
  number. The `existingFindings` cross-check reads acreage the same way.
- Two sources conflict on a number field only when their whole numbers differ
  (`parseNumberText`: `"1,200"` equals `"1200"`, `"2.30"` equals `"2.3"`);
  `parcel.gross_acres` compares in acres, so `"0.5"` equals `"21,780 sq ft"`.
  Text that is not a whole number compares as trimmed lowercase text.
- `parcel.apn` compares by `canonicalApn` (`src/schemas/place-identity.ts`,
  code review fix): separators and case are ignored, so `"0123-456-789"`,
  `"0123456789"`, `"0123 456 789"`, and `"012-345-6789"` are not a conflict.
  Leading zeros are kept (`"0123456789"` and `"123456789"` still conflict):
  they are book-number digits in fixed-width APN schemes, so dropping them
  could merge two parcels.
- `parcel.county` and `parcel.city` compare by the shared jurisdiction rule
  (see [zoning-planning.md](zoning-planning.md#jurisdiction-validation-per-source)):
  `"Fresno County"`, `"County of Fresno"`, `"Fresno Co."`, and
  `"fresno county, ca"` agree, and the PB-024 `parcel.city` cross-check
  accepts `"City of Sanger"` for `"Sanger"`. A value labeled as the other
  level (`"Fresno County"` as a city) still conflicts.
- Stored values are never rewritten; only the comparison is canonical.
- A repeated row (same source, same value) is one evidence item, and a
  conflict description quotes each value up to 200 characters, within the
  record's 4096-character limit.

## valueMappings convention

The assessor evidence store keeps all values as strings. At export time,
callers must convert to the catalog's expected kind, whose finalized shapes
are defined by [ADR 0001](adr/0001-output-contract.md):

| Catalog kind | Stored as                            | Export with                                     |
| ------------ | ------------------------------------ | ----------------------------------------------- |
| `number`     | Decimal string e.g. `"0.25"`         | `{ kind: 'number', value: parseFloat(stored) }` |
| `date`       | ISO 8601 string e.g. `"2020-06-15"`  | `{ kind: 'date', value: stored }`               |
| `list`       | JSON-array string e.g. `'["a","b"]'` | `{ kind: 'list', value: JSON.parse(stored) }`   |
| `text`       | Plain string                         | `{ kind: 'text', value: stored }`               |

The exported shapes were PB-004's provisional guesses when this convention
was written; they are now the finalized team encoding, so this table is a
stable interface rather than a pending question.

## asOf convention

`asOf` on a source record is set only when the resolver's source metadata
**explicitly states a point-in-time date**. It is never invented from
`assessment.year` or any other derived value. Year-only data does not set
`asOf`.

## Why ConflictRecord (not suppression)

PB-024 suppresses jurisdictional conflicts because choosing between two
conflicting municipal authorities is a human decision. PB-025 uses
`ConflictRecord` for data conflicts (two assessor sources reporting
different acreage or owner names) because both values belong in the
evidence store: `prepareEvidenceOutput` can then export a
`ConflictingFinding` with full candidate attribution, and neither value
is silently dropped or put in `remainingFieldIds`.

## gross\_acres vs existingFindings limitation

`existingFindings` (from the original research request) are not stored as
`EvidenceItem` records and therefore cannot be referenced in a
`ConflictRecord.evidenceIds` array. When the assessor's `parcel.gross_acres`
delta from an existing evidenced/derived finding exceeds
`ACRES_CONFLICT_THRESHOLD` (5%), the stage:

1. Adds an entry to `outOfScope` documenting the conflict reason.
2. Adds an `inStore: false` artifact conflict noting the specific values
   and the 5% threshold.
3. Does **not** write a `ConflictRecord` (no valid `evidenceId` to reference).
4. Does **not** propose the assessor's gross\_acres value.

This is a known limitation. If the prior finding is eventually stored as an
`EvidenceItem` (e.g., by a later run of a different stage), the ConflictRecord
path could be re-triggered at that time.

## Output shape note

The sponsor contract's deliverable shape is `ResearchOutput` (Zod type in
`src/schemas/output.ts`). The alias `PublishableDeliverableDocZ` does not
exist in this repository. The canonical export entry point is
`prepareEvidenceOutput` → `saveResearchResult` → `ResearchOutput`.
