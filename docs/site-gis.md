# PB-026: GIS and physical site lookup

Reads the PB-024 subject-location artifact, asks an injected GIS resolver for
spatial and physical layers, and turns the results into proposals for the
[PB-021 evidence store](evidence-store.md). It follows the same stage pattern
as PB-025's parcel assessor lookup: every outcome publishes an artifact, and
the caller stores the proposals.

## API

`src/orchestration/site-gis.ts`:

- `lookupSiteGis(workspacePath, taskId, options)` reads PB-024's artifact,
  queries the resolver, publishes `research/site-gis/gis-<sha256>.json`, and
  returns `{ relativePath, path, repeated, result, proposals }`. Pass
  `proposals` to `appendEvidence`.
- `readSiteGis(workspacePath, taskId, relativePath)` reads an artifact back,
  checking its content hash, task, and saved request.
- `GisResolver` is the adapter interface. It receives a `GisQuery` (APN,
  address, county, state, coordinates, and the requested GIS fields) and
  returns raw JSON, which the stage validates with `GisResolverOutput`.

`options`: `resolver`, `locationPath` (PB-024's artifact), and `retrievedOn`
(required, never defaulted to the clock). `retrievedOn` is also every stored
record's `recordedAt`.

No network access happens in this module. `scripts/fixture-gis.mjs` is a
deterministic offline resolver with fictional data, for tests and demos.

## Fields

PB-026 proposes only these catalog fields, and only when the task requests
them (`GIS_FIELDS`):

| Group                 | Fields                                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Parcel geometry       | `parcel.location`, `parcel.boundary`, `parcel.gross_acres`, `parcel.lot_dimensions`, `parcel.frontage`                      |
| Terrain               | `physical.topography`, `physical.slope`, `physical.soil_series`                                                             |
| Hazards               | `physical.flood_zone`, `physical.fault_zone`, `physical.liquefaction`, `physical.landslide`, `physical.wildfire`            |
| Environmental context | `physical.wetlands`, `physical.waters`, `physical.habitat`, `physical.contamination`, `physical.noise`, `physical.historic` |
| Transit               | `services.transit`                                                                                                          |

Left to other stages, and listed in `outOfScope` if a resolver returns them:

- **PB-028 (zoning and planning):** `land_use.airport_influence`,
  `land_use.planning_area`, `land_use.specific_plan`, `standards.max_far`,
  `standards.max_lot_coverage`, `standards.min_lot_area`.
- **Requires a customer document:** `parcel.net_acres`.
- **Not a GIS layer field:** site observations such as trees, poles, overhead
  lines, encroachments, site access, road conditions, and wells. These need a
  site visit or a document.

## Rules

1. **A layer counts only if it refers to the correct parcel.** Each layer
   result says how it matched the parcel (`parcelMatch`). A layer matched by
   `apn` or `boundary`, naming the same APN as PB-024 (punctuation and case
   ignored), is confirmed. A layer matched only by a `point` is recorded in
   `unconfirmed` and proposes nothing, even when it names the right APN,
   because a point does not prove parcel identity. If PB-024 has no APN,
   nothing can be confirmed.
2. **Missing coverage is never a clear condition.** A layer is `covered`,
   `not-covered` (no data for this location), or `unavailable` (could not be
   read). Only a covered layer may carry values; the resolver contract rejects
   any other. Gaps are recorded in `coverageGaps` with the fields they affect.
   No flood data never becomes "not in a flood zone"; a covered flood layer
   that reports minimal hazard is a real value.
3. **Only requested GIS fields are proposed.** Anything else goes to
   `outOfScope` with a reason, so the batch always passes PB-021's scope
   check.
4. **Values must fit the field's value kind.** A value that does not is
   recorded in `invalidValues` and not proposed.

## Outcomes

| Condition                                                   | Result                                                    |
| ----------------------------------------------------------- | --------------------------------------------------------- |
| Task requests no GIS fields                                 | `unavailable` artifact, no proposals                      |
| PB-024 has no APN, coordinates, or normalized address       | `unavailable` artifact, no proposals                      |
| Resolver throws, or its output fails validation             | `unavailable` artifact with the reason, no proposals      |
| Resolver returns `not-found`, `unavailable`, or `ambiguous` | Artifact of that kind, no proposals                       |
| Resolver returns `found`                                    | Proposals for confirmed, covered, valid, requested values |

Validation also rejects a layer whose `sourceIndex` names a source that does
not exist, so a bad resolver response becomes `unavailable` instead of an
exception.

## Value encoding

Values are stored as strings, following PB-025's convention; the exported
shapes are finalized by [ADR 0001](adr/0001-output-contract.md):

| Catalog kind | Stored as                              | Example                                 |
| ------------ | -------------------------------------- | --------------------------------------- |
| `text`       | Plain string                           | `Zone X (area of minimal flood hazard)` |
| `number`     | Decimal string, with `unit` when known | `"0.52"`, unit `acre`                   |
| `range`      | JSON `{"min":n,"max":n}`, `min ≤ max`  | `{"min":1,"max":4}`, unit `percent`     |
| `list`       | JSON array of non-empty strings        | `["Route 7 bus stop, 0.2 mi"]`          |
| `location`   | JSON `{"lat":n,"lon":n}`               | `{"lat":34.0556,"lon":-117.1825}`       |

Numbers with a unit also carry `normalizedValue: { numeric, unit }`. Numbers,
ranges, and locations are proposed with `claimType: 'measured-quantity'`;
text and lists with `'document-extract'`.

## Sources and retrieval metadata

Each resolver source has a citation, publisher, the `service` (layer or
endpoint) queried, the issuing level of government (`authorityLevel`), and an
optional `url`. `asOf` is set only when the source states a date for its data.
Every proposed value cites its source, and every source carries `retrievedOn`.
The artifact keeps every layer with its source index and coverage, including
layers that proposed nothing. Only sources that support a proposed value are
included in the proposals.

## Conflicts

When values for one field disagree, PB-026 writes a `ConflictRecord`, so
export can produce a conflicting finding instead of dropping a value. This
covers two GIS layers that disagree, and a GIS value that disagrees with
evidence already in the store for the same field, such as PB-025's assessor
acreage. To compare with assessor evidence, store PB-025's proposals before
running PB-026.
The record's values are listed in a fixed order, so re-running the lookup
and appending again reproduces the same record instead of colliding with it.

Numbers within 1% (`GIS_NUMBER_TOLERANCE`) count as agreeing, so rounding
between a polygon's area and an assessor record is not a conflict. This is a
judgment call, not a sponsor rule.

## Limitations

- Only the offline fixture resolver exists. Real adapters (county parcel
  layers, flood maps, elevation, state hazard maps, transit feeds) are a
  separate decision.
- The value encodings are finalized internally ([ADR 0001](adr/0001-output-contract.md)); a sponsor answer that differs would be a new external contract version.
