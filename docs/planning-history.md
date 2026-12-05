# PB-030: planning case and comparables search

Reads the PB-024 subject-location artifact, queries a planning-history
resolver, and returns `history.*` proposals for the
[PB-021 evidence store](evidence-store.md). Comparable projects are kept in the
artifact for the Planning History and Comparables Agent (PB-036). Built the
same way as the other lookup stages (PB-025, PB-026, PB-028): an injectable
resolver, a Zod-checked resolver output, an immutable artifact, and proposals
that the caller stores. **The stage never calls `appendEvidence`.**

## API

`src/orchestration/planning-history.ts` exposes:

- `lookupPlanningHistory(workspacePath, taskId, options)`: returns
  `{ relativePath, path, repeated, result, proposals }` and always publishes
  `research/planning-history/history-<sha256>.json`.
- `readPlanningHistory(workspacePath, taskId, relativePath)`: verified reader
  (path pattern, content hash, task, and saved-request binding).
- `PlanningHistoryResolver`: the adapter interface (`name`, `version`,
  `resolve(query)`).
- `HistoryResolverOutput`: the shape the resolver must return.
- `summarizeCase(record)`: the deterministic list-item text.

`options`: `resolver`, `locationPath` (the PB-024 artifact), `retrievedOn`
(**required**, never the wall clock), `now?` (clock for
`EvidenceItem.recordedAt`), and `comparables?: { maxResults }` (1 to 50; omit
to skip comparables).

The stage throws (and publishes nothing) when `retrievedOn` is missing, when
`maxResults` is out of range, or when no `history.*` field is requested and
comparables were not asked for. Those are caller errors, not research outcomes.

The query carries the PB-024 APN, normalized address, permitting jurisdiction,
county, state, and coordinates, plus only the **requested** `history.*` fields.
`query.comparables` is `null` unless asked for; otherwise it carries
`projectContext.developmentIntent` and `maxResults`.

## Fields

The stage covers the whole `history` catalog domain, all `list` fields:

| Field                           | What a list item is                       |
| ------------------------------- | ----------------------------------------- |
| `history.prior_projects`        | A prior development project on the site   |
| `history.entitlement_cases`     | A planning or entitlement case            |
| `history.approvals_denials`     | A **confirmed** approval or denial only   |
| `history.permits`               | A building, grading, or demolition permit |
| `history.code_enforcement`      | A code enforcement case                   |
| `history.environmental_filings` | An environmental document or notice       |
| `history.preapplication`        | A pre-application review                  |
| `history.public_hearings`       | A hearing on the site                     |
| `history.litigation`            | A lawsuit about the parcel or project     |
| `history.recorded_maps`         | A recorded parcel or tract map            |

Any other field the resolver returns is out of scope (`not a PB-030 field`). A
history field that wasn't requested is out of scope (`not requested`).

## One fact per case

Each resolver record is one case on the subject parcel under one field, from one
source. It becomes **one** `ProposedFact` (claim type `document-extract`) whose
value is a single list item. Two sources usually list different cases that add
up, not compete, so the stage never merges a field into one list value.

A record carries:

- `caseRef`: the agency's case, permit, document, or docket number.
- `description` and `supportingPassage` (required).
- `outcome` (optional): `disposition`, `statedAs` (verbatim), `decidedOn`,
  `decisionBody`, `vote`, and its **own** `supportingPassage` (required).
- `conditions`: conditions of approval as stated.
- `timeline`: dated events (`filed`, `hearing`, `decision`, `issued`,
  `finaled`, …), with dates only when the source states them.
- `retainedUnits` (optional): a stated count of existing units kept, with its
  passage. The stage never calculates unit counts.

The fact's passage joins the record, outcome, and retained-unit passages, so
every claim in the list item has support. The list item reads like:

```text
CUP-2019-004: Conditional use permit for a 24-unit apartment building | Outcome: Approved with conditions (conditionally-approved, on 2019-06-12, by Planning Commission, vote 4-1) | Retained units: 4 | Conditions (2): …; … | Timeline: filed 2019-01-15; hearing 2019-06-12; decision 2019-06-12
```

If the text would exceed the 4,096-character fact limit, conditions and then
the timeline collapse to counts. The artifact always keeps them in full.

## Outcome labels

The stage labels every record and comparable. It never infers an outcome:

| Label        | When                                                 | List item says                           |
| ------------ | ---------------------------------------------------- | ---------------------------------------- |
| `confirmed`  | The source states a disposition other than `pending` | `Outcome: <statedAs> (<disposition>, …)` |
| `pending`    | The source states the case is undecided              | `Outcome: pending, not yet decided (…)`  |
| `not-stated` | The source describes the case but gives no outcome   | `Outcome: not stated by the source`      |

`history.approvals_denials` takes only `confirmed` records whose disposition is
`approved`, `conditionally-approved`, or `denied`. Any other record for that
field (no outcome, pending, withdrawn, expired) goes to `unresolved` with a
reason and is not proposed, so the field stays in `remainingFieldIds` unless
other evidence completes it.

## Decision table

| Condition                                                                                                | Stage action                                                               |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| PB-024 `permittingJurisdiction` not `resolved`                                                           | Publish `unavailable`; resolver not called                                 |
| PB-024 has neither APN nor address                                                                       | Publish `unavailable`; resolver not called                                 |
| Resolver throws                                                                                          | Publish `unavailable` (reason = error message)                             |
| Resolver output fails validation (incl. a `sourceIndex` with no source, or an outcome without a passage) | Publish `unavailable`                                                      |
| Resolver returns `not-found` / `unavailable` / `ambiguous`                                               | Publish the same kind; empty proposals                                     |
| APN supplied and `echoApn` is null or differs (separators/case ignored)                                  | Publish `wrong-jurisdiction`; empty proposals                              |
| Address only and `echoAddress` is null or differs after `normalizeAddressLine`                           | Publish `wrong-jurisdiction`; empty proposals                              |
| Record field not in `history.*`, or not requested                                                        | `outOfScope`                                                               |
| City/county source matches neither the permitting jurisdiction nor the county                            | Record goes to `rejected`; not proposed                                    |
| State, federal, or other source                                                                          | Accepted without a name check (the APN/address echo ties it to the parcel) |
| `approvals_denials` record without a confirmed approval or denial                                        | `unresolved`; not proposed                                                 |
| Two records for the same case disagree on disposition, decision date, or retained units                  | Both proposed; one `ConflictRecord` per case                               |
| One of the records is silent on the disputed item                                                        | No conflict                                                                |
| Empty search for a requested field                                                                       | Kept in `emptySearches` with its source ID; no value proposed              |
| Comparables not asked for, or past `maxResults`                                                          | Dropped and counted in `ignoredComparables`                                |
| Comparable from a city/county source of another jurisdiction                                             | `rejected`                                                                 |

Case numbers match after dropping spaces and punctuation and uppercasing, so
`VAR 2017-002` and `VAR-2017-002` are the same case.

## Conflicts

Conflicts are per case within a field. Every disagreeing record stays in the
proposals with its own source. The `ConflictRecord` lists their evidence IDs and
each side's authority classification. The stage never picks a winner. Because
PB-019 export refuses to drop stored conflicts, a field with any conflicting
case exports as `conflicting`.

## Empty searches

A source searched for a field that returned no records is kept as
`{ fieldId, sourceId, note }`, and its `SourceRecord` is in the proposals, so a
later `not-found` finding can cite where the engine looked. An empty search is
not proof that the site has no history. The stage proposes no value and leaves
the status decision to the caller.

## Comparables

Comparable projects (`comparables` in the resolver output) carry the same case
fields plus their own `jurisdiction` and an optional `location`. They're kept in
the artifact with an outcome label and source ID, and their sources are in the
proposals.

`PROVISIONAL(Q9)`: the catalog has no comparables field, so comparables never
become `EvidenceItem`s. PB-036 reads them from the artifact. If the sponsor adds
a field, comparables can be proposed the same way as site records.

## Sources and dates

`SourceRecord.asOf` and `publishedOn` come only from the resolver's source
metadata. Case dates (decision, filing, hearing) stay on the record and are
never copied onto the source.

`authorityLevel` comes from the keeping jurisdiction's
level: `city` → `municipal`, `county` → `county`, `state` → `state`,
`federal` → `federal`, `other` → `regional` — the final internal rule from
[ADR 0001](adr/0001-output-contract.md); publicly it attaches to
`authoritySearches` entries, never to sources or findings.

## Fixture resolver

`scripts/fixture-planning-history.mjs` is a deterministic, offline,
**fictional** resolver. Modes are keyed on the APN: the default (found),
`history-conflict`, `history-unresolved`, `history-mixed`, `history-long`,
`history-ambiguous`, `history-not-found`, `history-unavailable`,
`history-wrong-apn`, `history-bad-index`, and `history-throws`. A subject with
no APN exercises the address echo. Tests are in
`tests/orchestration/planning-history.test.ts`.

## Limitations

- No live data source. The fixture exercises the contract only; a real adapter
  (city case portals, permit systems, state environmental databases, court
  dockets) is separate work.
- List export: `prepareEvidenceOutput` maps each evidence item to the whole
  finding value, so the caller maps every per-case evidence item to the full
  list. List items are plain nonblank strings in caller order — the finalized
  encoding from [ADR 0001](adr/0001-output-contract.md); per-item sources are
  not representable and were never requested.
- The stage doesn't choose comparables. Picking which projects are relevant is
  PB-036's job; the resolver's `maxResults` is only an upper bound.
- City and county name checks use the shared `sameJurisdiction` rule
  described in [zoning-planning.md](zoning-planning.md#jurisdiction-validation-per-source):
  "County of Fresno", "Fresno County", "Fresno Co.", and "fresno county, ca"
  match; a city and a county of the same name don't. It doesn't recognize
  other aliases.
