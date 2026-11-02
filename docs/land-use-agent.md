# PB-032: Land Use and Legal Controls Agent preparation

This branch adds the specialist prompt, a one-field assignment builder,
deterministic result validation, and (November 1) the bridges that build the
assignment from PB-028's zoning proposals and PB-029's quoted provisions, plus
the explicit PB-021 adoption of a validated result. It does **not** complete
PB-032: Workspace Lead dispatch, real (non-fixture) sources, and a conclusion
drawn from passages are pending; see "Remaining work". No network or model
invocation happens in these helpers; the only evidence write is
`adoptLandUseResult`, which the caller invokes explicitly.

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
  adoptLandUseResult(workspacePath, built.assignment, result, { recordedAt });
}
```

`buildLandUseAssignment` and `buildLandUseAssignmentFromLaw` (PB-029 only) are
in `src/orchestration/land-use-assembly.ts`; `adoptLandUseResult` and
`readLandUseAssessments` in `src/orchestration/land-use-adopt.ts`.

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

`adoptLandUseResult(workspacePath, assignment, result, { recordedAt })`
validates the result again, then appends one transaction to the evidence
store: the task assignment, every supplied source and fact, one evidence item
per supplied candidate, and the packet (its conflicts are lifted by the
store). Evidence IDs are the stages' own: when the store already holds an item
with that ID, that stored item is reused unchanged after checking it carries
the same fact for the same field; only an item the store lacks is created
here. **Adopt the stage proposals before the land-use result**, as
`scripts/demo-fixture-run.mjs` does; an item created here carries this
helper's rationale and `recordedAt`, and a later append of the stage's version
of the same ID collides. The assessments (treatment and effective date per
evidence ID), which `EvidenceBatch` cannot hold, are published as a hash-bound
sidecar `research/land-use/assessments-<sha256>.json` and read back with
`readLandUseAssessments`. `recordedAt` is required and never the wall clock. A
tampered or mismatched result is rejected before any write; a repeat adoption
writes nothing and reports `repeated`.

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

## Remaining work

- **Conclusion from passages.** Under this contract a packet built from
  passages alone stays `unavailable`; the model may not turn a provision into
  a value. The next contract step, shared with PB-033, is a field conclusion
  (`{ value, status }`) drawn from the passages with its own status, so that
  `standards.allowed_uses` can be answered from Table 2-2 rather than left
  unavailable with the passage attached. Until then run-00's minimum route
  shows such fields `unavailable` with the provision cited.
- **Lead dispatch.** The Workspace Lead does not yet select a field, call the
  stages, build the assignment, launch the specialist, or adopt the result;
  budget and usage recording around the launch belong there too.
- **A schema home for assessments.** The sidecar keeps treatment and
  effective date beside the store; the long-term home is an `EvidenceItem`
  extension agreed with Olivia, so verification and export can read them
  without a second file.
- **Real sources (PB-046, PB-047).** Saved-source resolvers over the
  extracted Fresno County ordinance must quote with
  `document:<id>;sha256:<hash>;page:N` locators and a citation equal to the
  `document:<id>;sha256:<hash>` token so claim verification can re-prove them.
- **Payload limits.** An assignment may hold 32 passages of up to 8,192
  characters; the direct Claude adapter caps input at 16 KB by default
  (32 KB maximum). Chunk evidence per field or raise the caps before the live
  step.
- Reconcile legal scope/classification decisions with the team and evaluate
  representative property examples. This work establishes the contract and
  rejection behavior without claiming those integrations are finished.
