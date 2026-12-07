# Run 9: Sanger Lead run, 2026-12-06 (same code as run 8)

A second full run on the same code and request as run 8 (`8fefa28`), to see how much results vary. The workspace is under `task-a665cb297f301bfc7b712d5c683e81a32c84d5873db633128fe72603d26db257/`.

## Run

- Task `6ddab93a-68a3-4571-b11e-c55026e447ee`, model `claude-sonnet-5-5`, outcome `finished` (every step is done or dropped).
- Authorization: $5 and 240 requests, 2026-12-06.
- Per launch: 7 requests, 12 tool calls, $0.5.
- Spent: 28 launches, 119 requests (12 support reviews), 82 tool calls, 874854 input and 27172 output tokens, **$2.0214** measured, 297 s.

## Score (PB-075)

- Coverage: 19/22 requested fields attempted (86%), 3 remaining
- Accuracy: 11/14 compared values agree (79%); 0 conflict(s) include the reference value
- Citations: 15/15 value claims cite a source (100%); verified sources 53%
- Claims: supported-and-correct 7, supported-no-reference 1, unsupported 5, unverifiable 2, not-a-claim 7
- Reference limitations matched: not-applicable 1/1

## Site parcel, APN 332-100-04: every requested field

- **Report:** agreement with the consulting-report reference. The reference values are not on this branch.
- **Check:** `verified` (the support reviewer confirmed the cited passage), `unsupported` (the review or a form check failed), `unverifiable` (nothing could settle it), `not-applicable` (no value to check).
- Long values are cut at 80 characters by the scorer.

| Field | Output | Value | Report | Check | Cited source |
| --- | --- | --- | --- | --- | --- |
| `jurisdiction.controlling_entity` | not-found |  | report answers; run gave a status | not-applicable |  |
| `jurisdiction.planning_agency` | evidenced | Public Works and Planning | differs (scope) | unsupported | www.fresnocountyca.gov…orks-and-planning/development-services-division/planning-and-land-use |
| `jurisdiction.sphere_or_annexation` | evidenced | Sanger | differs | unsupported | gisprod10.co.fresno.ca.us/PublicWorks/PublicWorks_Zoning/MapServer/6/query |
| `land_use.base_zoning_code` | evidenced | AE20 | agrees | verified | gisprod10.co.fresno.ca.us/PublicWorks/PublicWorks_Zoning/MapServer/11/query |
| `land_use.base_zoning_name` | evidenced | Exclusive Agricultural | agrees | verified | gisprod10.co.fresno.ca.us/PublicWorks/PublicWorks_Zoning/MapServer/11/query |
| `land_use.general_plan_designation` | remaining |  | report answers; run did not | not-applicable |  |
| `land_use.overlay_zones` | remaining |  | report answers; run did not | not-applicable |  |
| `ownership.vesting_owner` | evidenced | CHOOLJIAN FARMS | agrees | unsupported | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `parcel.apn` | evidenced | 33210004 | agrees | verified | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `parcel.boundary` | evidenced | [[6391929.2937487215,2132969.4487772137],[6393125.8563162237,2132969.12233430… | not in report | verified | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `parcel.county` | not-found |  | report answers; run gave a status | not-applicable |  |
| `parcel.gross_acres` | evidenced | 80 | agrees | unsupported | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `parcel.state` | evidenced | CA | agrees | verified | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `physical.flood_zone` | evidenced | X | agrees | verified | hazards.fema.gov/public/NFHL/MapServer/28/query |
| `standards.allowed_uses` | evidenced | The maintaining, breeding, and raising of livestock of all kinds, The maintai… | differs | unverifiable | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.front_setback` | evidenced | 35 | agrees | verified | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.max_density` | evidenced | 0.05 | agrees | unsupported | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.max_height` | evidenced | 35 | agrees | verified | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.max_lot_coverage` | not-applicable |  | agrees | not-applicable |  |
| `standards.min_lot_area` | requires-document |  | report answers; run gave a status | not-applicable |  |
| `standards.rear_setback` | remaining |  | report answers; run did not | not-applicable |  |
| `standards.side_setback` | evidenced | 20 | agrees | unverifiable | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
