# Run 2: Sanger live run with the output and reviewer fixes, 2026-11-18

Second paid run, on `main` at `a29167c` (PR #95 and Langfuse tracing), with the support reviewer, under its own authorization (`--allow-rerun`, $3 ceiling). Adopted readings now become findings once code types them, and the reviewer judges the typed value. The run was traced in the team's Langfuse project (88 events sent, 0 rejected).

**Known problem in this run:** `standards.allowed_uses` reached the output as the sentence introducing Table 2-2, not a list of uses. The reviewer marked it `unsupported` and scoring counts it as a difference (`our-error`). The follow-up fix accepts a list reading only when it is an actual list.

## Run

- Run `20261118T180325Z-fe2e7ad8`, mode `live`, status `completed`, engine `a29167c`.
- 20 requests; 62420 input and 36763 output tokens; **$0.49247**; 244 s; 0 failures.

## Synthesis requests, site task

| Field | Outcome |
| --- | --- |
| `land_use.base_zoning_code` | adopted |
| `land_use.base_zoning_name` | adopted |
| `land_use.general_plan_designation` | refused |
| `land_use.overlay_zones` | refused |
| `standards.allowed_uses` | adopted |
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
| `standards.allowed_uses` | evidenced | Table 2-2 indicates the uses allowed within each agricultural zone ... | differs (our-error) | unsupported | Zoning Ordinance |
| `standards.max_density` | evidenced | 0.05 | agrees | unsupported | Zoning Ordinance |
| `standards.min_lot_area` | evidenced | 20 | agrees | verified | Zoning Ordinance |
| `standards.front_setback` | evidenced | 35 | agrees | verified | Zoning Ordinance |
| `standards.side_setback` | evidenced | 20 | agrees | verified | Zoning Ordinance |
| `standards.rear_setback` | evidenced | 20 | agrees | verified | Zoning Ordinance |
| `standards.max_height` | evidenced | 35 | agrees | verified | Zoning Ordinance |
| `standards.max_lot_coverage` | remaining |  | report answers, run did not | - |  |
| `physical.flood_zone` | evidenced | Zone X (AREA OF MINIMAL FLOOD HAZARD) | differs (scope) | unverifiable | FEMA National Flood Hazard Layer |

**Totals:** 16 of 22 fields in the output. Report: 11 agree, 4 differ, 6 answered by the report but not the run. Check: 6 verified, 2 unsupported, 8 unverifiable.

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
