# Project input contract

This describes the **legacy original-brief contract**. For Deliverable 3, use
[the standalone research-request intake](research-request.md), which accepts
Aaron's supplied example without a unit count or application project ID.
The two workspace formats are deliberately separate; neither migrates the other.

This contract follows the sponsor's **USC CSCI 401 capstone project spec**,
sections **Inputs / Project brief** and **Resolved site context**, and the
**Prebreak Student Entitlement Primer**, pages 1, 3, and 4. The team's submitted
Deliverable 2, section 3.2, preserves those same input categories.

The sources are the original capstone project spec and the given real estate
entitlement primer. They are not copied into this repository.

These are application-owned TypeScript/Zod contracts. The authoritative
`@prebreak/schemas` package was not available in this checkout when this change
was made. Field names and representation choices below are local conventions;
compatibility with the sponsor's exact wire format remains an integration task.

## Customer brief and application metadata

`ProjectBrief` accepts the four conceptual research inputs. The parcel locator
has two properties because county and APN identify the parcel together.

| Sponsor field         | Local property           | Required? | Representation                                             |
| --------------------- | ------------------------ | --------- | ---------------------------------------------------------- |
| Parcel locator        | `county`, `parcelNumber` | Yes, both | Nonempty strings; `parcelNumber` is the APN                |
| Target units          | `targetUnits`            | Yes       | Positive integer                                           |
| Project type          | `projectType`            | Yes       | Nonempty text; sponsor examples are not an exhaustive enum |
| Description           | `description`            | Yes       | Nonempty text                                              |
| Known street address  | `siteAddress`            | No        | Applicant-supplied text                                    |
| Tenure                | `tenure`                 | No        | `rental` or `for-sale`                                     |
| Affordability         | `affordability`          | No        | `affordableUnitsPercent` and `amiBand`, supplied together  |
| Claimed approval path | `claimedApprovalPath`    | No        | Applicant claim, not verified eligibility                  |
| Known acreage         | `knownAcreage`           | No        | Applicant-stated acres                                     |

`ProjectInput` extends this brief with the application-owned `projectId` used by
workspace orchestration. A display `name` and `suppliedOn` date are optional
metadata. Customers do not need to supply internal IDs, dates, names, city, ZIP,
coordinates, or run settings to validate their brief.

For example, a caller validates the brief, then adds its own project identity:

```ts
import { ProjectBrief, ProjectInput } from '../src/schemas/index.js';

// Synthetic demo data only. This APN is not a verified property.
const brief = ProjectBrief.parse({
  county: 'San Bernardino',
  parcelNumber: '0000-000-00-0000',
  targetUnits: 12,
  projectType: 'multifamily',
  description: 'Propose 12 homes on the identified parcel.',
});

const input = ProjectInput.parse({ ...brief, projectId: 'example-project' });
```

The workspace initializer takes `input`; it does not invent missing applicant
information. County/APN identification does not itself prove a legal building
lot or a surveyed boundary, as the primer explains.

## Validation choices

- APNs remain strings. Only surrounding whitespace is trimmed; leading zeros,
  internal separators, and county-specific formats survive. No numeric coercion
  or universal APN regex is applied.
- `targetUnits` is a positive whole-number planning target. This is a local
  validation choice for the specification's approximate number of homes, not a
  sponsor-confirmed numeric schema or a computed site capacity.
- Affordability percentages use the inclusive range 0–100; decimals are allowed.
  `amiBand` preserves nonempty text such as `50–80% AMI`, with no inferred income
  category or determination of legal eligibility. Omitting affordability does
  not mean zero affordable units.
- Supplied acreage is a positive finite number of acres. Omission means it was
  not provided. It is not converted to zero or silently used as measured acreage.
- Optional brief fields can be omitted. If supplied, invalid types and blank
  text are rejected. Null is not a substitute for an omitted optional brief field.
- Objects are strict: unexpected keys are rejected rather than silently dropped.
  In particular, resolved facts belong in `ResolvedSiteContext`.

## Resolved site context

`ResolvedSiteContext` accepts site facts supplied by Prebreak or a future
resolver. `ResolvedSiteContextInput` is its pre-parse TypeScript type, allowing
omitted fields to normalize to explicit `null` values in the saved workspace.

| Site information                | Local property                                          |
| ------------------------------- | ------------------------------------------------------- |
| Situs address, city, state, ZIP | `situsAddress`, `city`, `stateOrProvince`, `postalCode` |
| Latitude/longitude              | `coordinates`                                           |
| Resolved parcel identifiers     | `parcels` with authority and parcel ID                  |
| Parcel boundary                 | `parcelBoundary`                                        |
| Measured acreage                | `measuredAcreage`                                       |
| Governing authority             | `permittingJurisdiction` with `name` and `level`        |
| Jurisdiction hierarchy          | `jurisdictionChain`, most specific first                |
| Parcel source                   | `parcelDataSource` with name and optional URL           |
| Provider confidence or caveat   | `matchConfidence`, `matchCaveat`                        |
| Resolution time                 | `resolvedAt`                                            |

A county-level permitting jurisdiction is valid without a city. A partial
context is valid intake: missing site facts remain unknown and can guide later
research. Null means unresolved; it does not prove that a feature is absent.
Use `matchCaveat` for a known qualification, such as an unincorporated location
or an approximate parcel match.

Without supplied context, initialization writes a context containing the
application project ID and null site fields. It does not copy a claimed street
address into `situsAddress`, turn `knownAcreage` into `measuredAcreage`, or assume
the applicant's county is the permitting authority. With supplied context, it
writes the **parsed** result so trimmed values and explicit unknowns persist.
A context with a different project ID is rejected before files are created.

Boundary data is preserved as a JSON object; this change does not validate GIS
topology, georeference, or legal boundary accuracy. Provider confidence is text
so its meaning is retained without manufacturing a numerical score. This is
input handling, not geocoding or factual verification.

## Migration from the foundation scaffold

Workspace format is now **2** because the saved input contract and unresolved
site-context representation have changed. Existing version-1 workspaces are
rejected by inspection; create a fresh workspace with a spec-aligned brief.
Do not relabel a version-1 workspace as version 2 without converting its data.

Callers should replace `intendedProgram` with separate `targetUnits`,
`projectType`, and `description` fields and provide county/APN. Address-only
requests can no longer masquerade as complete briefs. Narrative constraints or
notes can be included in the description; derived city/state/ZIP belong in site
context. Application name and supplied date are optional.

The example workspace uses a clearly labeled synthetic parcel, omits an
address, and still runs the existing credential-free lead demonstration. It
does not execute entitlement research. Upload and site-model processing remain
separate work.

## Verification inside the Windows sandbox

The default Vitest config loader attempts a subprocess that this sandbox blocks.
Use Node's native config loading and Vitest's thread pool, without changing the
sandbox permissions:

```sh
corepack pnpm test --configLoader native --pool threads
```

To run the input, workspace, and mock-lead tests specifically:

```sh
corepack pnpm test --configLoader native --pool threads tests/schemas/project-input.test.ts tests/workspace/workspace.test.ts tests/orchestration/workspace-lead.test.ts
```

On the unchanged foundation, this sandbox command passed 98 of 100 tests. The
two failures were existing harness process-launch checks in
`tests/harness/verify-installation.test.ts`. The input tests use no model calls.
Do not remove or suppress the harness checks to imply a fully passing suite.

With the corrected contract, 135 of 137 tests pass, including all 72 focused
input/workspace/mock-lead tests. The same two harness launch checks still fail.
Type checking, lint, formatting, and the production build pass. A sandboxed
`spawnSync` probe reports `EPERM` even for a child `node --version`, confirming
the process-launch restriction. To run the remaining checks, the sandbox must
allow child Node processes to execute **within its restrictions**. Do not run
the suite outside the sandbox to work around this restriction.
