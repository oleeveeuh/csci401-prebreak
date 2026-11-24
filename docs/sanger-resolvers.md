# Saved-source resolvers for the Sanger case (PB-047)

Offline resolvers over the [PB-046 bundle](../examples/evaluation/sanger-run-01/sources.md),
so the merged lookup stages run unmodified on real Fresno County records. They
make no network calls and need no credits. They live in
`src/evaluation/sanger-resolvers.ts`, and each takes the bundle directory.

The sources are supplied by hand. A run over them tests reading, citing, and
conflict handling, not whether the engine can find sources on its own.

| Stage  | Resolver                     | Reads                           | Answers                                                                                     |
| ------ | ---------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------- |
| PB-024 | `sangerJurisdictionResolver` | City-limit exports              | County and permitting jurisdiction: Fresno County                                           |
| PB-025 | `sangerAssessorResolver`     | County parcel export            | `parcel.apn`                                                                                |
| PB-026 | `sangerGisResolver`          | County parcel export, FEMA      | `parcel.boundary`, `parcel.gross_acres`, `physical.flood_zone`                              |
| PB-028 | `sangerZoningResolver`       | County zoning export, Article 2 | `land_use.base_zoning_code`, `land_use.base_zoning_name`                                    |
| PB-029 | `sangerCodeStatuteResolver`  | Article 2, through PB-020       | Verbatim AE zone provisions for `land_use.base_zoning_name` and the requested `standards.*` |
| PB-059 | `sangerUseTable`             | Article 2 PDF, by text position | `standards.allowed_uses`: the AE column of Table 2-2                                        |

## Running them

Run PB-020 first with its page limit raised, because Article 2 has 138 pages and
the default limit is 100. Then pass the ordinance's extraction to the two
resolvers that quote it:

```ts
const { results } = await extractWorkspaceDocuments(ws, taskId, bundleDir, { maxPages: 500 });
const ordinance = results[0];

const location = await normalizeSubjectLocation(ws, taskId, {
  resolver: sangerJurisdictionResolver(bundleDir),
  retrievedOn,
});
const common = { locationPath: location.relativePath, retrievedOn };
await lookupParcelAssessor(ws, taskId, { ...common, resolver: sangerAssessorResolver(bundleDir) });
await lookupSiteGis(ws, taskId, { ...common, resolver: sangerGisResolver(bundleDir) });
await lookupZoningPlanning(ws, taskId, {
  ...common,
  resolver: sangerZoningResolver(bundleDir, ordinance),
});
await searchCodesAndStatutes(ws, taskId, {
  ...common,
  resolver: sangerCodeStatuteResolver(bundleDir, ordinance),
  zoningDistricts: ['AE20'],
});
```

Run the compiled build under plain `node`. Under `tsx`, the PDF worker runs out
of its 128 MB heap on this file.

The PB-043 evaluation runner ([docs/evaluation-run.md](evaluation-run.md)) is
the driver that runs this sequence for every request in the bundle:
`pnpm build && pnpm evaluation:run` builds a stakeholder workspace per request,
runs PB-020 and the five stages above on these resolvers, stores the proposals,
plans (or, with authorization, runs) the PB-032 and PB-033 synthesis steps,
saves the PB-019 result and PB-038 verification record, and writes a run record
under `tmp/evaluation/sanger-run-01/<runId>/` that PB-044 scores. Files kept out
of git are reported as absent in the record, exactly as these resolvers report
them unavailable.

## Rules they follow

- **Saved bytes only.** Every read is checked against the SHA-256 in
  `sources.manifest.json`. A changed or absent file makes that resolver or GIS
  layer `unavailable`, with the reason. Files kept out of git are absent on a
  fresh clone until `node scripts/sanger-bundle.mjs fetch` restores them.
- **One zone or no answer.** The zoning and FEMA queries cover the site's
  bounding box, not one parcel, so they tie a value to a parcel only when a single
  zone appears. Several zones give `split-zoned` or a GIS coverage gap.
- **Exact quotations.** Provisions are cut from PB-020's stored page text between
  fixed start and end strings (`ARTICLE_2_PROVISIONS`). If a string isn't on its
  page, the resolver reports `unavailable` instead of quoting something else.
  Locators use the `document:<id>;sha256:<hash>;page:N` form PB-038 parses.
- **One quotation per page.** PB-029 compares provisions by locator, and a page is
  the finest locator PB-038 accepts, so two passages from one page would be
  flagged as one provision quoted two ways.
- **Computed acreage.** `acresFromSquareFeet` divides the layer's `Shape__Area` by
  43,560 and rounds to two decimal places. A test checks the result against each
  parcel's outline.
- **APNs as the request writes them.** The County writes `33210004`, and the
  resolver returns `332-100-04` with the raw form in the supporting passage, so one
  number written two ways isn't a conflict.

## What the data doesn't answer

| Field or check                       | Why                                                                                                                                                                                                                              |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ownership.vesting_owner`            | The County does not publish ownership online.                                                                                                                                                                                    |
| `land_use.general_plan_designation`  | The bundle holds the General Plan as PDFs, not a layer, and the Sanger map is image-only. A designation read off a countywide map by eye wouldn't be a checkable source.                                                         |
| `land_use.overlay_zones`             | The zoning layer's blank `ZONE_CONDITION` doesn't prove there are no overlays.                                                                                                                                                   |
| `jurisdiction.sphere_or_annexation`  | No stage in this set proposes it. The LAFCo sphere map is a saved PDF, which the Tier 2 services resolver would use.                                                                                                             |
| County-vs-State Williamson Act check | Nothing to compare. The County layer has no contract attribute, and the State's 2025 layer has no record for these APNs or inside the bounding box. The run reports no conflict, and that doesn't show the land is uncontracted. |

The `standards.*` fields stay remaining in a fixed-rule run, because PB-029 quotes
and does not interpret. PB-032 and PB-033 turn the quotations into values.

## Table 2-2 (PB-059)

Table 2-2 lists each agricultural land use with a permit code under each zone
column (AE, AL, A-1, A-2). PB-020's extracted text drops the columns: a row
such as "Plant Nurseries D" does not say which zone the D is under. So
`sangerUseTable` reads the saved Article 2 PDF again, after checking its
SHA-256 against the manifest, and keeps each word's position:

- The pages are those carrying the "TABLE 2-2" title: 10, 11, 13, 15, and 16.
- Rows are the bands between the table's drawn row lines. A band in the title's
  bold font is a heading, and a band with no code is a use no listed zone allows
  ("Low Barrier Navigation Center").
- A code is placed under the column heading nearest its centre, within 12
  points. The "See Section" column and the key below the table are not rows.
- Anything in the zone columns that is not a code, a code under no column, or a
  page without row lines is a refusal, and one refusal withholds the whole list.

The AE column allows 100 uses, from "Agricultural Accessory Storage,
Structures, and Uses: P (permitted use)" to "Temporary Mill/Chipping
Facilities: P (permitted use)", including "Single-Family Dwelling: P
(permitted use)". Each list item names its code's meaning from the table's
key.

`sangerSavedRecordReader` (version 2) verifies each item by re-hashing the PDF
and re-reading the item's cell. An item whose value differs from the cell is
`contradicted`, a use left blank under the column is `unsupported`, and changed
bytes leave it `unverifiable`.

## Known limits

- **Parcel 332-080-39.** Its city-limit query returns both the County and Sanger.
  The saved export has no geometry, so it can't show whether the parcel only touches
  the boundary or lies partly inside the city. PB-024 records Fresno County at medium
  confidence, with a caveat. The other three parcels return only the County.
- **PB-024's city aspect.** The resolver answers `city: null`, but the stage then
  falls back to its supplied-data rule and records "Fresno County" as the city. This
  bundle doesn't request `parcel.city`, so nothing is proposed from it. Requesting
  that field would propose a wrong value until the stage changes.
- **AE only.** The provisions cover the site's AE zoning, and a different zoning
  district gets `not-found`.
- **Tier 2.** There is no services resolver yet, for the LAFCo and CEC captures.

## Verification

`tests/evaluation/sanger-resolvers.test.ts` covers each resolver's contract, found
and not-found APNs, changed and absent files, split zones, and acreage. It runs all
five stages over the site request, and PB-024, PB-025, PB-026, and PB-028 over the
three parcel requests. It also checks every quotation against the text PB-038
indexes, and that a repeat run reuses the same artifacts. Tests that
need files kept out of git are skipped when those files are absent, as they are on CI.
