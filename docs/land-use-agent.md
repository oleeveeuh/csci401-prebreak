# PB-032: Land Use and Legal Controls Agent preparation

**Status (November 1, 2026): implemented on fixtures**, on the same footing
as the PB-031, PB-035, and PB-037 agents. The pieces: the specialist prompt, a
one-field assignment builder and deterministic result validation (October 26);
the bridges that build the assignment from PB-028's zoning proposals and
PB-029's quoted provisions, the explicit PB-021 adoption of a validated result,
the synthesis step a run driver calls, and a provisional contract for
conclusions drawn from passages (November 1). `pnpm land-use:example` runs the
whole chain on the fixture resolvers with a scripted runtime (see "Demo"). No
network or model invocation happens in these helpers; the only evidence write
is `adoptLandUseResult`, which the caller (or `runLandUseSynthesis`) invokes
explicitly. Evaluation against real Fresno County records belongs to PB-043
and PB-044; Workspace Lead routing to this specialist belongs to PB-016; see
"Follow-ups outside this card".

## Field coverage

The agent takes any of the catalog's 18 `land_use.*` and 20 `standards.*`
fields, one per assignment, and answers from the evidence the stages supply:

| Field group                                                                                                                                                                                                                                                                                        | Fed by                                                                         | Notes                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Zoning, plan, overlay, and housing-element designations: `land_use.assessor_zoning`, `base_zoning_code`, `base_zoning_name`, `general_plan_designation`, `gp_density_min`, `gp_density_max`, `specific_plan`, `planning_area`, `overlay_zones`, `housing_element_site`, `housing_element_capacity` | PB-028 value candidates; PB-029 passages where a code section speaks to them   | Evidenced from an agreeing candidate; PB-028's own conflicts stay conflicting                                                                |
| Development standards: every `standards.*` field                                                                                                                                                                                                                                                   | PB-029 passages                                                                | Evidenced only through a reading of a binding passage (provisional contract); PB-033 owns unit normalization for the numeric Table 2-3 cells |
| Legal controls: `land_use.existing_entitlements`, `development_agreement`, `growth_management_rule`, `pending_applications`                                                                                                                                                                        | PB-029 passages (statutes and code); PB-030 history where a case record exists | Same reading rule; applicability questions go to legal counsel                                                                               |
| Special regimes: `land_use.coastal_status`, `airport_influence`, `tribal_jurisdiction`                                                                                                                                                                                                             | No stage produces these yet                                                    | The agent accepts them when a PB-026 layer or a PB-029 provision supplies evidence; until then they stay in `remainingFieldIds`              |

Outside the catalog, and therefore outside this agent: approvals, decision
makers, entitlement pathways, environmental (CEQA) review, and statutory
by-right analysis. Those belong to Prebreak's assembly or to a legal-counsel
question; the card's original checklist lines naming them were rewritten on
November 1 to the catalog's vocabulary.

## Demo

```sh
pnpm build && pnpm land-use:example
```

`scripts/demo-land-use.mjs` runs PB-024, PB-028, and PB-029 on the fictional
fixtures in a throwaway workspace, adopts their proposals into the PB-021
store as a driver would, then runs `runLandUseSynthesis` twice: a dry run that
plans eight fields (bytes and evidence per field, one refusal) without
launching or writing, and a run on a credential-free scripted runtime that
answers exactly as the contract allows. Result: three fields evidenced from
PB-028 candidates (`R-1`, `Low Density Residential`, the overlay list), three
evidenced through scripted readings of binding passages (`thirty-five (35)
feet`, `six thousand (6,000) square feet` beside a complementary statute with
the blog summary excluded, and the lot-split statute's `ministerially approve
a parcel map for an urban lot split`), one `unavailable` with a legal-counsel
question (design review, guidance only), and one refused before any launch
(parking, whose only provision is not yet in force). Seven packets rest on the
stages' own evidence items, with one assessments sidecar each. The readings
are scripted, not model output.

## Concrete decisions

- Use role `land-use-researcher`, a specialist at depth 1. Its role policy grants
  `read` only; the preparation request narrows that to **no tools** because the
  caller supplies the evidence inline. It cannot write the ledger or delegate.
- One assignment names one known catalog field in `land_use` or `standards`,
  one task, governing jurisdictions, packet ID and production date. The Lead
  must select only a field in the stakeholder's requested scope; this helper
  validates the supplied assignment, not a workspace it has not loaded.
- Caller-provided candidates include a canonical `ProposedFact`, `SourceRecord`,
  evidence ID and assessment. Jurisdictions must match; quotes need locators;
  duplicate or inconsistent IDs fail. These are reviewed lookup handoffs, not
  arbitrary model-created sources. The helper does not fetch or authenticate them.
- Keep binding requirements, guidance, inference and unresolved applicability
  distinct. A binding label requires a statute, regulation or municipal code;
  this check alone does not establish legal applicability. The caller supplies
  classifications, and the model cannot change them. Actual interpretation and
  classification quality remain work for integration and evaluation.
- Preserve explicitly supplied effective dates in assessments. Do not substitute
  retrieval/publication dates or invent a packet-wide effective date.
- Every supplied fact and source must survive unchanged, with matching supporting
  passages.
- **Value candidates versus quoted passages** (decided November 1, after
  PB-029 merged). A supplied fact is one or the other, by its `derivation`:
  `direct-source-quotation` (what PB-029 emits for every provision) is a
  quoted passage; every other derivation (PB-028's `source-extracted-value`,
  for instance) is a value candidate. Passages must survive verbatim with their
  locators in `supportingPassages` and never count as competing values, so two
  complementary provisions are evidence for one conclusion, not a conflict.
  No flag is added to the assignment: the derivation already says this, PB-021
  carries it through adoption unchanged, and it cannot drift from the fact.
- Conflicts exist only among value candidates, compared after trimming and
  whitespace collapse. Two or more distinct candidate values force
  `conflicting`, no selected value, and a conflict record citing exactly the
  competing candidates' **evidence IDs** (not fact IDs, not passage IDs). With
  one agreeing value, `evidenced` carries the exact text of one candidate; a
  passage can never be promoted to the value.
- **No evidence is refused, not reported.** An assignment with an empty
  `evidence` list fails the schema, so `buildLandUseRequest` throws before any
  launch and the Lead leaves the field in `remainingFieldIds`. This replaces
  the earlier "unavailable with zero sources" rule, which the export schema
  (`UnavailableFinding` needs a source ID) and claim verification (an
  `unavailable` packet must name its holding source) both reject.
- Evidence that exists but gives no value (passages only) or is `unresolved`
  stays `unavailable` with no value, every supplied source still cited as the
  holding source, a limitation, and an open question. `not-found` would imply
  a search this stage did not execute.
- Unresolved applicability or an explicit caller flag requires legal counsel
  escalation and an open question naming legal counsel. All such questions stay
  within the assigned field. The model never makes a binding legal determination.
- Packet usage is a zero placeholder; measured usage comes from the runtime.
  Every result echoes the assignment hash. The validator rejects another task's
  result, invented facts, changed dates or authority, omitted conflicts, false
  search claims and missing dependency limitations.

## Calling contract

```ts
const request = buildLandUseRequest(assignment, {
  maxElapsedMs: 30_000,
  maxOutputTokens: 2048,
});
// Caller supplies a started HarnessRuntime; the Claude adapter takes the run's
// PB-014 BudgetController as `budget` and checks/records against it itself.
const run = await runtime.launchSubagent(request);
// Record run.usage once here, BEFORE any output validation can fail.
if (run.structuredParseError) throw new Error(run.structuredParseError);
const proposed = validateLandUseResult(assignment, run.structured);
// No automatic PB-021 write.
```

`buildLandUseRequest` and `validateLandUseResult` are exported from
`src/orchestration/land-use.ts`; the schemas are local to that module while the
handoff is provisional. `packet` is the existing `ResearchPacket`; `assessments`
preserves authority treatment and effective dates that the shared packet lacks.
Use synthetic fixtures until the source adapters can supply these reviewed
inputs. This contract is deliberately conservative: it does not permit new
uncited facts, arithmetic, or model-created interpretations to become evidence.

From the stages' outcomes the assignment is built, not hand-written, and the
validated result is adopted explicitly:

```ts
const zoning = await lookupZoningPlanning(workspacePath, taskId, zoningOptions); // PB-028
const law = await searchCodesAndStatutes(workspacePath, taskId, lawOptions); // PB-029
appendEvidence(workspacePath, zoning.proposals); // adopt the stages first
appendEvidence(workspacePath, law.proposals);
const built = buildLandUseAssignment(
  { zoning, law },
  {
    fieldId: 'land_use.base_zoning_code',
    packetId,
    producedAt,
    task: { taskId, question, jurisdictions: ['Fresno County', 'CA'], createdAt },
  },
);
if (built.kind === 'refused') {
  // leave the field in remainingFieldIds; built.reason and built.excluded say why
} else {
  const request = buildLandUseRequest(built.assignment, limits);
  const run = await runtime.launchSubagent(request);
  const result = validateLandUseResult(built.assignment, run.structured);
  adoptLandUseResult(workspacePath, taskId, built.assignment, result, { recordedAt });
}
```

Or, for a list of fields, the synthesis step does all of that per field:

```ts
const synthesis = await runLandUseSynthesis(
  workspacePath,
  taskId,
  { handoffs: { zoning, law }, runtime },
  { fieldIds, producedAt, recordedAt, limits, dryRun: false },
);
// synthesis.outcomes: one of refused | planned | adopted | failed per field
```

`buildLandUseAssignment` and `buildLandUseAssignmentFromLaw` (PB-029 only) are
in `src/orchestration/land-use-assembly.ts`; `adoptLandUseResult`,
`readLandUseAssessments`, and `listLandUseAssessments` in
`src/orchestration/land-use-adopt.ts`; `runLandUseSynthesis` in
`src/orchestration/land-use-run.ts`.

## Dependency review and remaining handoffs

Reviewed on November 1, 2026, after merging `origin/main` (`58d637b`) into this
branch:

| Dependency                               | Observed state                                                                                    | PB-032 handoff                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PB-016 Workspace Lead                    | In main; still launches a demonstration specialist                                                | Add assignment selection and dispatch; bind the chosen field to the saved request. Not started.                                                                                                                                                                                                                    |
| PB-028 zoning/planning (PR #42)          | Merged; proposes 11 `land_use.*` fields behind an injectable resolver; fixture only               | **Consumed** by `landUseEvidenceFromZoning` (`src/orchestration/land-use-from-zoning.ts`), see below. Its `source-extracted-value` facts are value candidates; only a candidate date whose `dateKind` is `effective` becomes `effectiveOn`.                                                                        |
| PB-029 municipal code/statute (PR #48)   | Merged; quotes current provisions verbatim with treatment binding/guidance/summary; fixture only  | **Consumed** by `buildLandUseAssignmentFromLaw` (`src/orchestration/land-use-from-law.ts`), see below. Its `direct-source-quotation` facts are passages, never value candidates.                                                                                                                                   |
| PB-021 evidence store                    | In main; `EvidenceBatch` has no field for treatment or effective date                             | **Consumed** by `adoptLandUseResult` (`src/orchestration/land-use-adopt.ts`), see below: one transaction with the task, sources, facts, evidence, and packet, reusing the stages' stored evidence items; assessments go to a hash-bound sidecar under `research/land-use/` until the schema gains a home for them. |
| PB-038 claim verification (PR #49, open) | Separate branch; resolves only `document:<id>;sha256:<hash>;page:N` locators against the manifest | Fixture locators (`Sec. 17.20.040.A`) are `unverifiable` by design. Real provisions must be quoted from the saved ordinance with that locator form and a citation equal to the `document:<id>;sha256:<hash>` token (PB-047 resolvers).                                                                             |

### Bridge from PB-029 provisions

`buildLandUseAssignmentFromLaw(handoff, options)` takes a PB-029
`CodeStatuteOutcome` (its `result` and `proposals`) plus one field, packet ID,
production date, and task identity, and returns either
`{ kind: 'assignment', assignment, excluded }` or
`{ kind: 'refused', fieldId, reason, excluded }`. It is deterministic and
writes nothing.

- Each **current** provision PB-029 proposed under the field becomes one
  evidence item: the verbatim text is `fact.value` and `supportingPassage`, the
  pin cite is `supportingLocator`, the stage's `SourceRecord` is the source.
  PB-029's evidence, fact, and source IDs are kept unchanged.
- Treatment mapping: PB-029 `binding` becomes `binding-requirement` and
  `guidance` stays `guidance`. PB-029 `summary` (secondary sources, commercial
  databases) is **excluded**, not relabelled as `inference`: a third party's
  summary is neither a requirement, agency guidance, nor an inference drawn
  from the quoted law, and carrying it as evidence would let a blog post stand
  behind a field conclusion. Exclusions are returned and noted in
  `lookupLimitations`.
- `effectiveOn` comes from PB-029's assessment (which took it from the
  provision). Nothing is filled in from retrieval or publication dates.
- Superseded and not-yet-effective provisions that bear on the field are
  reported as excluded; PB-029 already withholds their evidence IDs.
- A PB-029 text disagreement touching an included source is carried as a
  lookup limitation asking for confirmation against the official code.
- Task jurisdictions are the caller's list plus every included source's
  jurisdiction, because the assignment schema requires each to be listed.
- **No evidence is a refusal.** When no current provision bears on the field,
  or PB-029 returned `not-found` / `unavailable`, the field stays in
  `remainingFieldIds` and nothing is sent to a model. A field outside
  `land_use` / `standards` is a caller error and throws.

Tests: `tests/orchestration/land-use-from-law.test.ts` drives the real PB-029
stage over `scripts/fixture-code-statute.mjs` and covers one provision, several
complementary provisions, a superseded provision excluded, a summary excluded,
a provision for another field left out, a wrong-field request rejected, a
not-yet-effective provision refused, `not-found` / `unavailable` refused, and a
text disagreement carried forward.

PB-028 covers 11 zoning/planning fields; legal controls and development standards
are largely outside its declared lookup scope. Its `unavailable`, `ambiguous`,
`split-zoned`, `wrong-jurisdiction`, and unresolved fields cannot be treated as
confirmed values. Carry those limitations forward. Supplying a fixture resolver
does not demonstrate live municipal-data access.

### Value candidates from PB-028 proposals

`landUseEvidenceFromZoning(handoff, fieldId)` reads a PB-028 outcome (its
`result` and `proposals`) and contributes one VALUE CANDIDATE per PB-028
evidence item for the field, unchanged: PB-028's fact (derivation
`source-extracted-value`), its `SourceRecord`, and its evidence, fact, and
source IDs.

- Treatment follows the source's legal weight by the shared rule
  `assessmentTreatmentFor` in `land-use.ts`, the same rule PB-029 applies to
  provisions: a value read from the ordinance or zoning code is a
  `binding-requirement`; a value read from an agency record or map (county
  assessor, GIS portal) is `guidance`, because the record reports the law
  without being it; a value from a secondary source or commercial database is
  a summary and is excluded, with the exclusion noted.
- `effectiveOn` is copied only from a candidate whose PB-028 `dateKind` is
  `effective`. `data-as-of` and `published` dates stay in the PB-028 artifact.
- PB-028's own conflict record for the field is carried as a limitation. The
  validator still requires `conflicting`, because the candidates differ.
- `ambiguous`, `split-zoned`, `wrong-jurisdiction`, `not-found`, and
  `unavailable` outcomes supply no candidate and say why. None of them may be
  read as a confirmed value.

### Assembling one assignment

`buildLandUseAssignment({ zoning?, law? }, options)` joins the bridges' parts
for one field: PB-028's value candidates first, then PB-029's passages. A
stage that supplied nothing contributes its reason as a lookup limitation when
the other stage has evidence; with no evidence from any stage the assignment is
refused and the field stays in `remainingFieldIds`. Task jurisdictions are the
caller's list plus every included source's jurisdiction. Every stage's
proposals must belong to the assignment's task.

### Adoption into PB-021

`adoptLandUseResult(workspacePath, taskId, assignment, result, { recordedAt })`
validates the result again, then appends one transaction to the evidence
store: the task assignment, every supplied source and fact, one evidence item
per supplied candidate, and the packet (its conflicts are lifted by the
store). `taskId` is the workspace task; the assignment's own task ID is the
per-field `landUseTaskId(taskId, fieldId)` (the PB-031 / PB-035 convention),
and the default packet ID is `landUsePacketId(taskId, fieldId)`, so one
workspace task holds one assignment record per field and a repeat collapses
instead of duplicating. Evidence IDs are the stages' own: when the store
already holds an item with that ID, that stored item is reused unchanged
after checking it carries the same fact for the same field; only an item the
store lacks is created here. **Adopt the stage proposals before the land-use
result**, as `scripts/demo-fixture-run.mjs` does; an item created here
carries this helper's rationale and `recordedAt`, and a later append of the
stage's version of the same ID collides. `recordedAt` is required and never
the wall clock. A tampered or mismatched result is rejected before any write;
a repeat adoption writes nothing and reports `repeated`.

**Assessments live in a sidecar, permanently** (decided November 1). The
treatment and effective date per evidence ID, which `EvidenceBatch` cannot
hold, are published as a hash-bound
`research/land-use/assessments-<sha256>.json` and read back with
`readLandUseAssessments` (one file) or `listLandUseAssessments` (every file
for the task, as one map from evidence ID to assessment; files that disagree
are an error). This is not a stopgap: adoption reuses the stages' stored
evidence items unchanged and the store is append-only, so those items could
never carry an assessment themselves. Export and verification read the
sidecar; no `EvidenceItem` extension is planned.

Tests: `tests/orchestration/land-use-from-zoning.test.ts` (one candidate with
IDs, weight, and effective date; overlay form; both sides of a PB-028 conflict;
every non-found outcome refused; an unproposed field refused),
`tests/orchestration/land-use-assembly.test.ts` (candidate beside passage;
stage refusal as a limitation; joint refusal; task mismatch, missing handoff,
wrong field; law-only form unchanged), and
`tests/orchestration/land-use-adopt.test.ts` (reuse of stored evidence, packet
and sidecar written, repeat is a no-op; evidence created when absent and the
later stage append collides; tampered result and missing `recordedAt` rejected
before any write). All drive the real PB-028 and PB-029 stages over their
fixtures.

### Conclusions from passages (provisional, shared with PB-033)

Decided November 1 as PB-032's side of the contract PB-033 consumes; Kamal
has not yet reviewed it, so it is marked provisional in the schema. When the
assignment holds **no value candidate** and nothing is `unresolved`, the
specialist may read the answer from the quoted passages and return
`conclusion` beside the packet:

- One reading: `{ reading: { value, basisEvidenceIds } }`, with the packet
  `evidenced` and `packet.value` equal to the reading's exact text.
- Competing readings, when binding passages disagree (for example two
  editions of a height limit): `{ competing: [{ value, basisEvidenceIds },
...] }`, with the packet `conflicting`, no value, and a conflict record
  citing exactly the readings' passages.

The validator requires every basis ID to name a supplied passage; each
reading's value to sit verbatim inside a passage it cites (after whitespace
collapse), which is what claim verification can re-prove; at least one cited
passage per reading to be a `binding-requirement`; and competing readings to
be at least two distinct values. A reading beside a value candidate is
rejected: supplied values govern. Guidance alone never concludes: with no
value candidate and no binding passage the packet stays `unavailable`, and the
result must set `requiresLegalCounsel` with a question naming legal counsel,
whatever else it says. A whole passage is never a value.

What PB-033 gets from this: the same packet shape with `conclusion` for the
numeric Table 2-3 cells, where a reading such as `165 ft` sits inside the
quoted cell. Unit normalization is PB-033's; PB-032 keeps the verbatim span.

### Payload rule

Refuse, never truncate (decided November 1). `buildLandUseAssignment`
measures the request the assignment would send (system prompt plus task
JSON) and refuses when it exceeds `maxRequestBytes` (default 32,768, the
direct Claude adapter's hard maximum `maxInputBytes`), naming the largest
passages so the resolver can split them into subsections; PB-029 already
caps a provision at 4,000 characters, so most fields fit. The driver sets
the adapter's `maxInputBytes` to 32,768 for synthesis calls. The adapter
rejects a `max_tokens` stop without retry; the synthesis step reports it as
a failed launch with its usage.

### Synthesis step for the run driver

`runLandUseSynthesis(workspacePath, taskId, { handoffs, runtime }, options)`
is the first slice of Lead dispatch, written as a function so the PB-043
driver can call it. For each field in `options.fieldIds`, one at a time: build
the assignment from the PB-028 and PB-029 outcomes; launch the specialist on
the runtime; validate; adopt. Every field ends in exactly one outcome:
`refused` (with the reason and exclusions), `planned` (dry run: hash,
evidence count, request bytes), `adopted` (status, counsel flag, usage, the
adoption's paths), or `failed` (`launch` / `validate` / `adopt`, with the
reason and whatever usage the runtime attached). A failure on one field never
stops the next. `dryRun` launches nothing and writes nothing. The runtime
owns the budget (pass PB-014's controller to the Claude adapter as `budget`);
the step sums the usage it sees and flags the total as incomplete when a
launch reported none. Stage proposals are adopted by the caller first.
Workspace Lead routing proper (PB-016) stays later work.

## Follow-ups outside this card

- **Real sources (PB-046, PB-047).** Saved-source resolvers over the
  extracted Fresno County ordinance must quote with
  `document:<id>;sha256:<hash>;page:N` locators and a citation equal to the
  `document:<id>;sha256:<hash>` token so claim verification can re-prove them.
  Until they exist every test runs on the fictional fixtures, and no real
  packet exists for any Sanger field.
- **PB-033's review of the conclusion contract.** The `conclusion` shape and
  its rules are PB-032's proposal; Kamal may need unit-bearing readings for
  Table 2-3 that change the "verbatim span" rule.
- **Workspace Lead routing (PB-016).** `runLandUseSynthesis` is called by a
  driver; the Lead does not yet select land-use fields or launch this
  specialist itself.
- **Evaluation (PB-043, PB-044).** Representative property examples, starting
  with the Sanger assemblage, are scored there; anything they turn up is a
  bug against this agent, not unfinished scope.
