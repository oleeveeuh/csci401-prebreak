# PB-027: physical conditions and services lookup

Reads the PB-024 subject-location artifact, asks an injected services
resolver about utilities, public services, access, and site conditions, and
turns supported answers into proposals for the
[PB-021 evidence store](evidence-store.md). It follows the PB-025 and
[PB-026](site-gis.md) stage pattern: every outcome publishes an artifact, and
the caller stores the proposals.

## API

`src/orchestration/site-services.ts`:

- `lookupSiteServices(workspacePath, taskId, options)` publishes
  `research/site-services/services-<sha256>.json` and returns
  `{ relativePath, path, repeated, result, proposals }`. Pass `proposals` to
  `appendEvidence`.
- `readSiteServices(workspacePath, taskId, relativePath)` reads an artifact
  back, checking its content hash, task, and saved request.
- `ServicesResolver` is the adapter interface. It returns raw JSON, which the
  stage validates with `ServicesResolverOutput`.

`options`: `resolver`, `locationPath`, and `retrievedOn` (required, never
defaulted to the clock). `retrievedOn` is also every stored record's
`recordedAt`, so re-running the same lookup and appending again does not
collide with the earlier records.

No network access happens here. `scripts/fixture-services.mjs` is an offline
resolver with fictional data.

## Fields and groups

Each field belongs to a group (`SERVICES_FIELDS`). The group decides which
kinds of source can support it (`SUPPORTING_SOURCE_KINDS`).

| Group            | Fields                                                                                                                        | Supported by                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `service`        | water and sewer provider and service status, stormwater, electric, gas, telecom, fire, police, schools, refuse                | service-area map, provider record, will-serve letter, public record, dataset |
| `capacity`       | `services.water_capacity`, `services.sewer_capacity`, `services.electric_capacity`                                            | **will-serve letter or capacity study only**                                 |
| `site-condition` | site access, road conditions, utility poles, overhead and underground lines, pipelines, wells or septic, encroachments, trees | site survey, public record, provider record                                  |
| `environmental`  | geotechnical, drainage, protected species, cultural resources, air quality                                                    | site survey, public record, dataset                                          |

`services.transit` and the GIS layers belong to PB-026. Together, PB-026 and
PB-027 cover every `physical` and `services` field in the catalog.

## Rules

1. **Availability is not capacity.** A service-area map or provider record
   shows a parcel can be served. Only a will-serve letter or capacity study
   confirms capacity. A capacity answer from any other source becomes
   `requires-document`, with no evidence proposed. The same applies to any
   group: a source that cannot confirm a group never fills it.
2. **Every requested field gets an explicit outcome** in the artifact's
   `fields`, each with a reason:
   - `supported`, with the IDs of its evidence;
   - `not-found`: the source looked and found nothing;
   - `unavailable`: the source could not be read;
   - `requires-document`, with the documents to ask for;
   - `unknown`: no source answered, the parcel match was not confirmed, or the
     value did not fit the field.

   This holds for whole-lookup outcomes too. If the resolver is unavailable,
   finds nothing, or matches several parcels, every requested field is still
   listed, as `unavailable`, `not-found`, or `unknown`.

3. **Unanswered fields get a default.** Capacity fields default to
   `requires-document` (a will-serve letter or capacity study), site
   conditions to `requires-document` (a site survey or photos), and everything
   else to `unknown`.
4. **Parcel identity uses PB-026's rule.** A supported answer counts only when
   matched to PB-024's APN by APN or boundary; a point-only match becomes
   `unknown`.
5. **Only requested fields are proposed.** Others go to `outOfScope` with a
   reason, so the batch always passes PB-021's scope check.

The resolver contract enforces the shape: a `supported` finding needs a
source, a parcel match, and a value; an unsupported finding may not carry a
value; and a finding may not name a source that does not exist.

## Sources

Each source has a citation, publisher, `kind` (service-area map, provider
record, will-serve letter, capacity study, site survey, public record, or
dataset), the issuing level (`authorityLevel`), and optional `url` and `asOf`.
Every proposed value cites its source with `retrievedOn`. Facts from a site
survey use `claimType: 'site-observation'`; others use `'document-extract'`.

## Quotable answers

A found artifact's `findings` array keeps the resolver's raw answers for
provenance — including ones this stage declined (a capacity-from-map, a
point-only match, an invalid value). The **only** values a consumer may quote
are `proposedServicesValues` (and, per field, the `supported` entries in
`fields`, whose `evidenceIds` point at the stored evidence).

## Conflicts

Disagreeing supported values become a `ConflictRecord`, including a value that
disagrees with evidence another stage already stored for the same field.
Numbers within 1% count as agreeing. The record's description states how many
evidence items carry how many distinct values (values themselves are
truncated), so agreeing items are never counted as extra dissenting sources.
Values are listed in a fixed order, so re-running the lookup reproduces the
same record.

## Limitations

- Only the offline fixture resolver exists. Real sources (utility service-area
  maps, broadband maps, district boundaries, right-of-way records) are a
  separate decision.
- Value encodings follow PB-025's string-storage convention; exported shapes are finalized by [ADR 0001](adr/0001-output-contract.md).
