# ADR 0001: Finalize the provisional output contract (PB-042)

Date: 2026-11-01. Status: accepted. Supersedes the `PROVISIONAL(Q2)` and
`PROVISIONAL(Q3)` markers listed below. PB-011's `PROVISIONAL(Q7)` (prior
findings on a resumed run) is a different question and stays open.

## Context

PB-004 shipped the sponsor's output format with two open questions marked
inline as `PROVISIONAL`:

- **Q2 — non-text value shapes.** Only `text` appears in the sponsor's
  `output.example.json`; the other six kinds were guessed.
- **Q3 — `controls` and `authoritySearches`.** Both are always `[]` in every
  stakeholder example, and the catalog's `authorityLevels` vocabulary had no
  public attachment point.

Every downstream feature inherited these placeholders: PB-021 kept
`controls`/`authoritySearches` empty and retained `authorityLevel` on
internal `SourceExportMetadata` only; PB-025/026/027 stored non-text values
as strings with a documented export convention; PB-028 derived
`SourceExportMetadata.authorityLevel` from jurisdiction level under a
PROVISIONAL(Q3) comment. No stakeholder answer to Q2 or Q3 exists in this
repository; the task of PB-042 is to finalize these representations as
documented decisions without touching the stakeholder contract files.

## Evidence reviewed

- `examples/sponsor/site-dossier-catalog.v1.json` (byte-pinned, SHA-256
  checked by `tests/schemas/field-catalog.test.ts`): 139 fields over the seven
  value kinds — text 75, list 37, number 22, date 2 (`transfer.last_date`,
  `title.report_effective_date`), boolean 1 (`land_use.housing_element_site`),
  range 1 (`physical.slope`), location 1 (`parcel.location`); `valueKinds`,
  `findingStatuses`, and `authorityLevels` vocabularies.
- `examples/sponsor/output.example.json`: the only stakeholder-published
  finding carries `text`; the four finding arrays, `controls`, and
  `authoritySearches` are present even when empty; the source object shape is
  exactly `id`, `sourceType`, `publisher`, `title`, `locator`, `primary`.
- `examples/team/output.extended.example.json`: the team's demonstrated
  statuses (`derived`, `unavailable`, `not-applicable`), which use the same
  `{ kind, value }` wrapper.
- The request contract (`research-request.ts`): subject `coordinates` are
  `{ lat, lon }` in decimal degrees — the only location representation the
  stakeholder side publishes anywhere.
- Internal producers: `research-packet.ts` `authoritiesSearched` entries
  (`name`, `authority` classification, `jurisdiction?`, `query`, `found`),
  `ProposedFact.normalizedValue` (`{ numeric, unit }`), PB-021
  `SourceExportMetadata` (`authorityLevel?`), PB-028's
  `jurisdictionLevelToAuthorityLevel`.

## Decisions

External contract (stakeholder-owned): unchanged. The catalog stays at
version 1; `output.example.json` keeps parsing byte-for-byte. Nothing below
adds a field to the stakeholder-defined shapes.

Internal conventions (team-owned, deterministic, documented here):

1. **Value wrapper.** Every value is `{ kind, value }`, as the sponsor
   example shows for `text`, extended uniformly to the other kinds.
2. **`number`** is a unitless finite JSON number. Units live in the evidence
   store's `normalizedValue` and never enter the public value (the catalog
   has no unit field to hold one). Zod's `z.number()` already rejects
   non-finite values; the schema also asserts finiteness explicitly so the
   rule is documented at the boundary. _Alternative considered:_ a
   `{ value, unit }` shape — rejected as an invented field the stakeholder
   format has no home for.
3. **`date`** is a `YYYY-MM-DD` calendar date that names a real day
   (impossible dates like `2021-02-30` are rejected after parsing, since
   `Date.parse` would silently normalize them). _Alternative considered:_
   keeping the provisional `IsoDate` (which allows timestamps) — rejected
   because the two catalog date fields are dates, not instants, and a
   timestamp would make representation depend on timezone.
4. **`boolean`** is a strict JSON boolean; no truthiness coercion.
5. **`list`** is an array of nonblank strings, caller order preserved,
   duplicates allowed. _Alternative considered:_ typed items per field —
   rejected; nothing in the stakeholder package types list contents, and
   string lists cover all 37 list fields in the catalog.
6. **`range`** is `{ min, max }`, finite, `min <= max`, same unitless rule
   as numbers.
7. **`location`** is `{ lat, lon }` with the request's exact bounds
   (`lat ∈ [-90, 90]`, `lon ∈ [-180, 180]`) — it mirrors the only
   stakeholder-published coordinate shape.
8. **Text verbatim.** Text and list items preserve caller bytes exactly —
   never trimmed, folded, or reformatted, because findings quote sources —
   and must not be blank.
9. **`controls`.** The stakeholder package reserves the key and never
   defines content for it: every example shows `[]`. The finalized rule is
   that `controls` is always present and always empty; any element is a
   contract error (`ZodError`). _Alternative considered:_ inventing a
   controls-entry shape (assembly guarantees, authority summaries) — rejected
   as fabrication; if the stakeholder ever defines controls, that is a new
   external contract version, not a local convenience field.
10. **`authoritySearches`.** Entries record which authorities or databases
    were searched, including searches that came up empty:
    `{ name, query, found, jurisdiction?, authority?, authorityLevel? }`.
    `authority` is the internal binding classification carried verbatim from
    the packet that recorded it; `authorityLevel` is the catalog's
    issuing-level vocabulary. **The authority level attaches here** — the
    sponsor fixes the source and finding shapes, so the catalog's
    `authorityLevels` had no other possible public home — and is present
    only when explicitly known. A level is never inferred from a
    classification, publisher, or jurisdiction: the repo's own rule that
    `AuthorityClassification` and `AuthorityLevel` answer different
    questions still holds. _Alternative considered:_ requiring
    `authorityLevel` on every entry — rejected; producers that genuinely
    cannot know a level would fabricate one.
11. **Presence.** `controls`, `authoritySearches`, and the four finding
    arrays are always emitted, even empty, matching the sponsor example;
    nothing is omitted to shrink the payload.
12. **Finding placement (finalized `validateOutput` rules).** Candidates
    appear only on `conflicting` findings; a conflicting finding's
    `sourceIds` must retain every candidate citation; `inputFactIds` are
    nonempty only where defined (`derived` requires them; `not-applicable`
    may ground its reason in them). Unresolved or unsupported information is
    represented exactly as before: statuses (`not-found`, `unavailable`,
    `not-applicable`, `requires-document`) and `remainingFieldIds` — never as
    null or placeholder values. Facts stay bound to `attemptedFieldIds`, so
    unrequested supporting context cannot enter the output through a finding.
13. **Authority-search carriage (PB-021 → PB-019).**
    `prepareEvidenceOutput` carries `authoritiesSearched` verbatim from the
    packets a decision cites — packets are bound to requested fields, so no
    unrequested context is included. Entries have no identity of their own:
    equal entries collapse, and the array is sorted by canonical JSON, so a
    patch is deterministic regardless of decision order.
14. **Authority level derivation (PB-028).** The city → `municipal`,
    county → `county`, other → `regional` rule (never `state` for housing
    element data) is final as an _internal_ rule populating
    `SourceExportMetadata.authorityLevel`. It does not attach to public
    sources or findings and is never mapped onto `AuthorityClassification`.

## Compatibility and migration

- Snapshots are immutable and hash-addressed; nothing is rewritten.
- The internal snapshot envelope gains a version: new saves write
  `research-result-2`; the `research-result-1` reader validates output under
  the exact provisional rules (loose value shapes, unrestricted collections)
  via `LegacyFindingValue`/`parseLegacyOutput`, so prior exports are never
  judged by rules adopted after they were saved, reinterpreted, or silently
  strengthened.
- The reader dispatches on `formatVersion`; an unknown version fails closed.
  No version-less data existed (PB-019 always wrote the envelope), so no
  unversioned fallback is needed.
- Stakeholder external version stays 1: the envelope version is team storage
  (as `research-result-1` already was), not a stakeholder contract change.
- Repeat exports from identical state remain byte-identical; canonical
  serialization is unchanged, and the new refinements only narrow what is
  legal, never how it is written. Non-finite numbers could not survive
  `JSON.stringify` (they serialize as `null`), so finiteness also protects
  hash stability.
- PB-021 evidence transactions (`evidence-store-1`) and historical
  `evidence-preparation-1` artifacts are untouched and stay readable; new
  preparations carry typed `authoritySearches` in their patches.

## Tests and demonstration

- `tests/schemas/finding.test.ts`: every value kind's finalized encoding,
  the rejected encodings (timestamps, impossible dates, blank text/list
  items, non-finite numbers, inverted ranges), and the legacy encodings the
  old reader still accepts.
- `tests/schemas/output.test.ts`: sponsor example unchanged; populated
  `controls` rejected; populated/invalid `authoritySearches`; the three
  finalized placement rules; legacy snapshots validating without them.
- `tests/output/research-result.test.ts`: `research-result-2` writes,
  legacy `research-result-1` reads without mutation, finalized refusal of
  provisional values in v2, unknown version rejection.
- `tests/evidence/store.test.ts`: authority searches carried verbatim,
  sorted, deduplicated, never given an inferred level; empty collections
  emitted.
- `scripts/demo-output-contract.mjs` (`pnpm output-contract:example`):
  exports all seven kinds with representative authority searches, writes a
  `research-result-2` snapshot, reads a provisional `research-result-1`
  snapshot unchanged, and refuses a provisional encoding in a new export.

## Remaining uncertainties

- **Q7 (out of scope):** whether a resumed run should skip, re-check, or use
  a request's `existingFindings` remains `PROVISIONAL(Q7)` in
  `src/schemas/field-coverage.ts`.
- If the stakeholder later answers Q2/Q3, the external contract gets a new
  version and this ADR a successor; the internal rules above are designed to
  be a strict subset of any reasonable answer (no invented fields to unwind).
- `authorityLevel` is optional on public authority-search entries, and today
  no producer populates one: packet search entries carry neither a level nor a
  link to the internal `SourceExportMetadata` where derived levels live, and
  preparation never infers one. Exports therefore show entries without a
  level until the packet contract grows an explicit way to record one — a
  deliberate gap, not an oversight; fabricating a join or a level here would
  violate the no-inference rule.
