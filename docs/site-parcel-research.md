# PB-031: the Site and Parcel Research Agent

PB-031 is the bounded specialist for the parcel, ownership, jurisdiction, and
GIS-layer portions of the site dossier. It **interprets what the completed
dependencies made available** — the saved request's subject, the published
[PB-024](subject-location.md) subject-location artifact, the published
[PB-025](parcel-assessor.md) parcel-assessor artifact, the published
[PB-026](site-gis.md) site-GIS artifact, and the existing
[PB-021](evidence-store.md) evidence records for its fields — for specific
requested field IDs, and returns typed, validated Research Packets as
**proposals**.

**The PB-026 boundary is enforced, not imitated.** GIS-scoped fields (boundary
geometry, frontage, terrain, hazards — [PB-026](site-gis.md)'s own field set)
carry values only when the assignment carries available PB-026 proposals
backing them, cited only from the PB-026 sources that survived the stage's
parcel-match and coverage rules. When PB-026 has not run for the task, a
packet for a GIS-scoped field must say `unavailable` and name PB-026 as the
pending dependency, and the orchestration deterministically appends a precise
disclosure — pending dependency, whole-lookup outcome, or coverage gap (a gap
is never a clear condition). Nothing imitates a GIS result, and PB-031 does
not fully support physical-site research without a PB-026 artifact.

It adds no agent framework, no evidence store, no workspace format, no
permission layer, and no budget system. Everything reuses what is already
merged:

| Dependency | What PB-031 reuses                                                                                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PB-012     | Everything programs against `HarnessRuntime`; the delegation is an ordinary `launchSubagent`.                                                                                            |
| PB-014     | A `BudgetController` bounds the run; `BudgetResumeState` continues it across calls; an exhausted budget means the specialist is never launched.                                          |
| PB-015     | The concrete role `site-parcel-researcher` (category `specialist`) whose allowlist is exactly `['read']`; the same fail-closed gate on both runtimes.                                    |
| PB-016/017 | Delegation through `launchSpecialist` **as the Workspace Lead role**, depth exactly 1; refused child-spawned agents; nothing else may launch the specialist.                             |
| PB-018     | Repeat/resume behavior comes from deterministic identities plus `resumeFrom`; nothing here re-decides retry policy.                                                                      |
| PB-021     | `appendEvidence` stores the validated proposals; the deterministic handoff never writes the ledger itself. Existing store records are carried as assignment context.                     |
| PB-024     | The published subject-location artifact, re-verified by `readSubjectLocation`: the available jurisdiction proposals.                                                                     |
| PB-025     | The published parcel-assessor artifact, re-verified by `readParcelAssessor`: the available parcel, ownership, assessment, and transfer proposals.                                        |
| PB-026     | The published site-GIS artifact, re-verified by `readSiteGis`: the parcel-matched layer proposals, filtered through `proposedGisValues` so values the stage declined are never quotable. |
| PB-035/037 | The established pattern: verified-metadata assignment → hash echo → structured reply → cross-validation → reject-whole → deterministic proposals batch → explicit caller append.         |

## API

```ts
import { runSiteParcelResearch } from '../src/orchestration/site-parcel-research.js';

const run = await runSiteParcelResearch(workspacePath, runtime, {
  taskId,
  fieldIds: ['parcel.apn', 'parcel.gross_acres', 'parcel.boundary'], // ⊆ requestedFieldIds
  locationPath,        // published PB-024 artifact; omit exactly when PB-024 has not run
  parcelPath,          // published PB-025 artifact; omit exactly when PB-025 has not run
  gisPath,             // published PB-026 artifact; omit exactly when PB-026 has not run
  tools?,              // must narrow the role policy; default exactly ['read']
  limits?,             // BudgetLimits; PB-014 defaults otherwise
  resumeFrom?,         // continue this run's budget across calls
  retrievedOn: '2026-10-27', // REQUIRED — never defaulted to the wall clock
  now?,                // optional deterministic clock (defaults to retrievedOn)
});
```

The workspace, task identity, and every named artifact are revalidated
through the existing verified readers; a mismatch throws, exactly like the
PB-022/023/024/025 stages. Everything the agent does comes back as a
structured `SiteParcelResearchRun`:

| `status`            | Meaning                                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `completed`         | The reply passed every check. Carries the validated `result`, the `assignment` and its hash, the published artifact path (`repeated` flag), a PB-021-ready `proposals` batch, measured `usage`, and the `budget` report. |
| `budget-limited`    | The run's budget was already exhausted (`resumeFrom`); the specialist was **not launched**.                                                                                                                              |
| `delegation-failed` | The specialist could not be launched, failed, or broke a delegation rule (PB-017). Nothing is published or adopted.                                                                                                      |
| `rejected`          | The reply is not a schema-valid result, fails a provenance or assignment check, or names another assignment. Carries the exact issues. Nothing is published or adopted.                                                  |

## Assignment contract

The assignment (`site-parcel-research-assignment-1`,
[src/schemas/site-parcel-research.ts](../src/schemas/site-parcel-research.ts))
is built **only from verified metadata**:

- `taskId`, `role`, `objective` — the saved stakeholder task (`readTaskContext`
  revalidates it) and its stated objective.
- `fieldIds` — the requested catalog fields this run may research
  (caller-supplied, bounded by the saved request; duplicates collapsed).
- `subject` — the saved subject and its declared locators, verbatim.
- `tools` — the exact tools this run may use; must narrow the role policy.
  `validateSiteParcelConfig` refuses anything else with the same
  `PermissionPolicy` the runtimes enforce, and delegation tools are never
  configurable.
- `budget` — the run's own PB-014 limits, carried on the assignment.
- `expectedResult` — the literal `site-parcel-research-1`.
- `jurisdictions` — the Lead's jurisdiction vocabulary for the task records.
- `jurisdictionProposals` — the available PB-024 aspects (city, county,
  permitting jurisdiction), verbatim from the verified artifact; `null`
  exactly when PB-024 has not run.
- `parcelProposals` — the available PB-025 outcome, distilled from the
  verified artifact: a `found` outcome carries the assessor sources, per-field
  candidate values, recorded conflicts, and every `outOfScope` wall (PB-026
  GIS, customer documents); `ambiguous` / `not-found` / `unavailable` are
  carried too, because the assessor saying "no" is context the specialist must
  report honestly rather than paper over. `null` exactly when PB-025 has not
  run.
- `gisProposals` — the available PB-026 outcome, distilled from the verified
  artifact. A `found` outcome carries the GIS sources and exactly the values
  the stage proposed (`proposedGisValues`: covered layers, parcel-confirmed,
  requested, valid — the values it declined, unconfirmed or invalid, are not
  carried and can never be quoted), plus every coverage gap and recorded
  conflict. Non-`found` outcomes are carried too. `null` exactly when PB-026
  has not run.
- `existingEvidence` — the PB-021 evidence records already in the store for
  the assignment's fields (evidence ID, value, confidence, recordedAt), so
  the specialist can state disagreements instead of silently contradicting a
  stored record.
- `retrievedOn`, `createdAt`.

The assignment is hashed (`assignmentSha256`), and the task letter states it;
the reply must name the same hash. Task, packet, and source **identities are
deterministic** (hash-derived IDs), so identical inputs reproduce identical
artifacts and store records instead of accumulating duplicates. Because the
assignment carries the store context it was built from, a run made **after**
the store grew is a different assignment (its letter genuinely differed) —
identical findings still collapse onto the original evidence transaction.

## Provenance rules

Canonical sources and provenance entries are derived by the orchestration
from the verified inputs; the validator treats them as the only place
quotations can come from:

- **The saved request subject** is a canonical source (PB-024's own source
  identity, so identical subject facts collapse onto PB-024's records). Its
  entries are the subject locators (`subject.apn`, `subject.address`, …).
- **The published PB-024 artifact** is a canonical secondary source. Its
  entries are its resolved aspects.
- **The published PB-025 artifact's sources** are canonical
  `agency-database` sources, rebuilt with PB-025's own deterministic identity
  and retrieval date, so PB-031 citations collapse onto PB-025's stored
  records. Their entries carry the resolver's supporting passage when it
  supplied one, otherwise a deterministic rendering of the recorded value.
  Fields only PB-026 may answer (`GIS_EXCLUSIVE_FIELDS` — the GIS set minus
  `parcel.location` and `parcel.gross_acres`) get no assessor entries.
- **The published PB-026 artifact's sources** are canonical
  `agency-database` sources too (PB-026's own identity: resolver, index,
  citation, service, and the artifact's retrieval date). Their entries are
  the proposed layer values, so a fact for a GIS-exclusive field can cite
  only a source that survived PB-026's parcel-match and coverage rules.
- **Every source IS a canonical record**, echoed exactly; an invented or
  mutated source is rejected.
- **Every fact quotes an exact provenance entry**: its `(source, locator)`
  resolves to one entry, the supporting passage is a verbatim
  (whitespace-normalized) quote of the entry's text, and the fact value is
  quoted from the passage. Facts are `document-extract` claims with
  quotation or extraction derivations.
- **Passages mirror the facts one-to-one** (PB-021's provenance rule), and a
  resolved value must be one of the packet's own quoted fact values.
- **Conflicts stay conflicts.** A conflict record cites fact IDs of the same
  packet and/or existing PB-021 records of the same field, whose values
  genuinely differ. No winner is selected.
- **Missing support is said, not papered over.** `not-found`,
  `unavailable`, and `requires-document` packets must carry explicit
  `inputLimitations`; absence among the available proposals is never proof a
  condition does not exist.
- **The PB-026 boundary is enforced, not imitated.** When PB-026 has not run,
  a packet for any GIS-scoped field must be `unavailable` and must name PB-026
  in its limitations; anything else rejects the result whole. When PB-026 has
  run, a fact for a `GIS_EXCLUSIVE_FIELDS` field must cite a PB-026 source —
  an assessor, jurisdiction, or subject value never proves geometry or a
  hazard layer. The orchestration additionally appends a precise
  deterministic disclosure: pending dependency, whole-lookup outcome, or
  coverage gap ("a coverage gap is never a clear condition"). Likewise
  `parcel.net_acres` and `ownership.title_vesting` (PB-025's
  customer-document set) may not carry a resolved value: they are
  `requires-document` or `unavailable`.
- **Usage never varies a packet.** A packet carries exactly the instructed
  `{"toolCalls":0,"elapsedMs":0}` placeholder; the runtime's measured usage
  is reported on the run (`run.usage`), so packet identity — and therefore
  artifact and transaction identity — is independent of the wall clock.

A rejected result is rejected **whole**: rejected replies, delegation
failures, and refused runs publish nothing and adopt nothing.

## Tools and permission enforcement

The `site-parcel-researcher` role holds **exactly `read`** — the one tool it
needs to read its assignment's artifacts inside the workspace sandbox:

- No write tools of any kind: the agent cannot write packets, evidence, or
  output. Every write path (result publication, the PB-021 append, any PB-019
  preparation) belongs to the orchestration around it.
- No delegation tools; the PB-017 guard refuses a launch that offers one, and
  a child that spawned agents anyway has its result refused whole
  (`child-agent`), its measured usage still counted.
- No web tools: the available proposals are the entire evidence universe.

The role row is in the documented matrix
([tool-permissions.md](tool-permissions.md)), pinned by the table-driven
tests.

## Evidence-store handoff

`siteParcelProposals(...)` is the deterministic parent-side handoff: the
batch carries the per-field assignment tasks, exactly the canonical sources
the packets cited, their facts, evidence items (confidence assigned HERE from
the canonical source kind — subject-supplied `low`, artifact-derived
`medium` — never self-reported), the packets' conflict records, and explicit
export metadata per cited source. **The caller** appends the batch through
`appendEvidence` — directly, or through PB-039's
`ingestResearchBatch('site-parcel-result', …)` (PB-065) when a driver
coordinates the write; identical repeats collapse onto the original
transaction. Stored proposals remain unverified: they do not advance PB-011
coverage, do not complete any field, and never trigger a PB-019 export.

## Failure and budget behavior

- Throws (fail-loud, like the other stages) only for an unusable
  workspace/task, an artifact that fails its verified read, `fieldIds`
  outside the saved request, or a configuration that could never run.
- Returns `rejected` / `delegation-failed` / `budget-limited` for everything
  the agent did. A refused `child-agent` launch still reports and records its
  measured usage.
- The delegation is bounded by the budget's remaining wall clock (plus an
  optional `maxOutputTokens`) and, since PB-065, carries every Claude tool
  loop bound (`specialistLaunchLimits`), each lowered to what the budget
  still has; measured usage is recorded through `BudgetController` after the
  reply, and the `budget` report preserves consumed totals, per-limit
  remaining, and the limit that stopped work.

## Verification

```sh
pnpm typecheck && pnpm lint && pnpm format
pnpm build
pnpm test
pnpm site-parcel:example
```

Tests are credential-free:

- `tests/schemas/site-parcel-research.test.ts` — the assignment schema,
  deterministic identities, and every cross-check, including the PB-026
  boundary in both states (pending when PB-026 has not run; PB-026-source-only
  when it has) and the customer-document boundary;
- `tests/orchestration/site-parcel-research.test.ts` — the full chain over
  the synthetic fixture resolvers (PB-024 → PB-025 → PB-026 → one bounded
  delegation), parcel-matched GIS citations, the pending and coverage-gap
  disclosures, the PB-021 handoff and store collapse, existing-evidence
  conflicts, budget gating, child-agent refusal, and the rejection paths;
- `tests/integration/claude-research-agents.test.ts` (PB-065) — the
  researcher launched on the Claude runtime over a stub transport, its valid
  result accepted, and the batch stored through PB-039's
  `site-parcel-result` kind;
- `tests/orchestration/task-artifacts.test.ts` — the existence probe behind
  repeat detection, which PB-031's repeat test exposed as misreporting a
  missing file under an existing directory;
- `scripts/demo-site-parcel-research.mjs` — the end-to-end demonstration,
  including the rejected GIS claim without a PB-026 artifact.

## Known limitations

- **GIS context is only as good as its artifact.** PB-031 re-verifies the
  artifact's integrity and quotes only values PB-026 proposed, but it does
  not re-run PB-026; a stale artifact is cited as published, and PB-026's own
  fixture-resolver limitation applies to everything downstream of it.
- **The specialist's `read` is workspace-wide** (the documented PB-015
  residual). Assignment bounding is enforced on what the letter carries and
  on what may be stored, not by a per-file read filter.
- **Jurisdiction, assessor, and GIS context is only as good as its stage.**
  PB-031 re-verifies the artifacts' integrity and binds the specialist to
  them, but it does not re-run PB-024/PB-025/PB-026; a stale artifact is
  cited as published.
- **A run's assignment includes the store context it was built from**, so a
  run made after the store grew publishes a new result artifact even for
  identical findings; the evidence batch still collapses onto the original
  transaction.
- **`runLeadStep` is untouched.** Wiring the site-parcel-researcher into the
  Lead's per-field plan and PB-018 retries is future work, exactly as for
  PB-035 and PB-037; today `runSiteParcelResearch` is the Lead-launched entry
  point.
- **Live-model behavior is untested by design.** The task letter supplies
  every identity to echo, so an honest reply is straightforward, but a live
  model run needs an API key and is not part of the automated suite.
