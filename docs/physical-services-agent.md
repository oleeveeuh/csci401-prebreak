# PB-034: Physical Conditions and Services Agent

**Status (November 2, 2026): implemented on fixtures**, on the same footing
as the PB-031, PB-032, PB-035, and PB-037 agents. The agent turns PB-027's
per-field outcomes for one `physical.*` or `services.*` field into one
validated research packet: a specialist prompt and a one-field assignment
contract, a deterministic result validator, a bridge from PB-027's artifact
and proposals into the assignment, explicit PB-021 adoption of a validated
result, a synthesis step a run driver calls, and a credential-free demo
(`pnpm physical-services:example`). No network or model call happens in
these helpers; the only evidence write is `adoptPhysicalServicesResult`,
which the caller (or `runPhysicalServicesSynthesis`) invokes explicitly.
Evaluation against the Sanger parcels belongs to PB-043 and PB-044, and
Workspace Lead routing to this specialist belongs to PB-016.

The decisions below were written before the code (November 2) and are the
contract the code implements. Where the code deviates, the code is wrong.

## 1. Field scope and the PB-031 boundary

PB-034 answers exactly the 29 fields PB-027 proposes (`SERVICES_FIELDS` in
`src/orchestration/site-services.ts`), in PB-027's four groups:

| Group            | Fields                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `service`        | `services.water_provider`, `water_service`, `sewer_provider`, `sewer_service`, `stormwater`, `electric`, `gas`, `telecom`, `fire`, `police`, `schools`, `refuse` |
| `capacity`       | `services.water_capacity`, `sewer_capacity`, `electric_capacity`                                                                                                 |
| `site-condition` | `physical.site_access`, `road_conditions`, `utility_poles`, `overhead_lines`, `underground_lines`, `pipelines`, `wells_or_septic`, `encroachments`, `trees`      |
| `environmental`  | `physical.geotechnical`, `drainage`, `protected_species`, `cultural`, `air_quality`                                                                              |

Two corrections to the card's starting assumptions, found by reading the
merged code rather than the earlier plan:

- `physical.cultural` and `physical.air_quality` are **not** unproduced.
  PB-027 lists both in its `environmental` group and its fixture answers
  them (`not-found` and `supported`). They are in scope here as ordinary
  PB-027 fields.
- `services.transit` belongs to **PB-026** (`GIS_FIELDS` in `site-gis.ts`;
  the GIS fixture answers it from a transit-stops layer), and PB-031
  packets it as a GIS-exclusive field. PB-034 does not take it. Together
  PB-026 (14 `physical.*` plus `services.transit`) and PB-027 (14
  `physical.*` plus 15 `services.*`) cover all 28 `physical` and 16
  `services` catalog rows, so no field is left without a producer.

**The PB-031 boundary.** PB-031 (`src/orchestration/site-parcel-research.ts`)
takes any requested field ID and packets the GIS-scoped physical fields
(`GIS_EXCLUSIVE_FIELDS`: topography, slope, soil series, flood, fault,
liquefaction, landslide, wildfire, wetlands, waters, habitat, contamination,
noise, historic, and transit) from the PB-026 context only; it has no PB-027
context, so a PB-027 field given to PB-031 can only come back `unavailable`
or `requires-document`. PB-034 therefore **does not re-answer any GIS-scoped
field**, and a driver should hand PB-031 the parcel and GIS fields and
PB-034 the 29 PB-027 fields. A request for a field outside `SERVICES_FIELDS`
is a caller error and throws. Olivia should confirm this split from the
PB-031 side (see "Open questions").

## 2. Statuses: PB-027's outcome decides, honestly

PB-027 gives every requested field exactly one `FieldOutcome`: `supported`,
`not-found`, `unavailable`, `requires-document`, or `unknown`, with a
reason. PB-034 carries that outcome into the packet; the specialist cannot
promote, demote, or soften it. The validator computes the expected
`resolutionStatus` from the assignment and rejects any other.

| PB-027 outcome      | Packet status                 | What the packet must carry                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supported`         | `evidenced` or `conflicting`  | Every PB-027 evidence item for the field, unchanged. One agreeing value (PB-027's own agreement rule, see section 3) is `evidenced` with the exact value of one candidate. Two or more distinct values are `conflicting`, no value, one conflict record citing exactly the candidates' evidence IDs.                                                                                                                                  |
| `not-found`         | `not-found`                   | No evidence, no value. `authoritiesSearched` must equal the searches the bridge recorded from PB-027's artifact (the content-addressed lookup record, and the named source when the resolver named one), each `found: false`. The fixed caveat that a search that found nothing is not a finding that no condition or service exists is carried as a limitation.                                                                      |
| `unavailable`       | `unavailable`                 | No evidence, no value. At least one **holding source** in `sources`: the source PB-027 named but could not read, or, when it named none, the PB-027 lookup record itself (resolver, version, artifact path, and the stated reason). The export schema and claim verification both require a source for an unavailable finding. An open question says what would make it readable.                                                     |
| `requires-document` | `requires-document`           | No evidence, no value. Open questions whose `requestedDocuments`, taken together, are exactly the documents PB-027 named (will-serve letter or capacity study, site survey or photographs, geotechnical, biological, or cultural report). A capacity field answered by a map is `requires-document` here because PB-027 already declined the evidence; the declined value sits in PB-027's `findings` and is never quoted.            |
| `unknown`           | **refused** before any launch | PB-027 reports `unknown` when no source answered, the parcel match was unconfirmed (point only), or the value did not fit the field. None of those is a search that found nothing, a source that could not be read, or a document request, so no honest packet status exists. The field stays in `remainingFieldIds` with PB-027's reason; nothing is sent to a model. The same applies to PB-027's whole-lookup `ambiguous` outcome. |

Never produced: `not-applicable`, `derived`, or any wording that reads the
absence of a source as the absence of a condition. The specialist prompt
says so, the validator pins the status, and the not-found caveat is a
required limitation.

Why `not-found` is allowed here when PB-032 forbids it: PB-032's stages
quote law and never search for a site record, so `not-found` would claim a
search nobody ran. PB-027 does run a search (through its resolver) and
records the result in a hash-bound artifact, so the packet can cite that
search by path and say exactly what came back empty.

## 3. Values: source-extracted, never invented

- Every PB-027 fact is `derivation: source-extracted-value`, so every
  evidence item is a **value candidate**; there are no quoted passages and
  no readings (PB-032's conclusion contract does not apply here).
- A packet is `evidenced` only with the exact `fact.value` of one agreeing
  candidate. The model may not restate, normalize, summarize, or combine
  values, and may not add a condition that no candidate states.
- **Agreement uses PB-027's rule, not PB-032's.** PB-032 compares after
  whitespace collapse; PB-027 compares by value kind: text case-insensitively,
  numbers within `GIS_NUMBER_TOLERANCE` (1%), lists and other JSON kinds by
  canonical JSON. PB-034 mirrors PB-027's `sameValue` so the agent and the
  stage can never disagree about whether two values conflict for the same
  store. (The function is private to `site-services.ts`; this module carries
  a copy, noted for Rishi.)
- Conflicts between PB-027 sources **stay conflicting** with both candidates
  and PB-027's own conflict description carried as a limitation. When
  PB-027's conflict record also cites evidence another stage stored, the
  limitation says so; the assignment holds only PB-027's items for the
  field, and the packet's conflict cites exactly those.
- A list-kind field (`services.telecom`, `services.schools`,
  `physical.utility_poles`, and the other `list` rows) keeps PB-027's stored
  form: the JSON-array string the stage proposed, verbatim.
- Sources, facts, evidence IDs, fact IDs, and source IDs are PB-027's own,
  so adoption reuses the stage's stored records.
- No treatment or effective-date assessment exists for these fields (they
  are site facts, not legal controls), so there is no assessments sidecar.
  `recordedAt`, `producedAt`, conflict `recordedAt`, and open-question
  `raisedAt` are all the caller's dates; a packet that stamps any other date
  is rejected.

## 4. Role, policy, and request

- Role `physical-services-researcher`, a specialist at depth 1, added to
  `KnownRoles`, `ROLE_CATEGORY`, and the default policy table in
  `src/harness/tool-permissions.ts`; the matrix in
  `docs/tool-permissions.md` and `tests/harness/tool-permissions.test.ts`
  gains its column.
- Its role policy grants `read` only, like PB-031 and PB-032; the assignment
  request narrows that to **no tools** (`toolAllowlist: []`) because the
  caller supplies PB-027's evidence and outcome inline. It cannot write the
  ledger or delegate.
- `buildPhysicalServicesRequest(assignment, limits)` produces the
  `SubagentRequest` (role, system prompt, `delegationDepth: 1`, empty
  allowlist, the assignment and an output guide as the task, the result
  schema as `outputSchema`). The Claude adapter takes PB-014's
  `BudgetController` as `budget`; this module only sums the usage it sees.
- Payload rule, as PB-032: refuse, never truncate, when the request would
  exceed `maxRequestBytes` (default 32,768).

## API

`src/orchestration/physical-services.ts`:

- `PhysicalServicesAssignment`: one field (`task.catalogRowId` in
  `SERVICES_FIELDS`), `packetId`, `producedAt`, `evidence[]` (PB-027's
  `{ evidenceId, fact, source }` items for the field), `lookup` (the PB-027
  outcome the packet must honour: `outcome`, `reason`, `artifactPath`,
  `requestedDocuments`, `searched`, `holdingSources`), and
  `lookupLimitations`.
- `buildPhysicalServicesRequest(assignment, limits)` and
  `validatePhysicalServicesResult(assignment, candidate)`.
- `physicalServicesTaskId(taskId, fieldId)` / `physicalServicesPacketId`:
  deterministic per-field IDs (the PB-031 / PB-032 convention) so one
  workspace task holds one assignment record per field and a repeat
  collapses.
- `servicesValuesAgree(kind, a, b)`: PB-027's agreement rule.

`src/orchestration/physical-services-from-services.ts`:
`buildPhysicalServicesAssignment(workspacePath, taskId, handoff, options)`
reads the PB-027 outcome (`result`, `proposals`, `relativePath`) and the
artifact header (resolver name and version, `retrievedOn`) through the
hash-bound reader, and returns `{ kind: 'assignment', assignment,
requestBytes }` or `{ kind: 'refused', fieldId, reason }`. Deterministic; it
writes nothing.

`src/orchestration/physical-services-adopt.ts`:
`adoptPhysicalServicesResult(workspacePath, taskId, assignment, result,
{ recordedAt })` validates again and appends one PB-021 transaction: the
per-field task assignment, every supplied source (candidates' and holding
sources), the facts, one evidence item per candidate (the stage's stored
item reused unchanged when present), and the packet. Adopt PB-027's
proposals **before** the agent result; the reverse collides by design.

`src/orchestration/physical-services-run.ts`:
`runPhysicalServicesSynthesis(workspacePath, taskId, { handoff, runtime },
options)` builds, launches, validates, and adopts one field at a time, with
exactly one outcome per field (`refused`, `planned`, `adopted`, `failed`)
and a `dryRun` that launches and writes nothing. Task jurisdictions default
to `planJurisdictions` over the saved request's subject.

## Calling contract

```ts
const services = await lookupSiteServices(ws, taskId, servicesOptions); // PB-027
appendEvidence(ws, services.proposals); // adopt the stage first
const built = buildPhysicalServicesAssignment(ws, taskId, services, {
  fieldId: 'services.water_provider',
  packetId,
  producedAt,
  task: { taskId, question, jurisdictions: ['Fresno County', 'CA'], createdAt },
});
if (built.kind === 'refused') {
  // leave the field in remainingFieldIds; built.reason is PB-027's reason
} else {
  const request = buildPhysicalServicesRequest(built.assignment, limits);
  const run = await runtime.launchSubagent(request);
  const result = validatePhysicalServicesResult(built.assignment, run.structured);
  adoptPhysicalServicesResult(ws, taskId, built.assignment, result, { recordedAt });
}
```

Or, for a list of fields:

```ts
const synthesis = await runPhysicalServicesSynthesis(
  ws,
  taskId,
  { handoff: services, runtime },
  { fieldIds, producedAt, recordedAt, limits, dryRun: false },
);
// synthesis.outcomes: one of refused | planned | adopted | failed per field
```

## Demo

```sh
pnpm build && pnpm physical-services:example
```

`scripts/demo-physical-services.mjs` runs PB-024 and PB-027 (the fixture
resolver in its `conflict` mode) in a throwaway workspace under `tmp/`,
adopts PB-027's proposals, then runs the synthesis step twice: a dry run,
and a run on a credential-free scripted runtime that answers exactly as the
contract allows. One field per outcome kind: `services.water_service`
evidenced, `services.water_provider` conflicting (two maps disagree),
`services.water_capacity` requires-document (a map claimed capacity),
`services.gas` not-found (search cited), `physical.geotechnical`
unavailable (holding source cited), and `physical.drainage` refused
(PB-027 `unknown`: no source answered). No model is called and no key is
used.

## Tests

36 offline tests in four files, plus the role's row in the tool-permissions
matrix (`tests/harness/tool-permissions.test.ts`):

- `tests/orchestration/physical-services.test.ts` (13, hand-built
  assignments): the request shape and hash; fields outside PB-027 and the
  wrong role refused; evidence, holding sources, documents, and the caveat
  tied to the outcome; exact values evidenced and restated ones rejected;
  conflicts kept with both candidates; PB-027's agreement rule; the stored
  list form; not-found with the search cited; absence never reported as a
  condition; unavailable with the holding source; capacity
  requires-document naming the document; copied, invented, and redated
  results rejected.
- `tests/orchestration/physical-services-from-services.test.ts` (13, through
  the real PB-027 stage over `scripts/fixture-services.mjs`): each outcome
  bridged, the named-source paths, whole-lookup outcomes, every `unknown`
  refused, caller errors, and the byte cap.
- `tests/orchestration/physical-services-adopt.test.ts` (6): stage evidence
  reused, every status stored, a repeat as a no-op, collisions, and
  rejections before any write.
- `tests/orchestration/physical-services-run.test.ts` (4, through the real
  Claude adapter over a scripted transport): one outcome per field with the
  budget recording launches, the dry run, a failed launch, and argument
  checks.

## Open questions

- **Olivia (PB-031):** confirm that PB-031 keeps the parcel and GIS-scoped
  fields and never receives the 29 PB-027 fields, so no field has two
  packets from two agents.
- **Rishi (PB-027):** `sameValue` is private; PB-034 carries a copy. Export
  it (or a `servicesValuesAgree`) so there is one rule. Also: a per-field
  `unavailable` or `not-found` finding keeps its `sourceIndex` only in
  `result.findings`; PB-034 reads it from there to name the holding or
  searched source. If `FieldOutcome` gained a `sourceIndex`, the bridge
  would not need the raw findings.
- **Kamal / export (PB-019):** a holding source for a whole-lookup
  `unavailable` is the PB-027 lookup record itself (resolver and artifact
  path), classified `agency-database`. If the export wants a different
  source type for "the lookup that failed", that is a one-line change in
  the bridge.
- **PB-016:** the Workspace Lead does not route to this specialist; a driver
  calls the synthesis step.

## Follow-ups outside this card

- Real sources for PB-027 (utility service-area maps, will-serve letters as
  customer documents) belong to PB-046 and PB-047; until then every test and
  the demo run on the fictional fixture.
- Evaluation on the Sanger assemblage (PB-043, PB-044).
