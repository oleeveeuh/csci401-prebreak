# Run 1: Sanger live run, 2026-11-18

First paid run, on `main` at `fdc2fac`, with the support reviewer. Claude read seven fields correctly, but adopted readings did not reach the output yet, and the reviewer was shown the whole quoted passage rather than the reading. PR #95 fixed both; see `../run-2/`.

The adopted readings for this run are in the evidence store (`workspaces/task-aa7b441e…/evidence/store-1/`): zoning code AE20, zoning name Exclusive Agricultural, minimum lot size 20 acres, setbacks 35 / 20 / 20 ft, height 35 ft. Of the 12 support reviews, 3 said `supports` and 9 `insufficient`, each because the value offered was the whole passage.

## Run

- Run `20261118T172250Z-163b23c6`, mode `live`, status `completed`, engine `fdc2fac`.
- 20 requests; 61395 input and 37200 output tokens; **$0.49479**; 240 s; 0 failures.

## Synthesis requests, site task

| Field | Outcome |
| --- | --- |
| `land_use.base_zoning_code` | adopted |
| `land_use.base_zoning_name` | adopted |
| `land_use.general_plan_designation` | refused |
| `land_use.overlay_zones` | refused |
| `standards.allowed_uses` | normalization-rejected |
| `standards.max_density` | deterministic-skipped |
| `standards.min_lot_area` | adopted |
| `standards.front_setback` | adopted |
| `standards.side_setback` | adopted |
| `standards.rear_setback` | adopted |
| `standards.max_height` | adopted |
| `standards.max_lot_coverage` | normalization-rejected |

## Site parcel, APN 332-100-04: every requested field

- **Report:** agreement with the stakeholder's consulting report, scored by PB-044. The report's own values are not on this branch; a difference is classified as `scope` (precision, naming, or wording) or `our-error`.
- **Check:** the claim's verification. `verified`: the support reviewer confirmed the cited passage establishes the value. `unverifiable`: nothing could settle it (lookup-record values, which the reviewer does not judge). `unsupported`: the review or a form check failed.

| Field | Output | Value | Report | Check | Cited source |
| --- | --- | --- | --- | --- | --- |
| `parcel.apn` | evidenced | 332-100-04 | agrees | unverifiable | the request itself; Fresno County regional parcels (REGIONAL_PARCELS_VW) |
| `parcel.gross_acres` | evidenced | 78.76 | differs (scope) | unverifiable | Fresno County regional parcels (REGIONAL_PARCELS_VW) |
| `parcel.county` | evidenced | Fresno County | agrees | unverifiable | Fresno County regional city limits (REGIONAL_CITY_LIMITS_VW) |
| `parcel.state` | evidenced | CA | agrees | unverifiable | the request itself |
| `parcel.boundary` | evidenced | County parcel layer REGIONAL_PARCELS_VW, OBJECTID 90979, APN 33210004 | not in report | unverifiable | Fresno County regional parcels (REGIONAL_PARCELS_VW) |
| `ownership.vesting_owner` | remaining |  | report answers, run did not | - |  |
| `jurisdiction.controlling_entity` | remaining |  | report answers, run did not | - |  |
| `jurisdiction.planning_agency` | evidenced | Fresno County | differs (scope) | unverifiable | Fresno County regional city limits (REGIONAL_CITY_LIMITS_VW) |
| `jurisdiction.sphere_or_annexation` | remaining |  | report answers, run did not | - |  |
| `land_use.base_zoning_code` | evidenced | AE20 | agrees | unverifiable | Fresno County regional zoning (REGIONAL_ZONING_VW) |
| `land_use.base_zoning_name` | evidenced | Exclusive Agricultural | agrees | verified | Zoning Ordinance |
| `land_use.general_plan_designation` | remaining |  | report answers, run did not | - |  |
| `land_use.overlay_zones` | remaining |  | report answers, run did not | - |  |
| `standards.allowed_uses` | remaining |  | report answers, run did not | - |  |
| `standards.max_density` | evidenced | 0.05 | agrees | unsupported | Zoning Ordinance |
| `standards.min_lot_area` | remaining |  | report answers, run did not | - |  |
| `standards.front_setback` | remaining |  | report answers, run did not | - |  |
| `standards.side_setback` | remaining |  | report answers, run did not | - |  |
| `standards.rear_setback` | remaining |  | report answers, run did not | - |  |
| `standards.max_height` | remaining |  | report answers, run did not | - |  |
| `standards.max_lot_coverage` | remaining |  | report answers, run did not | - |  |
| `physical.flood_zone` | evidenced | Zone X (AREA OF MINIMAL FLOOD HAZARD) | differs (scope) | unverifiable | FEMA National Flood Hazard Layer |

**Totals:** 10 of 22 fields in the output. Report: 6 agree, 3 differ, 12 answered by the report but not the run. Check: 1 verified, 1 unsupported, 8 unverifiable.

## The three other parcels

| APN | Status | Fields | Values | Check |
| --- | --- | --- | --- | --- |
| 332-080-39 | completed | 4 of 7 | apn 332-080-39; gross_acres 20.09; county Fresno County; state CA | 4 unverifiable |
| 332-100-22 | completed | 4 of 7 | apn 332-100-22; gross_acres 74.84; county Fresno County; state CA | 4 unverifiable |
| 332-100-23 | completed | 4 of 7 | apn 332-100-23; gross_acres 8.73; county Fresno County; state CA | 4 unverifiable |

## Sources

All 15 saved sources matched their SHA-256 in `sources.manifest.json` before any stage read them.

| Source id | Hash check |
| --- | --- |
| `county-parcels` | verified |
| `county-zoning-site` | verified |
| `county-city-limits-33208039` | verified |
| `county-city-limits-33210004` | verified |
| `county-city-limits-33210022` | verified |
| `county-city-limits-33210023` | verified |
| `doc-williamson-act-2025-apns` | verified |
| `doc-williamson-act-2025-site` | verified |
| `fema-nfhl-flood-zones-site` | verified |
| `fema-nfhl-firm-panels-site` | verified |
| `doc-fmmp-2022-site` | verified |
| `lafco-sanger-sphere-map` | verified |
| `sanger-2035-gp-land-use-map` | verified |
| `county-zoning-ordinance-article-2` | verified |
| `county-general-plan-2024` | verified |

Cited by at least one output value:

- FEMA National Flood Hazard Layer, flood hazard zones intersecting the site bounding box
- Fresno County Zoning Ordinance, Article 2: Zones, Allowable Land Uses, and Zone Specific Standards (March 2026)
- Fresno County regional city limits (REGIONAL_CITY_LIMITS_VW), areas intersecting parcel 332-080-39
- Fresno County regional city limits (REGIONAL_CITY_LIMITS_VW), areas intersecting parcel 332-100-04
- Fresno County regional city limits (REGIONAL_CITY_LIMITS_VW), areas intersecting parcel 332-100-22
- Fresno County regional city limits (REGIONAL_CITY_LIMITS_VW), areas intersecting parcel 332-100-23
- Fresno County regional parcels (REGIONAL_PARCELS_VW), the four site APNs
- Fresno County regional zoning (REGIONAL_ZONING_VW), zones intersecting the site bounding box
- Validated research request subject

The rest were checked but not cited: the Williamson Act exports (no record for these APNs), the FIRM panel and farmland layers, the LAFCo sphere map and both General Plan PDFs (no lookup reads them yet).
