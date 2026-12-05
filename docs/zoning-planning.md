# PB-028: zoning and planning lookup

Branch `feat/pb-028-zoning-planning-lookup`, based on `main`.  
Reads the PB-024 artifact, queries a zoning/planning resolver, and stores  
findings through [PB-021](evidence-store.md).

## API

`src/orchestration/zoning-planning.ts` exposes:

- `lookupZoningPlanning(workspacePath, taskId, options)` — reads PB-024
  subject-location artifact, builds a query, calls the injected resolver,
  validates the echo check, processes candidates, publishes an artifact, and
  returns `{ relativePath, path, repeated, result, proposals }`.
- `readZoningPlanning(workspacePath, taskId, relativePath)` — verified reader
  (content hash, task, and saved-request binding).
- `ZoningPlanningResolver` — injectable adapter interface.
- `ZoningResolverOutput` — the validated shape the resolver must return.

`options`: `resolver` (required), `locationPath` (relative path to the PB-024
artifact), `retrievedOn` (**required** — never defaulted to wall clock), and
`now?` (injectable clock for `EvidenceItem.recordedAt`).

`requestedFieldIds` is read from task context (`request.requestedFieldIds`), not
from options. The adapter receives `requestedFieldIds` in the query so it may
skip fields that are not needed.

## Decision table

| Condition                                                                                   | Stage action                                                                                                                                               |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `permittingJurisdiction` aspect outcome ≠ `'resolved'`                                      | Publish `unavailable`; return empty proposals                                                                                                              |
| Both APN and address null                                                                   | Publish `unavailable`                                                                                                                                      |
| Resolver throws                                                                             | Publish `unavailable` (reason = error message)                                                                                                             |
| Resolver output fails Zod validation                                                        | Publish `unavailable`                                                                                                                                      |
| Resolver returns `not-found`                                                                | Publish `not-found`; return empty proposals                                                                                                                |
| Resolver returns `unavailable`                                                              | Publish `unavailable`; return empty proposals                                                                                                              |
| Resolver returns `ambiguous`                                                                | Publish `ambiguous` (candidates preserved); return empty proposals                                                                                         |
| Resolver returns `split-zoned`                                                              | Publish `split-zoned` (zones + description preserved); return empty proposals                                                                              |
| `echoApn` ≠ `query.apn` (separators and case ignored) when APN is supplied                  | Publish `wrong-jurisdiction`; return empty proposals                                                                                                       |
| `echoApn` is null when APN is supplied                                                      | Publish `wrong-jurisdiction`; return empty proposals                                                                                                       |
| `echoAddress` does not match `normalizeAddressLine(query.address)` when address-only        | Publish `wrong-jurisdiction`; return empty proposals                                                                                                       |
| Field in `OUT_OF_SCOPE_FIELDS` (27 fields)                                                  | `outOfScope "not in the PB-028 checklist; owner unconfirmed"`                                                                                              |
| Field not in `PROPOSED_FIELDS` and not in `OUT_OF_SCOPE_FIELDS`                             | `outOfScope "not a PB-028 field"`                                                                                                                          |
| Field not in `request.requestedFieldIds`                                                    | `outOfScope "not requested"`                                                                                                                               |
| Source jurisdiction does not match permittingJurisdiction (or county for `assessor_zoning`) | Candidate rejected and recorded in `rejectedCandidates`; not proposed                                                                                      |
| All candidates for a field are rejected                                                     | `outOfScope "all candidates rejected: jurisdiction mismatch"`                                                                                              |
| Multiple valid candidates for a field agree on value                                        | Both evidence items stored; no ConflictRecord                                                                                                              |
| Multiple valid candidates disagree                                                          | Both evidence items stored; ConflictRecord written (inStore: true); authority class of each side preserved in description and `ZoningConflict.authorities` |
| `land_use.housing_element_site` / `housing_element_capacity` absent from resolver output    | No proposal; field stays in `remainingFieldIds` if requested                                                                                               |
| Source spec has `asOf`                                                                      | `SourceRecord.asOf` set                                                                                                                                    |
| Source spec has `publishedOn`                                                               | `SourceRecord.publishedOn` set                                                                                                                             |
| Candidate has `date` / `dateKind` but source spec lacks both                                | Candidate date preserved in artifact; `SourceRecord.asOf` / `publishedOn` not set                                                                          |

## Field table

### Proposed (11 fields)

| Field ID                            | valueKind | String format                                                        | Checklist line         | Housing-element gate                   |
| ----------------------------------- | --------- | -------------------------------------------------------------------- | ---------------------- | -------------------------------------- |
| `land_use.assessor_zoning`          | text      | plain                                                                | ① base/assessor zoning | No                                     |
| `land_use.base_zoning_code`         | text      | plain                                                                | ① base/assessor zoning | No                                     |
| `land_use.base_zoning_name`         | text      | plain                                                                | ① base/assessor zoning | No                                     |
| `land_use.general_plan_designation` | text      | plain                                                                | ② general plans        | No                                     |
| `land_use.gp_density_min`           | number    | decimal string e.g. `"12.5"`                                         | ② general plans        | No                                     |
| `land_use.gp_density_max`           | number    | decimal string e.g. `"24.0"`                                         | ② general plans        | No                                     |
| `land_use.specific_plan`            | text      | plain                                                                | ② specific plans       | No                                     |
| `land_use.planning_area`            | text      | plain                                                                | ② planning areas       | No                                     |
| `land_use.overlay_zones`            | list      | sorted, deduped JSON-array string e.g. `'["Flood Zone","Hillside"]'` | ② overlays             | No                                     |
| `land_use.housing_element_site`     | boolean   | `"true"` or `"false"`                                                | ③ housing element      | Yes — only when in `requestedFieldIds` |
| `land_use.housing_element_capacity` | number    | decimal string                                                       | ③ housing element      | Yes — only when in `requestedFieldIds` |

### gp_density units note

`land_use.gp_density_min` and `land_use.gp_density_max` have `valueKind:
number` in the catalog. The label says "residential density". In California
planning, density is typically expressed in **dwelling units per acre (du/ac)**.
The catalog does not specify a unit field; the stored decimal string is unitless.
This is an **open question for the sponsor**: confirm whether the unit is always
du/ac, whether non-residential GP designations should use a different unit, and
whether a unit field will be added to the catalog.

### housing_element_capacity units note

`land_use.housing_element_capacity` has `valueKind: number`. The label says
"Housing element site capacity". In California housing elements, capacity is
typically expressed as a **number of dwelling units**. Same open question as
above: confirm the unit interpretation before export.

### housing_element_site false note

`land_use.housing_element_site` is boolean. Absence of a candidate from the
resolver output is **not** a `false` value. A `false` proposal is written only
when the resolver explicitly returns a candidate with `value: "false"` and a
source that affirmatively states the parcel is not listed in the housing element
inventory. "No data" stays as `remainingFieldIds`, not `not-found`.

### Out of scope (27 fields)

All carry outOfScope reason `"not in the PB-028 checklist; owner unconfirmed"`.

**land_use domain (7):** `growth_management_rule`, `development_agreement`,
`existing_entitlements`, `pending_applications`, `coastal_status`,
`airport_influence`, `tribal_jurisdiction`.

**standards domain (20):** `allowed_uses`, `max_density`, `max_units`, `max_far`,
`max_height`, `max_stories`, `max_lot_coverage`, `min_lot_area`, `front_setback`,
`side_setback`, `rear_setback`, `open_space`, `landscaping`, `parking`, `loading`,
`design_review`, `inclusionary`, `affordability`, `unit_mix`, `impact_fees`.

## valueKind serialization convention

Follows the PB-025 string-storage convention; the exported shapes are the
finalized encodings from [ADR 0001](adr/0001-output-contract.md):

| Catalog kind           | Stored as                         | Export with                                     |
| ---------------------- | --------------------------------- | ----------------------------------------------- |
| `text`                 | Plain string                      | `{ kind: 'text', value: stored }`               |
| `number`               | Decimal string e.g. `"8.0"`       | `{ kind: 'number', value: parseFloat(stored) }` |
| `boolean`              | `"true"` or `"false"`             | `{ kind: 'boolean', value: stored === 'true' }` |
| `list` (overlay_zones) | Sorted, deduped JSON-array string | `{ kind: 'list', value: JSON.parse(stored) }`   |

## Date convention (per-candidate)

Each `ZoningFieldCandidate` carries:

- `date?: IsoDate` — the date explicitly stated by the source for this specific value
- `dateKind?: 'effective' | 'data-as-of' | 'published'` — what the date represents

These are **preserved in the artifact** for each candidate. They are **not**
automatically mapped to `SourceRecord.asOf` or `publishedOn`.

`SourceRecord.asOf` and `publishedOn` are set only from the corresponding
fields on `ZoningSourceSpec` (source-level metadata), which the resolver must
supply explicitly. Never invent a date from a year number, an assessment year,
or a candidate `date` field alone.

**Open question for sponsor**: there is no dedicated `effectiveDate` field in the
evidence schemas. `SourceRecord.asOf` is described as "the as-of date of the
value the source supports (may differ from retrieval)". This is the closest
proxy for an ordinance effective date, but it is source-scoped, not
field-value-scoped. A field-level effective date would require a new schema
element. Candidates with `dateKind: 'effective'` carry the data needed to
populate such a field if it is added.

## Authority per source (amendment 3)

`ZoningSourceSpec.authority` is a per-source `AuthorityClassification`
validated by Zod. There is no `ZONING_AUTHORITY` stage constant. Typical
values:

| Source type                    | authority                                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Municipal zoning ordinance     | `municipal-code`                                                                                                            |
| County zoning ordinance        | `municipal-code`                                                                                                            |
| GIS portal / assessor database | `agency-database`                                                                                                           |
| State housing element guidance | `regulation` (not used for designations; housing element site status derives from city/county documents, not state records) |

## SourceExportMetadata.authorityLevel

`authorityLevel` derives from `ZoningSourceSpec.jurisdiction.level` — the
final internal rule recorded in
[ADR 0001](adr/0001-output-contract.md):

| jurisdiction.level | authorityLevel                                                            |
| ------------------ | ------------------------------------------------------------------------- |
| `city`             | `municipal`                                                               |
| `county`           | `county`                                                                  |
| `other`            | `regional` (the least-specific level; may be wrong for special districts) |

**Do not use `state`** for housing-element data. The housing element
designation is adopted by the city or county, not the state; `municipal` or
`county` is correct depending on the permitting authority.

The level stays on internal `SourceExportMetadata`. It is never attached to a
public source or finding (the sponsor fixes those shapes) and never mapped
onto a binding `AuthorityClassification`. Publicly, the catalog's authority
levels attach to `authoritySearches` entries, and only when explicitly known.

## Jurisdiction validation per source

Planning sources must match the `permittingJurisdiction` aspect from PB-024.
`land_use.assessor_zoning` additionally accepts county-level sources matching
the `county` aspect.

Matching uses `sameJurisdiction` from `src/schemas/place-identity.ts`, the
one name rule every stage shares (PB-024, PB-025, PB-028, PB-029, PB-030, and
the entitlement audit). It compares names only; stored values are never
rewritten. Each name is reduced to a place name plus a level:

1. Trim, lowercase, and collapse whitespace.
2. Keep only the part before the first comma, so a state qualifier
   (`"fresno county, ca"`) is dropped. The inverted index form
   `"Fresno, County of"` is read as `"County of Fresno"`.
3. A label in the name sets the level and is removed: `"County of X"`,
   `"X County"`, `"X Co."`, `"X Cnty"` → county; `"City of X"`,
   `"Town of X"` → city.
4. With no label, the declared level is used: a source's
   `jurisdiction.level`, the aspect's `level`, and `county` for the county
   aspect.

Two names match when their place names are equal and:

- both have a level and the levels are equal; or
- one has no level at all (a bare, undeclared `"Fresno"`): it is read as a
  place name and matches unless the other's own text says "county".

So `"Fresno County"`, `"County of Fresno"`, `"fresno county, ca"`, and
`"Fresno Co."` all match the county aspect `"Fresno"`, and `"City of
Example"` matches `"Example"`, the value the fixture resolver returns for
`permittingJurisdiction.value`. A city and a county of the same name never
match: a county-level source named `"Fresno"` is not the city-level
permitting jurisdiction `"Fresno"`, and `"City of Fresno"` is not `"County
of Fresno"`. `"Union City"` keeps its `City` (only prefixes mark a city).

Candidates from sources with a non-matching jurisdiction are rejected and
recorded in `ZoningPlanningResult.found.rejectedCandidates`. They do not
produce proposals. If all candidates for a field are rejected, the field
goes to `outOfScope "all candidates rejected: jurisdiction mismatch"`.

## Echo check

When the resolver returns `kind: 'found'`:

- **APN supplied**: `echoApn` must be non-null and `sameApn(echoApn,
query.apn)` (`src/schemas/place-identity.ts`): every character that is not
  an ASCII letter or digit is removed and the rest uppercased, so
  `"0123-456-789"`, `"0123456789"`, `"0123 456 789"`, `"0123.456.789"`, and
  `"012-345-6789"` are one parcel. Leading zeros are kept: in fixed-width APN
  schemes they are digits of the book number, so `"0123456789"` and
  `"123456789"` may be different parcels; a false refusal a person can review
  is safer than accepting the wrong parcel. Null or mismatch →
  `wrong-jurisdiction` artifact.
- **Address-only** (no APN): `echoAddress` must be non-null. Both sides are
  run through `normalizeAddressLine`; the normalized forms must match.
  Null, unnormalizable, or mismatching → `wrong-jurisdiction` artifact.

## split-zoned limitation

When the resolver detects that a parcel straddles two zone designations, it
returns `kind: 'split-zoned'` with a description and a `zones[]` array naming
each zone. The stage publishes a `split-zoned` artifact and returns empty
proposals. **A human must decide which designation governs the proposed
development** — the stage never picks one.

Split-zoned is documented as a known limitation: the evidence store has no
"ambiguous" field-value status; the closest published output status for this
case would be `not-found` or `requires-document`, neither of which is accurate.
This is an **open question for the sponsor**.

## Relationship to PB-037 case scouts

The `zoning-scout` case scout role (PB-037) can discover and propose the same
`land_use.*` fields in the evidence ledger. If a `zoning-scout` run and a
`lookupZoningPlanning` run both propose the same field with different values, the
evidence store will hold two `EvidenceItem` records for the same `subjectId`.
`prepareEvidenceOutput` will export the field as `ConflictingFinding`. Neither
side is suppressed.

This means scout proposals and stage proposals can create ledger conflicts
without either component being wrong — the conflict reflects genuinely
disagreeing authoritative data.

## Output shape note

The sponsor contract deliverable is `ResearchOutput` (Zod in `src/schemas/output.ts`).
`lookupZoningPlanning` returns proposals only; the caller passes them to
`appendEvidence`, and the export entry point is `prepareEvidenceOutput` →
`saveResearchResult` → `ResearchOutput`. The stage never calls `appendEvidence`
directly.
