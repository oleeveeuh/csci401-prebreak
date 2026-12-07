# Run 8: Sanger Lead run, 2026-12-06 (the result to report)

Full Lead run of the 22 Sanger site fields with no documents supplied, on `fix/lead-reply-packet` at `8fefa28`. The Lead's specialists found every source themselves with `web_search` and `web_fetch`. The workspace is under `task-a665cb297f301bfc7b712d5c683e81a32c84d5873db633128fe72603d26db257/`; `run.log` is the command's output and `authorization.json` the authorization it ran under.

## Run

- Task `6ddab93a-68a3-4571-b11e-c55026e447ee`, model `claude-sonnet-5-5`, outcome `finished` (every step is done or dropped).
- Authorization: $5 and 240 requests, 2026-12-06.
- Per launch: 7 requests, 12 tool calls, $0.5.
- Spent: 28 launches, 124 requests (11 support reviews), 91 tool calls, 947471 input and 28389 output tokens, **$2.1788** measured, 303 s.

## Score (PB-075)

- Coverage: 21/22 requested fields attempted (95%), 1 remaining
- Accuracy: 12/14 compared values agree (86%); 0 conflict(s) include the reference value
- Citations: 14/14 value claims cite a source (100%); verified sources 47%
- Claims: supported-and-correct 7, unsupported 4, unverifiable 3, not-a-claim 8
- Reference limitations matched: not-applicable 1/1

## Site parcel, APN 332-100-04: every requested field

- **Report:** agreement with the consulting-report reference. The reference values are not on this branch.
- **Check:** `verified` (the support reviewer confirmed the cited passage), `unsupported` (the review or a form check failed), `unverifiable` (nothing could settle it), `not-applicable` (no value to check).
- Long values are cut at 80 characters by the scorer.

| Field | Output | Value | Report | Check | Cited source |
| --- | --- | --- | --- | --- | --- |
| `jurisdiction.controlling_entity` | evidenced | Fresno County | agrees | verified | www.fresnocountyca.gov…orks-and-planning/development-services-division/planning-and-land-use |
| `jurisdiction.planning_agency` | evidenced | Planning and Land Use | differs (scope) | unsupported | www.fresnocountyca.gov…orks-and-planning/development-services-division/planning-and-land-use |
| `jurisdiction.sphere_or_annexation` | requires-document |  | report answers; run gave a status | not-applicable |  |
| `land_use.base_zoning_code` | evidenced | AE20 | agrees | verified | gisprod10.co.fresno.ca.us/PublicWorks/PublicWorks_Zoning/MapServer/11/query |
| `land_use.base_zoning_name` | evidenced | Exclusive Agricultural | agrees | verified | gisprod10.co.fresno.ca.us/PublicWorks/PublicWorks_Zoning/MapServer/11/query |
| `land_use.general_plan_designation` | not-found |  | report answers; run gave a status | not-applicable |  |
| `land_use.overlay_zones` | not-found |  | report answers; run gave a status | not-applicable |  |
| `ownership.vesting_owner` | evidenced | CHOOLJIAN FARMS | agrees | unsupported | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `parcel.apn` | evidenced | 33210004 | agrees | verified | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `parcel.boundary` | requires-document |  | not in report | not-applicable |  |
| `parcel.county` | not-found |  | report answers; run gave a status | not-applicable |  |
| `parcel.gross_acres` | evidenced | 80 | agrees | unsupported | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `parcel.state` | evidenced | CA | agrees | verified | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `physical.flood_zone` | evidenced | X | agrees | verified | hazards.fema.gov/public/NFHL/MapServer/28/query |
| `standards.allowed_uses` | evidenced | The maintaining, breeding, and raising of livestock of all kinds, The maintai… | differs | unverifiable | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.front_setback` | evidenced | 35 | agrees | unverifiable | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.max_density` | requires-document |  | report answers; run gave a status | not-applicable |  |
| `standards.max_height` | evidenced | 35 | agrees | unverifiable | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.max_lot_coverage` | not-applicable |  | agrees | not-applicable |  |
| `standards.min_lot_area` | evidenced | 20 | agrees | unsupported | gisprod10.co.fresno.ca.us/PublicWorks/PublicWorks_Zoning/MapServer/11/query; www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.rear_setback` | remaining |  | report answers; run did not | not-applicable |  |
| `standards.side_setback` | evidenced | 20 | agrees | verified | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
