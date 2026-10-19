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

_To be written by Rishi._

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
