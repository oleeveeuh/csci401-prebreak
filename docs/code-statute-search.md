# PB-029: municipal code and statute search

Finds the local ordinances and state statutes that bear on the requested
`land_use.*` and `standards.*` fields, quotes each provision verbatim with its
exact locator, and returns proposals for the
[PB-021 evidence store](evidence-store.md). Built like the other lookup stages
(PB-025, PB-026, PB-028, PB-030): an injectable resolver, a Zod-checked
resolver output, an immutable artifact, and proposals the caller stores.
**The stage never calls `appendEvidence`.**

PB-029 searches; it doesn't interpret. Turning "No main building shall exceed
35 feet" into `standards.max_height = 35` belongs to the Land Use and Legal
Controls Agent (PB-032) and the Development Standards Agent (PB-033), which
read these proposals and their assessments.

## API

`src/orchestration/code-statute-search.ts` exposes:

- `searchCodesAndStatutes(workspacePath, taskId, options)`: returns
  `{ relativePath, path, repeated, result, proposals }` and always publishes
  `research/code-statute-search/law-<sha256>.json`.
- `readCodeStatuteSearch(workspacePath, taskId, relativePath)`: verified
  reader (path pattern, content hash, task, and saved-request binding).
- `CodeStatuteResolver`: the adapter interface (`name`, `version`,
  `resolve(query)`).
- `LawResolverOutput`: the shape the resolver must return.
- `treatmentFor(authority)` and `statusProblem(provision, onDate)`: the
  deterministic rules below.

`options`:

| Option                  | Meaning                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `resolver`              | The adapter                                                                                                               |
| `locationPath`          | The PB-024 artifact                                                                                                       |
| `retrievedOn`           | **Required**, never the wall clock; also the date statuses are checked against                                            |
| `now?`                  | Clock for `EvidenceItem.recordedAt`                                                                                       |
| `relatedJurisdictions?` | Other jurisdictions whose law applies, with a reason (e.g. the sphere-of-influence city for an annexation path). Up to 10 |
| `zoningDistricts?`      | Districts the caller already knows, e.g. from PB-028. Up to 10                                                            |
| `topics?`               | Extra subjects to search, e.g. "by-right lot splits". Up to 20                                                            |

The stage throws (and publishes nothing) when `retrievedOn` is missing, when
the caller inputs are malformed, or when no `land_use`/`standards` field is
requested and no topic is given.

The query carries the PB-024 permitting jurisdiction, county, and state (as a
USPS code), the caller's related jurisdictions, zoning districts, and topics,
the requested `land_use`/`standards` fields, and
`projectContext.developmentIntent`.

PB-029 takes zoning districts as plain strings instead of reading the PB-028
artifact, so it doesn't depend on PB-028's code. The caller (the Workspace
Lead, or PB-032) passes them on.

## What the resolver returns

`found` carries `sources`, `provisions`, and `searches`. Each provision has:

- `locator`: the exact pin cite (`Sec. 17.20.040.A`, `Table 2-3`,
  `Gov. Code § 66411.7(a)`).
- `text`: the provision verbatim, up to 4,000 characters. Long sections should
  be split into subsections.
- `fieldIds`: the fields the resolver says it bears on.
- `status`: `current`, `superseded`, or `not-yet-effective`.
- `effectiveOn`, `history` (`enacted` / `amended` / `repealed` / `renumbered`,
  each with an optional `reference` such as "Ord. 2024-01", `adoptedOn`, and
  `effectiveOn`), and `supersededBy`.

`not-found` and `unavailable` are published as they are, with no proposals.

## Proposals

Each **current** provision becomes one `ProposedFact`:

- `value` and `supportingPassage` are both the verbatim text.
- `supportingLocator` is the pin cite.
- The claim type is `regulatory-standard` and the derivation is
  `direct-source-quotation`.

The fact gets one `EvidenceItem` per requested in-scope field it bears on, so a
height section that governs both `max_height` and `max_stories` is one fact
with two evidence items.

The stage writes **no conflict records**. A quotation is not a field value, so
two quotations can't disagree as values. Disagreement over what the law
requires is for PB-032 and PB-033 to find and record.

## Treatment: binding, guidance, summary

Treatment comes from the source's `AuthorityClassification`, never from who
published it:

| Authority classification                                      | Treatment  |
| ------------------------------------------------------------- | ---------- |
| `statute`, `regulation`, `municipal-code`                     | `binding`  |
| `secondary-source`, `commercial-database`                     | `summary`  |
| `standard-of-practice`, `primary-document`, `agency-database` | `guidance` |

Every proposed evidence item has an assessment `{ evidenceId, treatment,
effectiveOn? }` in `result.assessments`, and the treatment is repeated in the
evidence's confidence rationale.

A binding source can still contain non-binding text (purpose statements,
"directory" policies). The stage can't tell those apart, so whether a binding
provision applies to the project stays PB-032's question and, where needed,
legal counsel's.

## Current, superseded, not yet effective

Only `current` provisions become evidence. `superseded` and
`not-yet-effective` provisions stay in `result.provisions` with their status,
history, and `supersededBy`, so a reader can see what changed and when. They
can't be exported as if they were the law in force.

The stated status must agree with the stated dates (checked against
`retrievedOn`), or the provision goes to `rejected`:

| Status              | Rejected when                                                       |
| ------------------- | ------------------------------------------------------------------- |
| `current`           | `effectiveOn` is after `retrievedOn`                                |
| `not-yet-effective` | there's no `effectiveOn`, or it is on or before `retrievedOn`       |
| `superseded`        | there's no `supersededBy` and no `repealed`/`amended` history entry |

## Dates

`effectiveOn` in an assessment comes only from the provision. Code editions
("current through Ord. 2026-04") belong on the source as `asOf`; publication
dates go on `publishedOn`. Neither is copied onto a provision, and no date is
ever filled in from `retrievedOn`.

## Jurisdiction checks

| Source level       | Accepted when                                                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `city`, `county`   | Its name matches the permitting jurisdiction, the county, or a `relatedJurisdictions` entry (shared `sameJurisdiction` rule; see zoning-planning.md) |
| `state`            | Its name maps to the subject's state (`California`, `CA`, and `US-CA` all match)                                                                     |
| `federal`, `other` | Always (regional agencies are hard to verify by name)                                                                                                |

A rejected source's provisions go to `rejected`, and its searches are dropped,
since they aren't places the engine looked for this subject.

## Other outputs

- `searches`: `{ sourceId, terms, resultCount }` for each accepted source,
  including empty searches, so a later `not-found` finding can cite where the
  engine looked.
- `textDisagreements`: current provisions in the same jurisdiction with the
  same pin cite (`Sec. 17.20.040.A` = `Section 17.20.040(A)`) whose text
  differs, e.g. an official code and a commercial copy. Both stay in the
  proposals; the entry asks for confirmation against the official code.
- `outOfScope`: field IDs a provision names that aren't catalog fields, aren't
  in `land_use`/`standards`, or weren't requested.

`authorityLevel` on export sources comes from the issuing
jurisdiction's level: `city` → `municipal`, `county` → `county`, `state` →
`state`, `federal` → `federal`, `other` → `regional` — the final internal
rule from [ADR 0001](adr/0001-output-contract.md); publicly it attaches to
`authoritySearches` entries, never to sources or findings.

## Handoff to PB-032

PB-032's assignment (`integration/claude-land-use`) takes, for each item, a
`ProposedFact` with a locator, its `SourceRecord`, and an assessment
`{ evidenceId, treatment, effectiveOn? }`. PB-029's proposals and assessments
fill that directly, with this treatment mapping:

| PB-029     | PB-032 `treatment`                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------- |
| `binding`  | `binding-requirement`                                                                                   |
| `guidance` | `guidance`                                                                                              |
| `summary`  | `guidance` (PB-032 has no summary value; the source's `secondary-source` classification still marks it) |

PB-032 also requires every source jurisdiction to be listed in the assignment's
`task.jurisdictions`, so the caller should include the state and any related
jurisdictions there.

## Fixture resolver

`scripts/fixture-code-statute.mjs` is a deterministic, offline, **fictional**
resolver. Choose the mode with `{ mode }`: `found` (default),
`text-disagreement`, `bad-status`, `mixed-jurisdiction`, `related`,
`not-found`, `unavailable`, `bad-index`, or `throws`. Tests are in
`tests/orchestration/code-statute-search.test.ts`.

## Limitations

- No live data source. The fixture exercises the contract only. A real adapter
  for city and county code hosts and state legislative sites is separate work.
- Relevance is the resolver's claim. `fieldIds` aren't checked against the
  text; PB-032 and PB-033 decide whether a provision actually governs a field.
- The status check only catches contradictions between the stated status and
  the stated dates. It doesn't detect an amendment the source failed to report.
