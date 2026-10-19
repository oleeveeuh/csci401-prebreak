# Deliverable 4

Deliverable 3 delivered the request contract, field catalog, finding format,
fixtures, and input adapter (see [the Deliverable 3 handoff](deliverable-3-integration.md)).
Deliverable 4 builds the engine's working foundation on top of it: the
research workspace, per-field progress tracking, execution budgets, the
Workspace Lead, delegation rules, and retry and resume.

**The deliverable is what is on `main`.** Work still in an open pull request is
listed below with its PR, and is not part of the submission until it merges.

## Status by card

| Card            | What it adds                                         | Owner  | Status                                              | Docs                                                 |
| --------------- | ---------------------------------------------------- | ------ | --------------------------------------------------- | ---------------------------------------------------- |
| PB-009          | Internal document manifest                           | Olivia | Merged (#13)                                        | [document-manifest.md](document-manifest.md)         |
| PB-010          | Stakeholder research workspace                       | Olivia | Merged (#14)                                        | [stakeholder-workspace.md](stakeholder-workspace.md) |
| PB-011          | Requested-field coverage                             | Jin    | Merged (#22)                                        | [field-coverage.md](field-coverage.md)               |
| PB-012          | Harness adapter interface                            | Kamal  | Open, draft (#23)                                   |                                                      |
| PB-013          | Harness adapter completion                           | Kamal  | Open, draft (#30)                                   |                                                      |
| PB-014          | Execution budget                                     | Jin    | Merged (#21; follow-ups #24 by Rishi, #32)          | [execution-budget.md](execution-budget.md)           |
| PB-015          | Role-specific tool permissions                       | Olivia | Open (#28)                                          |                                                      |
| PB-016          | Workspace Lead                                       | Rishi  | Open, draft (#25)                                   |                                                      |
| PB-017          | Only the Lead delegates, one level deep              | Rishi  | Part B merged (#27); part A open, draft (#26)       |                                                      |
| PB-018          | Retry and resume                                     | Rishi  | Open, draft (#31)                                   |                                                      |
| PB-019 – PB-021 | Research results, document text extraction, evidence | Ian    | On branch `integration/pb019-021-review`, no PR yet |                                                      |
| PB-022 – PB-024 | Document dispatch, OCR, subject-location proposals   | Olivia | Open (#29), into `integration/pb019-021-review`     |                                                      |

Update a row when its PR merges.

## How to verify

```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm build && pnpm test
pnpm workspace:example
```

On `main` at `82a57e9` (October 18, 2026), GitHub CI passes and every check
passes locally. On Windows, one harness test
(`tests/harness/verify-installation.test.ts`, "passes an explicit child
environment through…") fails because it expects `/` in a home path; it passes
on CI's Linux runner. `pnpm workspace:example` runs the Workspace Lead skeleton
end to end against the credential-free mock runtime.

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

_To be written by Rishi._

## PB-019 – PB-021 (Ian)

_To be written by Ian._

## PB-022 – PB-024 (Olivia)

_To be written by Olivia._

## Known limitations

- **The cost limit cannot trigger yet.** The budget counts only cost that
  callers report, and the harness does not report one.
- **Elapsed time is reported, not measured.** The budget adds the time callers
  report and counts usage when a subagent returns, so it cannot stop a
  subagent mid-task. The harness adapter receives a subagent time limit but
  does not enforce it yet.
- **The default budget limits are the team's choice**, not yet confirmed by
  the sponsor.
- **How existing findings affect a resumed run** awaits the sponsor's answer
  (see PB-011 above).
- **The older Workspace Lead skeleton** (`runWorkspaceLeadSkeleton`) still
  plans from the legacy development catalog fixture, not the sponsor catalog.
