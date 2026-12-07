# Run 12: Sanger Lead run, 2026-12-06 (merged code)

Full Lead run of the 22 Sanger site fields with no documents supplied, on `fix/lead-reply-packet` at `d1c892d` (merged with `main`'s verified-only publishing). The Lead's specialists found every source themselves with `web_search` and `web_fetch`. The workspace is under `task-a665cb297f301bfc7b712d5c683e81a32c84d5873db633128fe72603d26db257/`; `run.log` is the command's output and `authorization.json` the authorization it ran under.

## Run

- Task `6ddab93a-68a3-4571-b11e-c55026e447ee`, model `claude-sonnet-5-5`, outcome `finished` (every step is done or dropped).
- Authorization: $5 and 240 requests, 2026-12-06.
- Per launch: 7 requests, 12 tool calls, $0.5.
- Spent: 29 launches, 122 requests (18 support reviews), 78 tool calls, 855472 input and 28414 output tokens, **$1.9951** measured, 308 s.

## Score (PB-075)

- Coverage: 16/22 requested fields attempted (73%), 6 remaining
- Accuracy: 8/8 compared values agree (100%); 0 conflict(s) include the reference value
- Citations: 9/9 value claims cite a source (100%); verified sources 100%
- Claims: supported-and-correct 8, supported-no-reference 1, not-a-claim 13
- Reference limitations matched: not-applicable 1/1

## Site parcel, APN 332-100-04: every requested field

- **Report:** agreement with the consulting-report reference. The reference values are not on this branch.
- **Check:** `verified` (the support reviewer confirmed the cited passage), `unsupported` (the review or a form check failed), `unverifiable` (nothing could settle it), `not-applicable` (no value to check).
- Long values are cut at 80 characters by the scorer.

| Field | Output | Value | Report | Check | Cited source |
| --- | --- | --- | --- | --- | --- |
| `jurisdiction.controlling_entity` | not-found |  | report answers; run gave a status | not-applicable |  |
| `jurisdiction.planning_agency` | remaining |  | report answers; run did not | not-applicable |  |
| `jurisdiction.sphere_or_annexation` | not-found |  | report answers; run gave a status | not-applicable |  |
| `land_use.base_zoning_code` | evidenced | AE20 | agrees | verified | gisprod10.co.fresno.ca.us/PublicWorks/PublicWorks_Zoning/MapServer/11/query |
| `land_use.base_zoning_name` | evidenced | Exclusive Agricultural | agrees | verified | gisprod10.co.fresno.ca.us/PublicWorks/PublicWorks_Zoning/MapServer/11/query |
| `land_use.general_plan_designation` | remaining |  | report answers; run did not | not-applicable |  |
| `land_use.overlay_zones` | not-found |  | report answers; run gave a status | not-applicable |  |
| `ownership.vesting_owner` | remaining |  | report answers; run did not | not-applicable |  |
| `parcel.apn` | evidenced | 33210004 | agrees | verified | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `parcel.boundary` | evidenced | [[[6391929.2937487215,2132969.4487772137],[6393125.8563162237,2132969.1223343… | not in report | verified | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `parcel.county` | not-found |  | report answers; run gave a status | not-applicable |  |
| `parcel.gross_acres` | remaining |  | report answers; run did not | not-applicable |  |
| `parcel.state` | evidenced | CA | agrees | verified | gisprod10.co.fresno.ca.us/FC_PARCEL_SELECT/MapServer/0/query |
| `physical.flood_zone` | evidenced | X | agrees | verified | hazards.fema.gov/public/NFHL/MapServer/28/query |
| `standards.allowed_uses` | remaining |  | report answers; run did not | not-applicable |  |
| `standards.front_setback` | evidenced | 35 | agrees | verified | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.max_density` | not-found |  | report answers; run gave a status | not-applicable |  |
| `standards.max_height` | evidenced | 35 | agrees | verified | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
| `standards.max_lot_coverage` | not-applicable |  | agrees | not-applicable |  |
| `standards.min_lot_area` | requires-document |  | report answers; run gave a status | not-applicable |  |
| `standards.rear_setback` | remaining |  | report answers; run did not | not-applicable |  |
| `standards.side_setback` | evidenced | 20 | agrees | verified | www.fresnocountyca.gov…-planning/zoning-ordinance/816-ae-exclusive-agricultural-district.pdf |
