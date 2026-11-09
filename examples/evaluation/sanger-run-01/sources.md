# Sanger evaluation case: saved sources (PB-046)

The four-parcel site in unincorporated Fresno County: APNs 332-080-39,
332-100-04 (anchor), 332-100-22, and 332-100-23.

- `requests/` holds one site request and three parcel-identity requests.
- `sources/` holds the public records, saved exactly as each publisher
  returned them.
- `sources.manifest.json` lists every source with its URL, retrieval time,
  SHA-256, publisher, as-of date, licence note, and whether the file is in
  git.

## How the sources were collected

Every source was found on its publisher's own site or service: the County of
Fresno Data Sharing hub and website, the California Department of
Conservation GIS server, FEMA's National Flood Hazard Layer service, Fresno
LAFCo, and the City of Sanger. The stakeholder's consulting report is not in
this bundle and was not used to find, choose, or check any source.

`node scripts/sanger-bundle.mjs fetch` downloads the scripted sources, and
`node scripts/sanger-bundle.mjs manifest` hashes every saved file. The map
queries are reproducible from the URLs in the manifest. The parcel query
selects the four APNs. The zoning, Williamson Act, FEMA, and farmland queries
use the four parcels' bounding box, computed from the saved parcel export.
The city-limit queries use each parcel's own outline. Those four are POST
requests, so the manifest also records each request body.

fresnocountyca.gov refuses scripted downloads, so the Article 2 PDF and the
County General Plan were saved by hand in a browser from the URLs in the
manifest. Their retrieval time is the saved file's modification time.

## Not in git

These files are listed and hashed in the manifest but are not committed:

| File                                                           | Reason                                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `sources/fresno-county/county-parcels.geojson`                 | The County parcel layer states no licence (its zoning and city-limit layers are CC0) |
| `sources/doc/williamson-act-2025-*`                            | The Department of Conservation does not allow redistribution without permission      |
| `sources/sanger/sanger-2035-gp-land-use-map-2023-10-02.pdf`    | About 25 MB                                                                          |
| `sources/fresno-county/fresno-county-general-plan-2024-02.pdf` | About 10 MB                                                                          |

Run `node scripts/sanger-bundle.mjs fetch` to download the scripted ones
again; the manifest's hash shows whether the publisher's data has changed
since.

## Could not be obtained, or not found

- **Ownership records.** The County's GIS pages say it cannot publish ownership on the
  internet (citing Government Code section 6254.21) and refer requests to the
  Assessor's office. `ownership.vesting_owner` has no online source.
- **County Williamson Act contract attribute.** The County parcel layer has
  only APN, agency code, active date, roll year, and shape area. It carries
  no Williamson Act or contract fields, so it cannot be compared with the
  State's enrollment layer.
- **Williamson Act 2025, all four APNs: not found.** The State's 2025
  enrollment layer has no record with any of the four APNs, and no enrolled
  feature intersects the site's bounding box. Both query results are saved.
- **Parcel acreage.** The County parcel layer has no acreage attribute.
  `Shape__Area` is the polygon's area in square feet (NAD83 California zone 4,
  EPSG:2228); acreage has to be computed from it.
- **Sphere of influence as map data.** Fresno LAFCo publishes the Sanger
  sphere of influence as a PDF map (August 7, 2023), not as a layer. The PDF
  is saved.
- **FEMA as-of date.** The NFHL layers state no as-of date. The saved
  records carry their own FIRM panel effective date.

## Not collected

Tier 2 sources outside this bundle's list: USFWS National Wetlands Inventory
and CEC utility service territories.
