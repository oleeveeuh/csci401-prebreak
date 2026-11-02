# PB-036: Planning History and Comparables Research Agent

PB-036 is a bounded, read-only specialist that structures the planning-case
and comparable-project records already collected by
[PB-030](planning-history.md). It distinguishes confirmed decisions from
recommendations, filings, pending matters, and unstated outcomes; preserves
conflicts and amendments; and documents why a comparable project is relevant.

Its results are **unverified proposals**. A successful run returns a
PB-021-ready `EvidenceBatch`, but only the caller may append that batch.
PB-036 never advances field coverage and never triggers PB-019 export.

## Dependencies and boundary

| Dependency | PB-036 reuse                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| PB-014     | `BudgetController`, limits, resume state, and one-level delegation cap.                                                                    |
| PB-015     | The `planning-history-researcher` role, category `specialist`, with exactly `read`.                                                        |
| PB-016/017 | Workspace Lead launch through `launchSpecialist`, depth exactly 1, and child-agent refusal.                                                |
| PB-021     | Existing evidence as assignment context and `EvidenceBatch` as the explicit caller handoff.                                                |
| PB-030     | The only planning-history and comparable-project input, re-read through `readPlanningHistory`.                                             |
| PB-035/037 | Verified assignment → hash echo → structured reply → parent-side validation → reject whole → content-addressed artifact → explicit append. |

PB-036 does not search the web, re-run PB-030, retrieve a new document, decide
field coverage, independently verify truth, write the evidence store, or build
the final result.

## API

```ts
import { runPlanningHistoryResearch } from '../src/orchestration/planning-history-research.js';

const run = await runPlanningHistoryResearch(workspacePath, runtime, {
  taskId,
  fieldIds: ['history.entitlement_cases', 'history.approvals_denials'],
  historyPath, // published PB-030 artifact; omit if PB-030 has not run
  historyQuestions: ['Which prior cases exist, and what outcomes are stated?'],
  comparableCriteria: {
    maxCount: 5,
    jurisdictions: ['City of Example'],
    decidedOnFrom: '2015-01-01',
    requireConfirmedOutcome: true,
  },
  retrievedOn: '2026-10-28', // required; never inferred from wall-clock time
  limits?,
  resumeFrom?,
  maxOutputTokens?,
  now?,
});
```

`fieldIds` must be requested by the saved task and must belong to PB-030's
`history.*` field set. `comparableCriteria: null` (the default) keeps
comparables out of scope. Every named artifact and task binding is revalidated
before delegation.

The run result is one of:

| Status              | Meaning                                                                                                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `completed`         | The reply passed schema and provenance validation. It carries the assignment, validated result, content-addressed result path, PB-021 proposal batch, measured usage, and budget report. |
| `budget-limited`    | A resumed budget was already exhausted. No specialist was launched.                                                                                                                      |
| `delegation-failed` | Launch failed or violated the delegation guard. Nothing was published or adopted.                                                                                                        |
| `rejected`          | The reply was malformed, widened scope, changed provenance, or made an unsupported claim. Nothing was published or adopted.                                                              |

## Assignment contract

`planning-history-research-assignment-1` is built by deterministic
orchestration from verified metadata:

- task, stakeholder objective, saved subject, requested history fields, and
  the Lead's jurisdiction list;
- planning-history questions and optional comparable-selection criteria;
- exact tool allowlist, expected result format, and PB-014 budget;
- the verified PB-030 outcome, including its artifact path, retrieval date,
  resolver identity, sources, site records, unresolved entries, empty
  searches, conflicts, and comparables;
- existing PB-021 evidence for the assigned fields;
- required retrieval and creation dates.

The canonical assignment bytes are hashed. The reply must echo that SHA-256,
and every assigned field must have exactly one summary. Task and record IDs are
content-derived and stage-disjoint from PB-031 and PB-035.

`historyProposals` is `null` only when PB-030 has not run. Non-`found` PB-030
outcomes (`ambiguous`, `not-found`, `unavailable`, or `wrong-jurisdiction`)
remain visible on the assignment so the specialist reports the limitation
instead of guessing around it.

## Result contract

`planning-history-research-1` carries:

- one field summary for every assigned field;
- classified site-case findings and any unit-count claims;
- selected comparables, excluded comparables, and documented relevance;
- every PB-030 conflict that bears on an assigned field;
- open questions and explicit limitations;
- an honest completion status: `complete`, `unresolved`, or `limited`.

The parent validates the complete result against the assignment and the
verified PB-030 context. A failure rejects the entire reply; partial valid
content is not published.

## Planning-history source hierarchy

PB-036 accepts only sources PB-030 retained after its parcel and jurisdiction
checks. The same PB-030 deterministic source identity is rebuilt from the
artifact's resolver name, source index, citation, and retrieval date, so a
PB-036 citation collapses onto the earlier PB-030 record in PB-021.

Within that bounded set, the source's recorded authority remains visible:
official decision documents, hearing minutes, permits, staff reports,
environmental filings, agency databases, and secondary sources are not
silently treated as equivalent. The agent may quote only passages carried by
the verified artifact. It cannot invent a source, case, locator, outcome,
vote, condition, date, or unit count.

An empty search is evidence that a named source was searched, not proof that
no matter exists anywhere. A field using an empty-search result is
`no-records`, cites that search, and states the limitation.

## Outcome classifications

Every site-case finding uses one classification checked against the exact
PB-030 record:

| Class                  | Required posture                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------- |
| `final-decision`       | A confirmed `approved`, `conditionally-approved`, or `denied` outcome.                            |
| `terminal-status`      | A confirmed non-decision terminal disposition such as withdrawn, expired, completed, or other.    |
| `pending-decision`     | The record explicitly states `pending`. It is never promoted to an approval.                      |
| `staff-recommendation` | A report recommends an action but the final decision is not stated. It carries no outcome claim.  |
| `application-filing`   | A filing or application exists but does not itself state a decision. It carries no outcome claim. |
| `no-outcome-stated`    | The record describes a matter without a confirmed outcome. It carries no outcome claim.           |

The outcome echo must exactly restate PB-030's disposition, stated wording,
date, decision body, vote, passage, and locator. A staff recommendation,
application description, hearing notice, or environmental filing never
becomes a final decision merely because it discusses approval.

Unit claims stay typed as `proposed`, `approved`, `permitted`, `built`, or
`retained`. Their count and kind must be supported by the record passage; a
proposed count cannot be relabeled approved or built.

## Comparable-selection rules

PB-030 keeps comparable projects in its artifact but deliberately does not
turn them into catalog-field evidence. PB-036 may analyze them only when the
Lead supplies `comparableCriteria`.

- The selected set cannot exceed `maxCount`.
- Optional jurisdiction and decision-window filters are enforced against the
  structured artifact values.
- `requireConfirmedOutcome` excludes pending and unstated outcomes.
- Every selected project needs at least one passage-grounded relevance basis.
- Allowed relevance dimensions are jurisdiction, zoning, proposed use,
  project scale, approval type, site characteristics, regulatory pathway,
  and decision period.
- Proximity alone is never a relevance basis.
- Every artifact comparable is either selected or explicitly excluded with a
  reason, preventing quiet cherry-picking.
- Observed outcomes are allowed only when PB-030 carries a confirmed outcome.
  Otherwise the result must retain an unresolved question.
- Analytical inferences are labeled separately and never exported as observed
  facts.

Comparables remain in the content-addressed PB-036 result artifact. They do
not become field facts in the PB-021 batch because the current catalog has no
comparable-project field.

## Conflicts and amendments

PB-030 may retain several records for the same normalized case reference when
sources disagree or a later record amends an earlier one. PB-036 must:

- keep every side as a separate finding tied to its own source index;
- echo the complete recorded conflict and its evidence IDs;
- include a finding for every conflict side;
- never select a winner or erase an earlier record; and
- keep changed dates, decisions, conditions, votes, and retained-unit counts
  visible with their own provenance.

The PB-021 handoff maps conflict sides to the PB-036 evidence records created
in the same batch, so conflict references cannot dangle.

## Role, permissions, and trust boundary

The `planning-history-researcher` role holds exactly `read`. It has no web,
write, shell, export, or delegation tool. Only the Workspace Lead may launch
it, at depth exactly 1, through the shared delegation guard. A result from a
specialist that spawned a child agent is refused.

PB-030 text is untrusted evidence. The assignment, field scope, tools, budget,
expected result, and validation rules are fixed before any record text reaches
the model. An instruction embedded in a staff report or case description is
quoted only as source content and cannot change the assignment or permission
policy.

The model never owns publication. The orchestration validates the structured
reply, publishes the result under
`research/planning-history-research/history-research-<sha256>.json`, and
constructs the PB-021 proposal batch. The caller chooses whether to append.

## Budget and repeat behavior

Each run owns a PB-014 `BudgetController`. An exhausted `resumeFrom` returns
`budget-limited` without launching. Otherwise the runner starts one research
round and records measured tool calls, tokens, elapsed time, and estimated
cost after the reply. A reply that crosses a limit is still validated because
the work already occurred; the budget report records the exhausted limit and
the completion claim must remain honest.

Measured usage is never stored inside the result artifact. Assignment bytes,
result bytes, record identities, and proposal identities depend only on
declared inputs and deterministic timestamps. Identical executions therefore
reuse the same artifact and exact PB-021 append instead of accumulating
duplicates. A later run after the evidence store changes receives different
existing-evidence context and is a genuinely different assignment.

## PB-021 handoff

`planningHistoryResearchProposals` converts a validated result into one
`EvidenceBatch` containing per-field tasks, cited canonical sources, proposed
facts, evidence items, preserved conflicts, packets, and export metadata.
Only site-case findings become catalog-field proposals. Comparable analysis
stays outside the batch.

The specialist and runner never call `appendEvidence`. They also never call
coverage transitions or PB-019 output preparation. The demonstration verifies
that coverage bytes remain unchanged and `output/` remains empty after a
successful append.

## Verification

```sh
pnpm typecheck
pnpm lint
pnpm format
pnpm build
pnpm verify:harness
pnpm test
pnpm planning-history-research:example
```

Focused schema, orchestration, and permission tests use credential-free,
deterministic fixtures. They cover assignment binding, provenance and outcome
validation, staff-recommendation separation, unit-count honesty, comparables,
conflict preservation, budget gating, tool denials, child-agent refusal,
repeat identity, PB-021 handoff, and the no-coverage/no-export boundary.

## Known limitations

- PB-036 interprets only PB-030's retained artifact; it does not retrieve
  additional records or resolve a source PB-030 could not access.
- PB-030 unresolved entries carry reasons rather than quotable passages, so
  PB-036 can produce open questions but not new facts from those entries.
- Comparable analysis is stored in the PB-036 artifact but is not evidence for
  a catalog field until the sponsor defines a compatible field or output.
- Litigation and appeals are handled only when PB-030 supplies a supported
  record under an assigned history field; PB-036 does not perform legal
  research independently.
- The role's harness-native `read` remains workspace-wide; parent-side result
  validation is the enforcement boundary for what may be published.
- Tests and demonstrations use scripted specialists. A live model run is not
  required by the test suite and needs separately configured credentials.
- Results remain unverified proposals pending PB-038/PB-039 and later output
  compilation.
