# Field catalog and findings

The engine's field vocabulary comes from the sponsor's catalog, and its results
use the sponsor's finding format. Both live in `src/schemas/`:

- `field-catalog.ts` loads and validates the catalog (PB-005).
- `finding.ts` and `output.ts` define and validate the result format (PB-004).

Request intake (`research-request.ts`) and output validation both check field
IDs through the catalog lookups below; neither re-implements catalog validation.

## Field catalog

`examples/sponsor/site-dossier-catalog.v1.json` (`prebreak-site-dossier`,
version 1) defines 139 fields, each with exactly `id`, `domain`, `label`, and
`valueKind`. It is parsed when `field-catalog.ts` is first imported, so a bad
catalog stops the engine before any run. Loading fails when:

- `fieldCount` differs from the number of fields
- a field ID repeats, or is not `<domain>.<name>` for its domain
- a field is missing a property, has an extra one, or uses an undeclared value kind
- the catalog's `valueKinds`, `findingStatuses`, or `authorityLevels` differ
  from `VALUE_KINDS`, `FINDING_STATUSES`, or `AUTHORITY_LEVELS`

Each error names the failing path, such as field 42's `label`.

| Export                                         | Use                                                               |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| `fieldCatalog`                                 | The validated catalog                                             |
| `getField(id)`                                 | A field's metadata, or `undefined` for an unknown ID              |
| `isKnownFieldId(id)`                           | Whether an ID is in the catalog                                   |
| `requestedFieldLookup`                         | Catalog ID, version, and field-ID set used by request intake      |
| `createRequestedFieldLookup(input)`            | The same lookup for another catalog, after full validation        |
| `catalogMetadata`                              | `{ id, version, fieldCount }`, to record which catalog a run used |
| `loadFieldCatalog(path)`                       | Read and validate a catalog file                                  |
| `sponsorContractPath(name)`                    | Path to a file in the sponsor contract package                    |
| `ValueKind`, `FindingStatus`, `AuthorityLevel` | Zod enums and types for the catalog's vocabularies                |

Everything returned is frozen; writes throw `TypeError`. The sponsor files in
`examples/sponsor/` are kept byte-for-byte by `.gitattributes`,
`.prettierignore`, and a SHA-256 test. A new catalog version belongs in a new
file, with the path changed in `field-catalog.ts`.

## Finding statuses

A finding is the engine's result for one requested field. `Finding` is a
discriminated union on `status`: each status allows only its own properties, so
a status that carries no value rejects one. Every finding also carries
`fieldId` and four arrays, present even when empty: `sourceIds`,
`inputFactIds`, `candidates`, and `documentTypes`.

| Status              | Use when                                                 | Requires                                               |
| ------------------- | -------------------------------------------------------- | ------------------------------------------------------ |
| `evidenced`         | A source states the value directly                       | `value`, ≥1 source                                     |
| `derived`\*         | The value is computed from other findings in this output | `value`, ≥1 `inputFactIds`, `method`                   |
| `conflicting`       | Sources disagree; no candidate is chosen                 | ≥2 candidates, each with ≥1 source; no `value`         |
| `not-found`         | The sources searched do not hold the value               | ≥1 source searched or `searchNotes`; no `value`        |
| `unavailable`\*     | A known source holds the value but could not be read     | ≥1 source, `reason`; no `value`                        |
| `not-applicable`\*  | The field does not apply to this property                | `reason`, plus ≥1 source or `inputFactIds`; no `value` |
| `requires-document` | Only a customer document can answer it                   | ≥1 `documentTypes`, `reason`; no `value`               |

\* Not shown in the sponsor's output example. These rules are the team's
definitions, pending confirmation with Prebreak, and are demonstrated in
`examples/team/output.extended.example.json`.

`unavailable` and `not-found` differ in whether the value exists: `not-found`
means the search came up empty; `unavailable` names where the value is.

The internal `ResolutionStatus` (`evidence.ts`) is the catalog's seven statuses
plus `not-researched`. `not-researched` tracks progress inside the workspace and
is never a finding status: a field not yet researched has no finding and is
listed in `remainingFieldIds`.

## Validating an output

`parseOutput(json)` runs two layers:

1. `ResearchOutput.parse` checks shapes and throws `ZodError`.
2. `validateOutput` checks references and throws `OutputValidationError`, whose
   `issues` lists every problem:
   - every field ID is in the catalog, and each field has at most one finding
   - every finding's field is in `attemptedFieldIds`; attempted and remaining
     fields do not overlap
   - every cited source, including candidates' sources, exists in the same patch
   - `derived` and `not-applicable` input facts are other findings in the output
   - every value, including candidates' values, has the catalog's value kind

## Authority levels and source classification

The catalog's eight authority levels (`private-recorded` through `federal`)
record which level of government issued something. `AuthorityClassification`
(`statute`, `municipal-code`, `agency-database`, …) records how binding a source
is. They answer different questions, so neither maps onto the other, and binding
authority is never inferred from a publisher alone. A test checks that no
classification is accepted as an authority level.

## Finalized value encodings

Every value is wrapped as `{ kind, value }`, as the sponsor's example shows
for `text`. The stakeholder package only ever shows `text`, so the non-text
shapes below are team decisions recorded in
[ADR 0001](adr/0001-output-contract.md); if the sponsor answers, that is a
new catalog version, not a local edit.

| Kind       | Final shape                                          | Notes                                                                                |
| ---------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `text`     | nonempty, nonblank string                            | Verbatim: never trimmed or reformatted; findings quote sources.                      |
| `number`   | finite JSON number                                   | Unitless; units stay in the evidence store's `normalizedValue`.                      |
| `boolean`  | strict boolean                                       | No truthiness coercion.                                                              |
| `date`     | `YYYY-MM-DD` naming a real day                       | Timestamps and impossible dates (`2021-02-30`) are rejected.                         |
| `list`     | array of nonblank strings                            | Caller order preserved; duplicates allowed; items never blank; may be empty (below). |
| `range`    | `{ min, max }`, finite, `min <= max`                 | Unitless, like `number`.                                                             |
| `location` | `{ lat, lon }`, `-90 ≤ lat ≤ 90`, `-180 ≤ lon ≤ 180` | Mirrors the request's `coordinates` exactly.                                         |

An empty list is a value, not a placeholder: an `evidenced` finding may say
"none" for a list field (for example `land_use.overlay_zones` is `[]`) when
it cites a source that states the absence. A source that simply does not
mention the item is `not-found`, not an empty list. The Workspace Lead
publishes an empty list only when the fact stating the absence verifies;
other producers still refuse `[]` from a model reading (`readAdoptedValue`
takes it only with `allowEmptyList`). See
[workspace-lead.md](workspace-lead.md#the-research-result-pb-070) for the
Lead's compile and publish rules (the verification gate, values computed in
code, and the same-value rule).

The provisional encodings PB-004 first shipped (ISO timestamps for `date`,
blank-looking text) remain readable through the legacy reader
(`LegacyFindingValue` / `parseLegacyOutput`), which validates
`research-result-1` snapshots under the rules they were written with. New
exports reject them.

`controls` is reserved by the sponsor format and never defined by it: it is
always present and always empty, and any element is rejected.
`authoritySearches` entries are
`{ name, query, found, jurisdiction?, authority?, authorityLevel? }` — the
authorities and databases searched, including empty results. `authorityLevel`
(the catalog's issuing-level vocabulary) attaches here, because the sponsor
fixes the source and finding shapes; it is never inferred from a
classification, publisher, or jurisdiction. Placement rules finalized in the
same change: candidates only on `conflicting` findings (whose `sourceIds`
retain every candidate citation), and nonempty `inputFactIds` only on
`derived` (required) and `not-applicable` (optional).

Sponsor question Q7 — prior-findings handling on a resumed run — is a
coverage concern, not an output-shape concern, and remains
`PROVISIONAL(Q7)` in `src/schemas/field-coverage.ts`.

## Tests

`tests/schemas/field-catalog.test.ts`, `finding.test.ts`, and `output.test.ts`.
Each rule above has a test that rejects a violation of it.
