# PB-024: subject-location normalization and jurisdiction resolution

Branch `feat/pb-022-024-phase3`, based on `integration/post-d3-foundation`
`169cac0` with the PB-019/020/021 work fast-forwarded in. Works on the saved
PB-008-validated request subject; stores only through
[PB-021](evidence-store.md).

## API

`src/orchestration/subject-location.ts` exposes:

- `normalizeSubjectLocation(workspacePath, taskId, options?)` — normalize the
  saved subject, resolve jurisdictions, publish the artifact, and return
  `{ relativePath, path, repeated, result, proposals }`.
- `normalizeAddressLine(address)` — the pure address-shape normalizer.
- `stripPlacePrefix(name)` — deterministic "City of "/"Town of " stripping.
- `readSubjectLocation(workspacePath, taskId, relativePath)` — verified
  reader (content hash, task, and saved-request binding).
- `JurisdictionResolver` — the injectable authoritative-source adapter;
  `ResolverOutcome` validates whatever an adapter returns.

`options`: `resolver?` (omitted means supplied-data rules only),
`retrievedOn` (**required** — recorded on generated sources and hashed into
source identities, so identical inputs and options always reproduce
identical bytes; the stage refuses to default it to the wall clock), and
`now?` (injectable clock for the evidence records' `recordedAt`; defaults
to the retrieval date so runs stay deterministic unless a caller opts in).

## Normalization rules (deterministic, nothing invented)

The recognized shape is the common US line
`street[, unit][, city][, STATE][, ZIP]`:

- Whitespace is collapsed; the original subject is preserved verbatim beside
  the normalized form.
- The line's tail is consumed greedily from the end while tokens keep
  matching anchor shapes — `ST 99999` in one token, then a lone ZIP, a
  state code, or (only when a city token would remain) a full state name —
  so the canonical comma forms `City, ST 99999`, `City, ST, ZIP`,
  `City, ZIP, ST`, and `Riverside, California, 92501` all anchor with the
  city still in the city position; unanchorable remainders are caveated,
  never guessed into a component.
- A single pre-anchor token without a house number (`West Hollywood, CA
90069`) is a place, not a street: it becomes the city with an explicit
  caveat, rather than an invented (and directional-mangled) street line.
- Unit tokens (`#4`, `Unit 4`, `Apt ...`) keep their designator verbatim and
  recombine into the normalized line (`100 Main St, Apt 4, ...`).
- The first remaining token is the street line. When any trailing anchor is
  recognized (including a ZIP-only anchor), the LAST remaining token is the
  city — US ordering puts the city right before the anchor — and any token
  between the street line and the city (an occupant or county line) becomes
  an explicit caveat, never the city.
- Full-name directionals are canonicalized leading, after a house number, or
  trailing (`North` → `N`); full-name street suffixes are canonicalized to
  USPS abbreviations (`Street` → `St`, `Avenue` → `Ave`, ...), including
  when a trailing directional follows them (`100 Main Street North` →
  `100 Main St N`).
- Abbreviations are never expanded the other way ("St" could be Saint).
  Missing components stay `null`. No delivery validation, no geocoding, no
  lookups.

## Resolution decision table

City, county, and permitting jurisdiction are named **only** by an injected
authoritative resolver or a deterministic supplied-data rule:

| Aspect                  | Authoritative answer         | Supplied-data fallback (no answer)                                                                                                                                                                                                                                                              |
| ----------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| county                  | resolver value, level county | supplied county → resolved (basis `supplied-data-rule`); otherwise `unavailable`/`not-found`                                                                                                                                                                                                    |
| city                    | resolver value, level city   | address-line city, or a supplied `City of X` label → resolved with an unverified caveat; conflicting city inputs → `conflicted` with both candidates; nothing supplied → `unavailable`/`not-found`                                                                                              |
| permitting jurisdiction | resolver value + level       | jurisdiction equals supplied county (shared `sameJurisdiction` rule: `County of Fresno` and `Fresno Co.` equal `Fresno County`; `City of Fresno` does not) → county-level by rule; any other supplied jurisdiction → `ambiguous` with city/county candidates preserved; nothing → `unavailable` |

Conflicts (address state vs declared state, address city vs jurisdiction,
coordinates vs the resolver's placement) are recorded explicitly with both
values; neither side is silently selected. A declared full state name is the
same state as its USPS code ("California" is "CA") and is not a conflict;
only genuinely different states conflict. When an authoritative resolver
does answer, its result wins and the conflicting supplied inputs stay
recorded beside it. Ambiguous resolver results keep every candidate.
Geocoding-style confidence alone never proves parcel or jurisdiction
identity: resolver values stay caveated proposals.

## Proposals and storage

Resolved values become PB-021-ready proposals mapped to requested catalog
fields only: `parcel.apn`, `parcel.situs_address`, `parcel.city`,
`parcel.county`, `parcel.state`, `parcel.location`, and
`jurisdiction.planning_agency` and `jurisdiction.controlling_entity` for the
permitting jurisdiction. Supplied
values are proposed with derivation `customer-provided` from a
`Stakeholder request` source; resolver values with derivation
`source-extracted-value` from the adapter's linked sources. A resolver
source may declare which aspects it supports (`ResolverSource.aspects`);
each aspect then cites a supporting source instead of the first one. A
source that declares no aspects supports every aspect; an aspect that no
resolver source supports falls back to the supplied-data rule, and the
dropped resolver answer is recorded as a caveat. Source identities hash
every declared field (citation, publisher, URL, authority, jurisdiction,
asOf, public metadata) plus the retrieval date, so distinct sources can
never collide in the evidence store. The
adapters' declared `outputSource.sourceType` and `primary` flag are carried
into `exportSources` verbatim — the stage never relabels an adapter's
public metadata. Each proposal carries an explicit confidence rationale
quoting its caveats, and the batch includes `exportSources` so a later
[PB-019](research-result-export.md) export can cite the sources after
explicit preparation.

Fields outside the task's `requestedFieldIds` are never proposed; each skip
is recorded in `result.outOfScope`. `ambiguous`, `conflicted`, `not-found`,
and `unavailable` outcomes are recorded without proposals — including a
conflicted state, whose conflict record promises no side was selected, so
no `parcel.state` proposal is made. Customer text is unbounded at intake
but evidence records are bounded: an over-long value or provenance degrades
that one field to an explicit `outOfScope` skip instead of rejecting the
stage. Storing is always an explicit caller `appendEvidence`; stored
records remain proposals — nothing is marked verified, coverage is never
advanced, and no research result is exported.

The artifact `research/subject-location/location-<sha256>.json`
(`subject-location-1`) binds the task and saved request hash and contains
the original subject, normalized components, applied rules, caveats,
conflicts, aspect outcomes, and skip list. Identical inputs and options
reproduce identical bytes, so repeat runs return the same artifact with
`repeated: true`, and re-appending the identical batch is idempotent in
PB-021. A different retrieval date is a new retrieval: it produces new
source records instead of rewriting history.

## No network, injectable adapters only

`normalizeSubjectLocation` performs no network access anywhere. Adapters are
injected; tests and the demo use `scripts/fixture-jurisdictions.mjs`, a
clearly fictional deterministic gazetteer with `resolved`, `ambiguous`,
`not-found`, and `unavailable` modes. It exercises the adapter contract
(source linking, ambiguity preservation, conflict reporting) and is not
authoritative geographic data.

## Sandboxed verification

```sh
npx tsc -p tsconfig.build.json
npx vitest run tests/orchestration/subject-location.test.ts tests/integration/phase3.test.ts
node scripts/demo-phase3.mjs
```

## Known limits

- The address-shape rule is deliberately narrow; unusual formats degrade to
  an unsplit street line plus a caveat rather than a wrong parse.
- The bundled fixture gazetteer is synthetic; real resolution requires a real
  authoritative adapter (and its own licensing/accuracy review).
- "Permitting jurisdiction" maps to `jurisdiction.controlling_entity`, the
  government that holds land-use authority over the parcel. It also maps to
  `jurisdiction.planning_agency`, where the fit is approximate: the
  jurisdiction is named, not its planning department.
- Supplied-data resolutions are explicitly low-confidence; they are customer
  claims carried forward, not lookups.
- Canonicalization preserves supplied casing and never validates
  deliverability; two different supplied spellings can normalize differently.
