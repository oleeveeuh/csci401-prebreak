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

Reviewed fetched refs on October 26, 2026, against `origin/main` (`358aa46`):

| Dependency                           | Observed state                                                             | PB-032 handoff                                                                                                                                                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PB-016 Workspace Lead                | Present in main                                                            | Add assignment selection and dispatch; bind the chosen field to the saved request.                                                                                                                                             |
| PB-028 zoning/planning (`5603305`)   | Separate branch, not merged into this main; resolver interface and fixture | Call `lookupZoningPlanning`, read validated proposals/artifact, normalize jurisdiction names and map source/fact/evidence IDs into the assignment. Retain candidate `date`/`dateKind`; only `effective` becomes `effectiveOn`. |
| PB-029 municipal code/statute search | No fetched implementation branch                                           | Agree on input and output contracts with Jin before wiring it in. Never invent its API.                                                                                                                                        |
| PB-021 evidence store                | Present in main                                                            | Caller validates proposals, preserves evidence/conflict IDs and source metadata, and explicitly adopts acceptable records. The agent never writes canonical evidence.                                                          |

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
