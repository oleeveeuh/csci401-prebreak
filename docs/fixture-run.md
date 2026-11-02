# Fixture end-to-end run

One command that takes a research request to a contract-valid
`ResearchOutput`, using only the fictional fixture resolvers. It shows the
completed stages connect. It doesn't show the engine can find real records:
no stage contacts a live source, no model is called, and no credential is
needed.

```bash
pnpm build
pnpm fixture-run:example                    # sponsor example subject, every catalog field
pnpm fixture-run:example path/to/input.json # a request's own requested fields
```

With no argument, the request is `examples/sponsor/input.example.json` with
`requestedFieldIds` widened to all 139 catalog fields. Supplied documents are
always dropped; this run reads no files. Everything is written under a fresh
`tmp/fixture-run-*` directory, including a readable `research-output.json`.

## What it runs

1. PB-010 workspace from the request, with an empty document manifest.
2. Lookup stages, each on its fixture resolver: PB-024 subject location,
   PB-025 assessor, PB-026 GIS, PB-027 services, PB-028 zoning, PB-029 code
   and statute search (given PB-028's zoning districts), and PB-030 planning
   history (with comparables).
3. Each stage's proposals go to the PB-021 store through `appendEvidence`,
   after `limitToRequested` drops evidence for fields the request didn't ask
   for (see below).
4. `decideFindings` (`src/evidence/finding-rules.ts`) turns the store into
   finding decisions, `prepareEvidenceOutput` checks and prepares them,
   PB-011 coverage records each decided field as completed and the rest as
   remaining, and `saveResearchResult` writes the PB-019 result.

## Finding rules

`decideFindings` is deliberately narrow. Per requested field:

| Evidence                                       | Result                                      |
| ---------------------------------------------- | ------------------------------------------- |
| Values that agree                              | `evidenced`, citing every source            |
| Values that differ, or a stored conflict       | `conflicting`, every candidate kept         |
| A stored conflict whose typed values agree     | skipped: needs review                       |
| A value that can't be read as the field's kind | skipped, with the value quoted              |
| Only PB-029 quotations                         | skipped: interpreting them is PB-032/PB-033 |
| No evidence                                    | skipped                                     |

Skipped fields stay in `remainingFieldIds`. The rules never produce
`not-found`, `unavailable`, `not-applicable`, or `requires-document`:
`prepareEvidenceOutput` requires an explicit research packet for those, and
the lookup stages don't write packets.

Several agreeing values for a `list` field (one per planning case, say)
become one sorted list rather than a conflict.

`toFindingValue` reads the stages' serialized strings: numbers as numerals
(or `normalizedValue.numeric`), lists, ranges, and locations as JSON, and
locations also as PB-024's `lat,lon`. These shapes are `PROVISIONAL(Q2)`
like the `FindingValue` kinds they fill.

## What the default run shows

61 evidenced, 2 conflicting, 76 remaining of 139. The two conflicts come
from fixtures written separately for different stages:

- `parcel.gross_acres`: 0.25 (assessor fixture) vs 0.52 (GIS fixture).
- `parcel.situs_address`: the request's `100 Main St` vs the assessor
  fixture's `100 N Main St`.

Both are reported with each candidate's own source, which is the intended
behaviour for real disagreements too.

## Known gaps

- **Unrequested evidence is dropped.** The store rejects a batch with
  evidence outside `requestedFieldIds`, so `limitToRequested` drops any such
  evidence a stage returns before storing it. The run report shows how many
  fields were dropped per stage.
- No specialist agents (PB-031–PB-037), no document research, no calculated
  (`derived`) fields, and no `land_use.*` or `standards.*` values from
  PB-029 quotations.
- Fixture resolvers only; real retrieval is PB-039.
