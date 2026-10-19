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

**Status.** Merged (#13), with fixes #18, #19 and #20.

**What it does.** Turns the document references in a validated request into an
internal **document manifest**: one entry per document with its identity and
path, plus format, byte size and SHA-256 when the bytes could be read. Later
stages use the manifest instead of re-checking paths or re-hashing files.

- Unsafe paths (absolute, traversal) are rejected before any file is touched.
  A link that escapes the input folder is recorded and never read.
- A file extension is treated as a claim and checked (for example, a PDF must
  start with `%PDF-`). A mislabeled file is recorded as `corrupt`, not accepted.
- Every document gets an explicit status (such as `available`, `missing`,
  `unreadable`, `outside-root`) and a reason when it can't be used.
- Size, hash and format all come from one opened file handle, so a file swapped
  mid-read can't change what the hash describes. Reads are size-bounded (#19).
- The builder returns a structured result and never throws for bad input or
  filesystem problems.

**Where.** `src/schemas/document-manifest.ts`, `src/orchestration/document-manifest.ts`.

**Tests.** `tests/schemas/document-manifest.test.ts`, `tests/orchestration/document-manifest.test.ts`.

**Docs.** [document-manifest.md](document-manifest.md).

## PB-010: stakeholder workspace (Olivia)

**Status.** Merged (#14), with fixes #16 and #17.

**What it does.** Creates the durable, task-scoped **workspace** that later
research reads and writes, from the validated request and the PB-009 manifest.

- Everything is validated before anything is written: the request, the
  manifest, and that both describe the same task and the same documents.
- It saves the request exactly as received, the manifest, a snapshot of the
  catalog (to detect catalog changes later), the initial research state, and
  empty planning files. `workspace.json` is written last, so a half-written
  workspace is never marked ready.
- The task folder name is a hash of the task ID, so caller text never becomes
  a file path. An existing workspace is never overwritten.
- `inspectStakeholderWorkspace` checks an existing workspace: required files,
  the saved request, catalog drift, and consistent task identity.

**Where.** `src/orchestration/stakeholder-workspace.ts`, `src/orchestration/research-workspace.ts`.

**Tests.** `tests/workspace/stakeholder-workspace.test.ts`.

**Docs.** [stakeholder-workspace.md](stakeholder-workspace.md).

## PB-012 and PB-013: harness adapter (Kamal)

**Status.** PB-012 merged (#23); PB-013 merged (#30).

**PB-012: harness boundary.** An ESLint rule forbids importing the DeepSeek
Harness packages (`@deepseek-ai/*`) anywhere outside `src/harness/` and
`tests/harness/`, so the rest of the engine can't depend on the harness
directly. A shared runtime contract test (`tests/harness/runtime-contract.test.ts`)
runs the same assertions against the mock runtime and the real adapter, which
shows a test adapter can replace the live one.

**PB-013: adapter completion.**

- Tests that harness failures map to typed errors (`credential-missing`,
  `harness-unavailable`, `subagent-failed` with its session ID).
- When a subagent runs past its time limit, its reported usage is marked
  `elapsedLimitExceeded`. This is recorded only: the harness SDK has no per-run
  timeout, so it can't be enforced.
- A caller can pass an `outputSchema` when launching a subagent; its reply is
  parsed and validated against it, and a mismatch is reported, never thrown.
- Nothing was run against a live DeepSeek harness (no API key).

## PB-015: role permissions (Olivia)

**Status.** Merged (#28).

**What it does.** Gives every agent role an explicit, **default-deny** list of
the tools it may use, enforced by application code rather than prompts.

- Permission is re-checked immediately before each tool runs. A denied call
  never reaches the tool, and unknown roles get no tools.
- Every tool is classified by what it can change (read-only, task-scoped write,
  canonical write, and so on). Canonical writes can't be granted to any role,
  including the Workspace Lead.
- Raw file-editing and shell tools are removed from every default policy.
  Agents write through typed tools limited to their own workspace area (for
  example, research packets only under `research/packets/`), with no overwrites.
- Each denial is recorded (role, tool, reason, time; never contents) to
  `audit/denials.jsonl`. If recording fails, the call stays denied.
- Adds read-only `audit` and `verification` roles, and the `permission-denied`
  failure kind.

**Known gap.** Inside a live model session, the harness's own tools can't be
checked call by call on the pinned harness version. No default policy grants a
harness tool that can change files.
**Docs.** [tool-permissions.md](tool-permissions.md).

## PB-016 – PB-018: Workspace Lead, delegation, retry and resume (Rishi)

**Status.** PB-016 merged (#25). PB-017 merged (part A #26, part B #27).
PB-018 merged (#31, with fix #34).

**PB-016: Workspace Lead.** The supervisor for one research task. Each call to
`runLeadStep(workspace, runtime)` loads everything from disk, plans or revises,
delegates **one** requested field to a specialist, validates the research
packet that comes back for that field, and saves before returning. Calling it
repeatedly is the research loop.

- The plan has one step per requested field, routed by catalog domain to a
  specialist role, and never schedules an unrequested field.
- The Lead's own decisions are code, not model calls, so its tests are
  reproducible and need no credentials.
- It uses PB-014's budget across calls (`resumeFrom`) and PB-011's coverage:
  when a limit is reached or the work is done, unfinished fields become
  `remaining`. A lock file stops two calls from running at once.
- 46 new tests, including a mocked research loop that runs to completion.

**PB-017: only the Lead delegates, one level deep.**

- Part B: the harness starts with every agent-starting tool disabled,
  and `pnpm verify:harness` checks that configuration.
- Part A: every launch goes through one guard. Only the Workspace Lead may
  launch an agent, exactly one level below itself; it may not launch another
  Lead; a child is offered no delegation tool; and a child that started agents
  of its own is rejected after the fact. Each refusal is recorded in the plan.

**PB-018: retry and resume.**

- Resuming is calling `runLeadStep` again. It recovers a lock left by a crashed
  process, a half-finished delegation, and a call interrupted between saves.
  Completed fields are never redone.
- `inspectLeadProgress` reports each field as completed, incomplete or failed.
- `retryField` reopens **one** failed field (using PB-011's `reopenFields`)
  without touching any other field's results, within the remaining budget.

**Docs.** [workspace-lead.md](workspace-lead.md), [delegation-depth.md](delegation-depth.md),
[retry-resume.md](retry-resume.md).

## PB-019 – PB-021: results, extraction, evidence (Ian)

**Status.** Merged into `main` with #29, which was built on Ian's
`integration/pb019-021-review` branch.

- **PB-019: research results.** Builds the sponsor's output format from
  prepared findings and PB-011 coverage. It checks scope, task, catalog,
  statuses and citations, keeps every candidate of a conflict, and saves
  immutable snapshots.
- **PB-020: document text extraction.** Re-verifies each document's hash, then
  extracts text from PDFs (pinned PDF.js) and strict UTF-8 text, Markdown, CSV
  and JSON, with page and line provenance. Failures, empty documents and
  OCR-needed pages are recorded explicitly. Originals are never replaced.
- **PB-021: evidence store.** Saves proposed evidence in immutable, task-scoped
  transactions, with stable IDs, duplicate handling, cross-reference checks,
  and conflicts kept. Proposals are never promoted to verified facts
  automatically.

**Docs.** [research-result-export.md](research-result-export.md),
[document-extraction.md](document-extraction.md), [evidence-store.md](evidence-store.md),
and the handoff [pb019-021-handoff.md](pb019-021-handoff.md).

## PB-022 – PB-024: dispatch, OCR, subject location (Olivia)

**Status.** Merged (#29).

- **PB-022: document dispatch.** Turns the PB-009 manifest into an explicit work
  decision for each document. Unsafe or empty files are never dispatched, and
  no OCR is planned before a page is confirmed to need it.
- **PB-023: bounded OCR.** Runs OCR only on confirmed OCR-needed pages, through
  an injected OCR engine (none is bundled), with limits on time, pages, image
  size and text.
- **PB-024: subject location.** Normalizes the subject address without
  inventing anything, and resolves city, county and permitting jurisdiction
  only through supplied authoritative sources. Conflicts and ambiguity are
  kept, not resolved by guessing.

All results remain proposals: nothing is verified, coverage is untouched, and
nothing is exported automatically.

**Docs.** [document-dispatch.md](document-dispatch.md), [document-ocr.md](document-ocr.md),
[subject-location.md](subject-location.md).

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
