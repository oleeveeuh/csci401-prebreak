# PB-032: Land Use and Legal Controls Agent preparation

This branch adds the specialist prompt, a one-field assignment builder, and
deterministic result validation. It does **not** complete PB-032: live lookup
adapters, Workspace Lead dispatch, and the PB-021 adoption handoff are pending.
No network, model invocation, or evidence write happens in these helpers.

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
  passages. Multiple different values force `conflicting`, no selected value,
  and conflict references to the supplied **evidence IDs**, not fact IDs.
- Missing evidence stays `unavailable`, with a limitation and open question.
  `not-found` would imply a search this stage did not execute. Unresolved
  applicability also stays unavailable unless the evidence already conflicts.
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
// Caller supplies a started HarnessRuntime and separately controls its budget.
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

## Dependency review and remaining handoffs

Reviewed on November 1, 2026, after merging `origin/main` (`58d637b`) into this
branch:

| Dependency                               | Observed state                                                                                    | PB-032 handoff                                                                                                                                                                                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PB-016 Workspace Lead                    | In main; still launches a demonstration specialist                                                | Add assignment selection and dispatch; bind the chosen field to the saved request. Not started.                                                                                                                                                                                        |
| PB-028 zoning/planning (PR #42)          | Merged; proposes 11 `land_use.*` fields behind an injectable resolver; fixture only               | Not yet consumed. Its `source-extracted-value` facts are value candidates for the validator; map its source/fact/evidence IDs the same way the PB-029 bridge does. Retain candidate `date`/`dateKind`; only `effective` becomes `effectiveOn`.                                         |
| PB-029 municipal code/statute (PR #48)   | Merged; quotes current provisions verbatim with treatment binding/guidance/summary; fixture only  | **Consumed** by `buildLandUseAssignmentFromLaw` (`src/orchestration/land-use-from-law.ts`), see below. Its `direct-source-quotation` facts are passages, never value candidates.                                                                                                       |
| PB-021 evidence store                    | In main; `EvidenceBatch` has no field for treatment or effective date                             | Caller validates the result, preserves PB-029's evidence/fact/source IDs, and explicitly adopts acceptable records. Assessments need a sidecar artifact or a schema extension before adoption; until then they stay in the `LandUseResult`. The agent never writes canonical evidence. |
| PB-038 claim verification (PR #49, open) | Separate branch; resolves only `document:<id>;sha256:<hash>;page:N` locators against the manifest | Fixture locators (`Sec. 17.20.040.A`) are `unverifiable` by design. Real provisions must be quoted from the saved ordinance with that locator form and a citation equal to the `document:<id>;sha256:<hash>` token (PB-047 resolvers).                                                 |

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

Before calling PB-032 complete: connect both lookup handoffs, reconcile legal
scope/classification decisions with the team, integrate Lead and budget/usage
recording, add fixture-based integration tests, and evaluate representative
property examples. This week's work establishes the contract and rejection
behavior without claiming those integrations are finished.
