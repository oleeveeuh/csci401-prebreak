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
`retrievedOn?` (recorded on generated sources; defaults to the clock), and
`now?` for deterministic tests.

## Normalization rules (deterministic, nothing invented)

The recognized shape is the common US line
`street[, unit][, city][, STATE][, ZIP]`:

- Whitespace is collapsed; the original subject is preserved verbatim beside
  the normalized form.
- A trailing token of `ST 99999` (state in a fixed USPS code table), `99999`,
  or a bare two-letter code anchors the line; unanchorable remainders are
  caveated, never guessed into a component.
- Unit tokens (`#4`, `Unit 4`, `Apt ...`) are extracted; the first remaining
  token is the street line and the next is the city, only when a trailing
  anchor was recognized.
- Full-name directionals are canonicalized leading, after a house number, or
  trailing (`North` → `N`); full-name street suffixes are canonicalized to
  USPS abbreviations (`Street` → `St`, `Avenue` → `Ave`, ...).
- Abbreviations are never expanded the other way ("St" could be Saint).
  Missing components stay `null`. No delivery validation, no geocoding, no
  lookups.

## Resolution decision table

City, county, and permitting jurisdiction are named **only** by an injected
authoritative resolver or a deterministic supplied-data rule:

| Aspect                  | Authoritative answer         | Supplied-data fallback (no answer)                                                                                                                                                                 |
| ----------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| county                  | resolver value, level county | supplied county → resolved (basis `supplied-data-rule`); otherwise `unavailable`/`not-found`                                                                                                       |
| city                    | resolver value, level city   | address-line city, or a supplied `City of X` label → resolved with an unverified caveat; conflicting city inputs → `conflicted` with both candidates; nothing supplied → `unavailable`/`not-found` |
| permitting jurisdiction | resolver value + level       | jurisdiction equals supplied county → county-level by rule; any other supplied jurisdiction → `ambiguous` with city/county candidates preserved; nothing → `unavailable`                           |

Conflicts (address state vs declared state, address city vs jurisdiction,
coordinates vs the resolver's placement) are recorded explicitly with both
values; neither side is silently selected. When an authoritative resolver
does answer, its result wins and the conflicting supplied inputs stay
recorded beside it. Ambiguous resolver results keep every candidate.
Geocoding-style confidence alone never proves parcel or jurisdiction
identity: resolver values stay caveated proposals.

## Proposals and storage

Resolved values become PB-021-ready proposals mapped to requested catalog
fields only: `parcel.apn`, `parcel.situs_address`, `parcel.city`,
`parcel.county`, `parcel.state`, `parcel.location`, and
`jurisdiction.planning_agency` for the permitting jurisdiction. Supplied
values are proposed with derivation `customer-provided` from a
`Stakeholder request` source; resolver values with derivation
`source-extracted-value` from the adapter's linked sources. Each proposal
carries an explicit confidence rationale quoting its caveats, and the batch
includes `exportSources` so a later [PB-019](research-result-export.md)
export can cite the sources after explicit preparation.

Fields outside the task's `requestedFieldIds` are never proposed; each skip
is recorded in `result.outOfScope`. `ambiguous`, `conflicted`, `not-found`,
and `unavailable` outcomes are recorded without proposals. Storing is always
an explicit caller `appendEvidence`; stored records remain proposals —
nothing is marked verified, coverage is never advanced, and no research
result is exported.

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
- "Permitting jurisdiction" maps to `jurisdiction.planning_agency`; the
  sponsor catalog has no dedicated field, so the semantic fit is approximate
  and noted in each proposal's rationale.
- Supplied-data resolutions are explicitly low-confidence; they are customer
  claims carried forward, not lookups.
- Canonicalization preserves supplied casing and never validates
  deliverability; two different supplied spellings can normalize differently.
