# Deliverable 4

Deliverable 3 delivered the request contract, field catalog, finding format,
fixtures, and input adapter (see [the Deliverable 3 handoff](deliverable-3-integration.md)).
Deliverable 4 builds the engine's working foundation on top of it: the
research workspace, per-field progress tracking, execution budgets, the
Workspace Lead, delegation rules, and retry and resume.

**The deliverable is what is on `main`.** Every card below is merged.

## Status by card

| Card            | What it adds                                         | Owner  | Merged in                          | Docs                                                                                                                                             |
| --------------- | ---------------------------------------------------- | ------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| PB-009          | Internal document manifest                           | Olivia | #13 (fixes #18, #19, #20)          | [document-manifest.md](document-manifest.md)                                                                                                     |
| PB-010          | Stakeholder research workspace                       | Olivia | #14 (fixes #16, #17)               | [stakeholder-workspace.md](stakeholder-workspace.md)                                                                                             |
| PB-011          | Requested-field coverage                             | Jin    | #22                                | [field-coverage.md](field-coverage.md)                                                                                                           |
| PB-012          | Harness adapter boundary                             | Kamal  | #23                                |                                                                                                                                                  |
| PB-013          | Harness adapter completion                           | Kamal  | #30                                |                                                                                                                                                  |
| PB-014          | Execution budget                                     | Jin    | #21 (follow-ups #24 by Rishi, #32) | [execution-budget.md](execution-budget.md)                                                                                                       |
| PB-015          | Role-specific tool permissions                       | Olivia | #28                                | [tool-permissions.md](tool-permissions.md)                                                                                                       |
| PB-016          | Workspace Lead                                       | Rishi  | #25                                | [workspace-lead.md](workspace-lead.md)                                                                                                           |
| PB-017          | Only the Lead delegates, one level deep              | Rishi  | #26, #27                           | [delegation-depth.md](delegation-depth.md)                                                                                                       |
| PB-018          | Retry and resume                                     | Rishi  | #31 (fix #34)                      | [retry-resume.md](retry-resume.md)                                                                                                               |
| PB-019 – PB-021 | Research results, document text extraction, evidence | Ian    | with #29                           | [research-result-export.md](research-result-export.md), [document-extraction.md](document-extraction.md), [evidence-store.md](evidence-store.md) |
| PB-022 – PB-024 | Document dispatch, OCR, subject location             | Olivia | #29                                | [document-dispatch.md](document-dispatch.md), [document-ocr.md](document-ocr.md), [subject-location.md](subject-location.md)                     |

## How to verify

```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm build && pnpm test
pnpm workspace:example
```

On `main` at `4d6b0ef` (October 19, 2026), GitHub CI passes every check on
Linux. Locally, typecheck, lint, build and formatting pass, and
`pnpm workspace:example` runs the Workspace Lead skeleton end to end against
the credential-free mock runtime.

On Windows, three tests fail for platform reasons only; all three pass on CI:

- `tests/harness/verify-installation.test.ts` ("passes an explicit child
  environment through…") expects `/` in a home path.
- `tests/orchestration/lead-resume.test.ts` ("retries one remaining field…")
  skips files by `/`-separated name, but builds the names with Windows `\`.
- `tests/tools/typed-writers.test.ts` ("never overwrites through a symlinked
  file name") can't create a symlink without Windows admin rights or Developer
  Mode (`EPERM`).

## PB-011: requested-field coverage (Jin)

**What it does.** A request names the fields it wants. Coverage keeps one
internal record per requested field, saying where that field's research
stands. Unrequested catalog fields get no record, so nothing schedules them.
Each record copies the field's domain and value kind from the PB-005 catalog.

**Internal states.** `pending` → `assigned` → `attempted` → `completed`, with
`remaining` for fields left unfinished when a run stops. Only allowed moves are
accepted (`COVERAGE_TRANSITIONS`), and completing a field requires the
finished finding's status.

**Key decisions.**

- **Internal states never reach the output.** They are not finding statuses,
  and the `Finding` schema rejects them. The output sees coverage only as two
  lists: `completed` fields go into `attemptedFieldIds`, everything else into
  `remainingFieldIds`. A field researched without a finished finding stays
  remaining, so unfinished research is never presented as finished.
- **`coverage/field-coverage.json` is the source of truth** for each field's
  state. PB-010's lists in `plan/research-state.json` are the snapshot taken
  when the workspace was created.
- **`completed` and `remaining` are final within one run.** Reopening them is
  an explicit step (`reopenFields`, added for PB-018 in #31), not an ordinary
  move.
- **Existing findings in the request** leave a field `pending`, with the
  existing finding's status noted on its record. This is provisional until the
  sponsor says whether a resumed run should skip, re-check, or only reuse them.

**Where.** `src/schemas/field-coverage.ts`, `src/orchestration/field-coverage.ts`.

**Tests.** 39: `tests/schemas/field-coverage.test.ts` (10) and
`tests/orchestration/field-coverage.test.ts` (29). They include "coverage count
equals `requestedFieldIds` length", "internal states never appear as a finding
status", and rebuilding the sponsor example's attempted and remaining fields
from coverage.

## PB-014: execution budget (Jin)

**What it does.** Every run is bounded by six hard limits: research rounds,
delegation depth (exactly one level below the Lead), tokens, tool calls,
elapsed time, and estimated cost. When a limit is reached, the run stops and
records which limit stopped it.

**How it works.**

- `resolveBudgetLimits(overrides)` applies a run's overrides to safe defaults
  and validates the result. Invalid limits are rejected.
- `BudgetController` tracks usage during the run: `startRound()` counts
  research rounds, `record()` adds tokens, tool calls, time and cost, and
  `remaining()` shows what is left.
- Reaching a limit throws `BudgetError` carrying a **limitation record**: which
  limit, its value, the usage that crossed it, all totals, and a timestamp.
  After that no new round can start.
- The Workspace Lead saves a run stopped by its budget as `budget-exhausted`,
  with the limitation record in the run record (`RunRecord.limitations`), and
  writes no research result for the stopped work.
- Follow-ups: #24 (Rishi) lets a budget continue across Workspace Lead calls
  (`resumeState()` / `resumeFrom`); #32 documents exactly what `record()` does
  after each kind of limit.

**Where.** `src/orchestration/budget-controller.ts`, `src/schemas/run-record.ts`,
`src/orchestration/workspace-lead.ts`.

**Tests.** `tests/orchestration/budget.test.ts` (37),
`tests/schemas/run-record.test.ts` (6), and a budget-exhausted run in
`tests/orchestration/workspace-lead.test.ts`.

## PB-009: document manifest (Olivia)

_To be written by Olivia._

## PB-010: stakeholder workspace (Olivia)

_To be written by Olivia._

## PB-012 and PB-013: harness adapter (Kamal)

_To be written by Kamal._

## PB-015: role permissions (Olivia)

_To be written by Olivia._

## PB-016 – PB-018: Workspace Lead, delegation, retry and resume (Rishi)

### PB-016: Workspace Lead

**What it does.** The Lead supervises one research task. Each call to
`runLeadStep(workspace, runtime)` loads the workspace from disk, plans or
revises, delegates one requested field to a specialist one level below
itself, validates the Research Packet that comes back, and saves everything
before returning. Calling it repeatedly is the research loop; nothing is kept
in memory between calls.

**How it works.**

- `loadLeadState` re-validates the PB-010 workspace and reads the request,
  document manifest, PB-011 coverage (created on first use), open questions,
  the saved plan, and earlier packets.
- `buildInitialPlan` makes one step per requested field, in request order,
  routed by catalog domain to `zoning-scout`, `document-scout`, or `analyst`.
  It records which documents are readable and never schedules an unrequested
  field.
- A reply must be a valid Research Packet for the delegated field. Non-JSON
  replies, invalid packets, and packets for another field are rejected and
  never written.
- Revision rules: `evidenced`, `derived`, `conflicting`, `not-applicable`, and
  `requires-document` complete the field. `not-found` and `unavailable` get one
  retry with a different role. `not-researched` stays unfinished. Open
  questions are recorded once each.
- A research round is one pass over the plan (PB-014's meaning), so round 1
  tries every field and round 2 retries the ones that need it. When a limit is
  reached, or every step is done or dropped, unfinished fields become
  `remaining`.

**Key decisions.**

- **The Lead's own decisions are code, not model calls.** Only the specialist
  uses the model, so tests need no credentials and runs are reproducible.
- **The Lead never writes `evidence/`.** Accepted packets are proposals in
  `research/packets/`.
- **One writer per workspace:** each call holds `plan/lead.lock`.
- **A request with no jurisdiction** plans with the literal `unresolved`,
  never a guessed place.
- **Existing findings** are researched like any other field, with the prior
  status kept as a note, until the sponsor answers PB-011's open question.
- The older `runWorkspaceLeadSkeleton` stays for the older workspace format.

**Where.** `src/orchestration/lead-state.ts`, `lead-plan.ts`, `lead-step.ts`;
`LeadPlan` in `src/schemas/workspace-lead.ts`.

**Tests.** 51: `lead-state` (8), `lead-plan` (16), `lead-step` (22), and
`lead-loop` (5) in `tests/orchestration/`. The loop test runs the sponsor
request's five fields with mixed specialist results until the Lead reports
done. Three fields complete, one after a retry by another role, and two end
`remaining`. Every revision and accepted packet is on disk, and the run is
deterministic. Each test uses a fresh runtime per call, which shows the plan
and results persist across calls.

### PB-017: only the Lead delegates, one level deep

**What it does.** Only the Workspace Lead may launch agents, exactly one level
below itself, and no child may launch agents of its own.

**How it works.**

- **In our code (#26).** Every launch goes through `launchSpecialist` in
  `src/orchestration/delegation-guard.ts`. Before the launch it refuses a
  launcher other than the Lead (`non-lead-role`), any depth other than one
  (`depth`), a Lead launching a Lead (`lead-as-child`), and a child offered a
  delegation tool (`delegation-tool`). After the launch it refuses the result
  of a child that launched agents itself (`child-agent`, read from the
  harness's child sessions).
- **Recorded.** Each refusal is saved in the plan's `delegationRejections`
  (kind, roles, depth, field, session IDs, time). Nothing the child produced
  is adopted, but its usage still counts against the budget.
- **In the harness (#27).** The pinned SDK has no per-session tool allowlist,
  so the adapter launches the runtime with a profile patch that disables
  every agent-starting tool row. `verify:harness` checks this without
  credentials (`delegation-tools-disabled`).
- **Gap fixed.** The harness has four agent-starting tools: `subagent`,
  `subagent_fork`, `workflow`, and `ralph`. `DELEGATION_TOOLS` listed only the
  first two; it now lists all four.

**Where.** `src/orchestration/delegation-guard.ts`,
`src/harness/no-delegation-patch.ts`, `src/harness/deepseek-adapter.ts`.

**Tests.** 27: `tests/orchestration/delegation-guard.test.ts` (19; every role,
including a future `case-scout`, tries to launch and only the Lead succeeds),
`tests/harness/no-delegation-patch.test.ts` (7; runs the pinned harness with
and without the patch), and `tests/harness/adapter-no-delegation.test.ts` (1).
There are also Lead-level tests in `lead-step.test.ts`.

### PB-018: retry and resume

**What it does.** Resumes an interrupted task and retries failed work without
repeating completed research.

**How it works.**

- **Resume.** Call `runLeadStep` again. It rebuilds state from the workspace
  records and recovers each interruption point:
  - a lock left by a process on this machine that no longer exists is
    reclaimed, and the reclaim recorded;
  - a half-finished delegation goes back to be tried again;
  - a call that stopped between saving coverage and saving the plan is
    reconciled, with coverage treated as the newer record.
- **Progress.** `inspectLeadProgress(workspace)` reports each requested field
  as completed, incomplete, or failed, with the reason, attempts, packets,
  rejections, and retries.
- **Retry.** `retryField(workspace, fieldId, { reason })` reopens one failed
  field (left `remaining`, dropped, or completed as `not-found` or
  `unavailable`) with one more attempt. Every other field's coverage, step,
  and packets stay byte-identical. Each retry is recorded in the plan's
  `retries`.
- **Budget.** A retry runs on the run's remaining budget. Once that is used
  up, it is refused unless the caller passes `raiseLimits`, which is
  validated and recorded with the exhaustion it cleared.

**Key decisions.**

- **Coverage wins when the files disagree**, because a call saves coverage
  first and the plan last. This also fixed a PB-016 bug, in #25, where such a
  crash left the run unable to finish.
- **Reopening a field is explicit:** `reopenFields`, added to PB-011's
  `field-coverage.ts` for this ticket as its docs describe. Transitions,
  `saveFieldCoverage`, and the file format are unchanged.

**Where.** `src/orchestration/lead-progress.ts`, `lead-retry.ts`,
`lead-lock.ts`, `reconcileWithCoverage` in `lead-step.ts`, and `reopenFields`
in `field-coverage.ts`.

**Tests.** 17: `tests/orchestration/lead-resume.test.ts` (13) and
`field-coverage-reopen.test.ts` (4). They include "an interrupted run resumes
from preserved state" (a stale lock plus a half-finished delegation) and
"retrying one assignment does not delete or rerun unrelated work" (every other
file is byte-identical after the retry).

**How the tests were checked.** For all three cards, I put each fixed bug back
into the code, one at a time, and confirmed a test failed. That covered 19
PB-016 rules, 10 PB-017 rules, and 9 PB-018 rules. One weak test found this
way was strengthened.

**Limits.**

- Every test uses scripted specialists; no live model run has been done yet.
- The specialist is a demonstration with only the `read` tool.
- That a live harness session lacks the agent-starting tools is checked in the
  composed configuration, not in a model run.
- The usage of a call interrupted mid-delegation is not counted.

## PB-019 – PB-021: results, extraction, evidence (Ian)

_To be written by Ian._

## PB-022 – PB-024: dispatch, OCR, subject location (Olivia)

_To be written by Olivia._

## Known limitations

- **The cost limit cannot trigger yet.** The budget counts only cost that
  callers report, and the harness does not report one.
- **Elapsed time is reported, not measured.** The budget adds the time callers
  report and counts usage when a subagent returns, so it cannot stop a
  subagent mid-task. The harness SDK has no per-run timeout either, so a
  subagent's time limit is only recorded (`elapsedLimitExceeded`, PB-013).
- **No live harness run.** Tests use the mock runtime or a fake client; live
  DeepSeek behavior needs an API key and is not exercised by automated tests.
- **The default budget limits are the team's choice**, not yet confirmed by
  the sponsor.
- **How existing findings affect a resumed run** awaits the sponsor's answer
  (see PB-011 above).
- **The older Workspace Lead skeleton** (`runWorkspaceLeadSkeleton`) still
  plans from the legacy development catalog fixture, not the sponsor catalog.
