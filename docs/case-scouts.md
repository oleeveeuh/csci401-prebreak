# PB-037: Configurable Case Scout Agents

A **Case Scout** resolves **one narrow question** for a declared set of
requested field IDs and returns a typed record of source candidates and open
questions. PB-037 makes scouts _configurable_: the Workspace Lead binds each
launch to an assignment that names the question, the field IDs, the exact
tool allowlist, the budget, and the expected structured result.

It adds no agent runner, no permission layer, no scheduler, no budget
system, and no evidence store. Everything reuses what is already merged:

| Dependency | What PB-037 reuses                                                                                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PB-012     | Everything programs against `HarnessRuntime`; the scout launches are ordinary `launchSubagent` delegations.                                                                      |
| PB-014     | `BudgetController` bounds each scout (calls, tokens, time, cost, rounds); `BudgetResumeState` continues a scout's budget across calls.                                           |
| PB-015     | The concrete scout roles (`zoning-scout`, `document-scout`), the default-deny gate at `callTool`, the delegation allowlist gate, and privacy-safe denial recording — unchanged.  |
| PB-016/017 | Every launch goes through `launchSpecialist` **as the Workspace Lead role**, depth exactly 1; refused child-spawned agents; nothing else may launch a scout.                     |
| PB-018     | Repeat/resume behavior comes from deterministic identities plus `resumeFrom`; nothing here re-decides retry policy.                                                              |
| PB-021     | `appendEvidence` stores eligible proposals; the deterministic handoff never stores facts, evidence items, or packets.                                                            |
| PB-035     | The established pattern: verified-metadata assignment → hash echo → structured reply → cross-validation → reject-whole → deterministic proposals batch → explicit caller append. |

## Assignment contract

The assignment (`case-scout-assignment-1`,
[src/schemas/scout-assignment.ts](../src/schemas/scout-assignment.ts)) is
built only from verified workspace metadata — the saved request's subject and
requested fields — plus the caller's narrow configuration:

- `taskId` — the saved stakeholder task (`readTaskContext` revalidates it).
- `role` — the concrete case-scout role (category `case-scout`).
- `question` — the ONE question; the reply must restate it **exactly**.
- `fieldIds` — requested catalog fields the answer may bear on (caller-
  supplied, bounded by the saved request; duplicates collapsed). The reply
  may not widen this set.
- `tools` — the exact tools this run may use. Must narrow the role's policy
  allowlist; delegation tools are never configurable.
- `expectedResult` — the literal `scout-findings-1`: the structured result
  the reply must use.
- `budget` — the scout's own PB-014 limits.
- `jurisdictions`, `retrievedOn`, `createdAt`.

The assignment is hashed (`assignmentSha256`) and the task letter states the
hash, the findings ID to echo, and the createdAt to echo. The task letter
([`caseScoutTaskLetter`](../src/orchestration/case-scout.ts)) carries
verified metadata only; nothing the scout reads can change the question, the
fields, the tools, or the budget, because those are fixed before any content
reaches the model.

Identities are deterministic: the same task, role, question, and field set
produce the same `scoutFindingsId`, per-field `scoutAssignmentTaskId`s, and
content-derived `scoutSourceId`s, so repeated or resumed runs collapse onto
prior records instead of accumulating duplicates.

## Lifecycle

1. **Configure** — the caller picks role, question, field IDs, tools, and
   budget. `validateScoutConfig` refuses, loudly and before anything is
   built, a role outside the `case-scout` category, a tool outside the
   role's policy allowlist (classified with the shipped application tools'
   own classes, so a policy-granted write tool is accepted exactly as the
   runtimes accept it), empty or duplicated tools, a budget whose delegation
   depth is not the one-level rule, and an offset-less `retrievedOn`
   timestamp, which would parse in the host's local timezone and break
   machine-independent assignment identity.
2. **Revalidate** — `readTaskContext` revalidates the PB-010 workspace,
   request, and manifest; field IDs outside the saved request throw.
3. **Gate on budget** — when the scout's budget is already exhausted
   (`resumeFrom` carrying an exhaustion), the scout is **not launched**: the
   run returns `budget-limited` with the budget report.
4. **Launch** — `launchSpecialist(runtime, LEAD_ROLE, …)` at depth exactly 1,
   with the assignment's tool allowlist, the scout system prompt
   ([src/agents/case-scout.ts](../src/agents/case-scout.ts)), the task
   letter, and `ScoutFindings` as the expected structured output.
5. **Validate** — the reply must parse as `ScoutFindings` and pass the
   assignment checks: task, exact question, the assignment-derived findingsId,
   role, assignment hash, createdAt, at least one echoed field ID, every
   field within the assignment, and an honest completion claim — `complete`
   must rest on at least one candidate whose provenance is complete (the same
   eligibility predicate the handoff applies), `unresolved` must hand the
   question back, `limited` must say what stopped it. Any failure rejects the
   result **whole**; nothing is published or adopted.
6. **Publish** — the validated findings are published content-addressed at
   `research/scout-runs/scout-<sha256>.json` (never overwritten; a repeat
   reports `repeated: true`).
7. **Hand off** — `scoutProposals` builds the PB-021 batch; **the caller**
   appends it through `appendEvidence`. This module never writes the ledger.

Everything the scout does comes back as a structured `CaseScoutRun`:
`completed` (findings + artifact + handoff + usage + budget),
`budget-limited` (not launched), `delegation-failed`, `rejected` (with
exact issues), or `failed` (a thrown error captured per scout by
`runCaseScouts`).

## Result schema

The reply is the repository's established typed Scout result,
[`ScoutFindings`](../src/schemas/scout-findings.ts), extended by PB-037 with
additive, defaulted fields (pre-PB-037 records still parse):

- the assignment binding (`assignmentSha256`) and the addressed `fieldIds`;
- `completion`: `complete` (≥ 1 source candidate), `unresolved` (≥ 1 open
  question handing the question back), or `limited` (says what stopped it);
- `limitations` and `failures` — explicit walls, never raw tool arguments;
- the existing `sourceCandidates` (evidence proposals) and `openQuestions`.

Measured usage is deliberately **not** part of the record (the PB-035 rule):
tokens, tool calls, elapsed time, and cost are reported on the run
(`run.usage`, `run.budget`) so stored identity never varies with the wall
clock. The `budget` report preserves consumed totals, per-limit remaining,
and the limit that stopped work, using the existing `BudgetController`
shapes.

## Tool restrictions and permission enforcement

Enforcement is the completed PB-015 system at the real boundaries — nothing
new:

- **Assignment allowlist:** the scout is launched with exactly the
  assignment's tools. The runtime's delegation gate re-checks every offered
  tool against the role policy (narrow-only), so a configured tool the role
  may not hold is denied at the launch boundary even if the runner's own
  validation were bypassed. `validateScoutConfig` gives the same refusal
  earlier, using the same `PermissionPolicy`.
- **Denied calls never reach handlers:** `callTool` re-checks permission
  immediately before `execute`, identically on the mock and the DeepSeek
  adapter (pinned by tests that run the same suite against both).
- **Still unavailable to every scout:** `write`/`edit`/`bash`
  (administrative), every delegation tool (`delegation-not-permitted`, and
  `parseRoleToolPolicies` refuses any table that grants one), and every
  canonical-write tool — denied for every role at check time, so the
  evidence ledger and export output have no role-facing writer at all. A
  scout's only possible write is `write_scout_findings`
  (`research/scouts/`) when its role policy and assignment both grant it.
- **Denial recording:** every denial is a privacy-safe structured record
  (who/what/why — never contents or arguments) kept in memory and mirrored
  to an injectable recorder such as `audit/denials.jsonl`.

## Budget enforcement

Each scout owns a `BudgetController` (PB-014) built from its assignment
limits. Limits are enforced for every dimension the repository supports:
tool calls, tokens, elapsed time, and estimated cost (plus rounds and the
one-level depth rule). When measured usage crosses a limit the crossing is
recorded (`budget.exhaustedBy`), and:

- an **honest** `limited`/`unresolved` result is kept as-is, with its
  findings and budget report;
- a reply claiming `complete` while over budget is **rejected** — incomplete
  research is never presented as complete;
- an already-exhausted budget (`resumeFrom` with an exhaustion record)
  returns `budget-limited` and never launches.

Budget state is preserved through the existing run/workspace records:
`BudgetResumeState` continues a scout's budget across calls, and the
consumed/remaining totals are exactly `BudgetUsageTotals`/`BudgetRemaining`.

## Concurrency and failure isolation

`runCaseScouts(workspacePath, runtime, launches)` runs independent
assignments concurrently and returns results **aligned 1:1 by index** with
the launches. Independence guarantees:

- each scout has its own assignment, budget controller, and validation; no
  assignment, tool, or scope is inherited from a neighbor, and scouts cannot
  see each other;
- one scout's timeout, denial, malformed reply, or thrown error becomes that
  scout's own `delegation-failed`/`rejected`/`failed` run — it never cancels
  or corrupts a sibling's result;
- deterministic association holds regardless of completion order because
  each run carries its own assignment and identities;
- shared state is interleave-safe: the runtime's records stay attributable
  (role, session, task on every denial), and content-addressed publication
  never overwrites a concurrent writer's file.

Notably, the PB-017 guard still applies per launch: any child that spawned
agents of its own is refused whole, and its measured usage still counts
against its own budget.

## Evidence-store handoff

`scoutProposals(findings, assignment)` is the deterministic parent-side
handoff. A source candidate is **eligible** only when it carries complete
provenance — citation, publisher, authority, and retrievedOn — which is
exactly what the store's `SourceRecord` contract requires; anything less is
reported in `handoff.ineligibleProposals` and never stored. The batch
contains the per-field assignment tasks and the eligible sources — and
nothing else: **a scout proposes sources; it never proposes adopted facts.**

Storage is the caller's explicit `appendEvidence` step. Stored proposals
remain unverified: they do not advance PB-011 coverage, do not complete any
field, and never trigger a PB-019 export. `prepareEvidenceOutput` remains an
explicit, separate caller decision.

## Verification

```sh
pnpm typecheck && pnpm lint && pnpm format
pnpm build
pnpm test
pnpm case-scouts:example
```

Tests are credential-free:

- `tests/schemas/scout-assignment.test.ts` — the assignment schema,
  deterministic identities, and the assignment cross-checks;
- `tests/schemas/verification-records.test.ts` — `ScoutFindings` backward
  compatibility and the PB-037 completion/limitation/failure fields;
- `tests/harness/case-scout-tool-policy.test.ts` — the scout tool matrix run
  identically against the mock and the live adapter (fake client): unlisted
  tools denied without running handlers, the scout write path allowed,
  recorder mirroring, canonical-write ungrantable;
- `tests/orchestration/case-scout.test.ts` — Lead-only launch, scope
  bounding, budget-limited/honest-limited/over-budget paths, the PB-021
  handoff, repeat/resume identity, parallel independence, and failure
  isolation;
- `scripts/demo-case-scouts.mjs` — the end-to-end demonstration.

## Known limitations

- **Two live harness-native tools per scout at most today.** The pinned SDK
  has no per-session tool filter, so the documented PB-015 residual applies:
  the allowlist carried on the delegation and the workspace-wide sandbox
  bound what a live session can do, but per-call interception of
  harness-native tools needs a harness plugin row.
- **A scout's budget cannot stop a live session mid-run.** The budget gates
  launches and judges replies after they return (the PB-016/PB-035
  precedent); the harness SDK has no per-run timeout or token cap.
- **`runLeadStep` is untouched.** Wiring scouts into the Lead's per-field
  plan and PB-018 retries is future work, exactly as for PB-035's
  specialist; today `runCaseScout`/`runCaseScouts` are the Lead-launched
  entry points.
- **Concurrency is cooperative, not distributed.** Parallel scouts share one
  runtime process and one workspace; the single-writer evidence lock remains
  fail-closed with no stale-lock stealing, and concurrent `appendEvidence`
  is still the caller's sequential step.
- **Eligibility is provenance-shaped, not verified.** A candidate that names
  a publisher, authority, and retrieval date is _storable_; nothing here
  checks that the citation exists. Verification remains a later stage.
- **Live-model behavior is untested by design.** The task letter supplies
  every identity to echo, so an honest reply is straightforward, but a live
  model run needs an API key and is not part of the automated suite.
