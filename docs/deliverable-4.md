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
| PB-012          | Harness adapter boundary                             | Kamal  | Merged (#23)                       |                                                                                                                                                  |
| PB-013          | Harness adapter completion                           | Kamal  | Merged (#30)                       |                                                                                                                                                  |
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

**What it does.** Turns the request's document references into an internal
manifest later stages consume without re-deciding path safety or re-hashing
bytes. The builder is read-only over the caller's input bundle: entries are
produced by resolving, opening, and hashing the referenced files; nothing is
copied or extracted, and no byte outside the input-bundle root is ever read —
a reference that resolves outside the root (through a symlink, for example)
becomes a visible `outside-root` entry instead.

**How it works.**

- One entry per reference, in the supplied order: `documentId`, `displayName`,
  `originalPath` (byte-for-byte as PB-008 validated it), a canonical
  `normalizedPath`, and a status.
- Statuses: `available`, `missing`, `unreadable`, `outside-root`, `unsupported`,
  `corrupt`, `encrypted`. Availability problems are visible entries, not
  errors; unsafe path text is rejected outright, mirroring PB-008's
  all-or-nothing intake rule.
- An `available` entry records size, SHA-256, and the detected format,
  verified against the bytes that were read (a `%PDF-` header, parseable JSON,
  no NUL bytes in text). A contradiction is recorded as `corrupt` — never
  silently accepted as the declared format — and an entry whose bytes were not
  read must not claim a size or hash at all.
- The builder never throws for validation or filesystem conditions: every
  issue comes back with its field path, like PB-008's structured intake
  result.

**Key decisions.**

- **The manifest never records the caller's absolute root.** `pathBase` is the
  literal `caller-input-bundle`, so the saved workspace stays portable.
- **`encrypted` is declared but never assigned by the builder.** Detecting it
  needs format parsing; a later stage extends the manifest instead of
  inventing a parallel vocabulary.
- **Follow-up fixes** (#18, #19, #20): document reads are bounded, with an
  oversize file recorded as `unreadable` rather than loaded; a failed
  descriptor close cannot escape the builder; and Windows-reserved and
  trailing dot/space names are rejected like any other unsafe path.

**Where.** `src/schemas/document-manifest.ts`,
`src/orchestration/document-manifest.ts`.

**Tests.** `tests/schemas/document-manifest.test.ts` (14),
`tests/orchestration/document-manifest.test.ts` (35).

## PB-010: stakeholder workspace (Olivia)

**What it does.** Initializes the durable task-scoped research workspace for a
stakeholder task from a PB-008-validated request and its PB-009 manifest: the
initial state later phases read, extend, and are audited against.
Initialization and integrity inspection only — no resume, no research
execution, no delegation.

**How it works.**

- Both inputs are re-validated on entry and must describe the same `taskId`.
  The manifest must also correspond exactly to the request's documents (same
  IDs, display names, and paths, in the same order) — a manifest from an
  earlier revision of the same task is rejected before anything is written,
  because it would otherwise become the workspace's permanent document
  baseline without matching the request beside it.
- Layout `stakeholder-research-1`: `inputs/` (the request stored
  byte-for-byte, the manifest, task-scoped site context),
  `coverage/field-lookup.json` (catalog identity snapshot for drift
  detection), `plan/` scaffolds, and empty `evidence/`, `research/`,
  `verification/`, and `output/` phase directories. `workspace.json` is
  written last, so an incomplete write never receives a ready marker.
- The task directory is `task-<sha256(taskId)>` — caller text is never a
  path — and every created file name is a literal from the layout.
- The directory is reserved with a non-recursive `mkdir` that refuses existing
  directories, files, and symlinks (including simultaneous initialization of
  the same task). Write failures leave the incomplete directory for
  inspection and return a structured error; nothing is ever overwritten, and
  no resume path exists yet.
- `inspectStakeholderWorkspace` mirrors the intake inspectors: required files
  present, the saved request re-validated against the loaded catalog, the
  catalog snapshot checked for drift, and task identity consistent across
  every saved artifact.
- Follow-ups: #16 pairs the manifest's canonical path to the request's
  documents; #17 keeps the inspectors from throwing on a stat race.

**Key decisions.**

- **All validation happens before any filesystem write.** An invalid request,
  a mismatched manifest, or an unusable root leaves the root directory
  untouched.
- **The two layouts never read each other.** `stakeholder-research-1` is
  deliberately incompatible with `research-engine-1` — enforced by the
  inspectors, not just documented — because this layout persists the manifest
  and the verification scaffold.

**Where.** `src/orchestration/stakeholder-workspace.ts` (shared
reserve-and-write mechanism in `src/orchestration/research-workspace.ts`).

**Tests.** `tests/workspace/stakeholder-workspace.test.ts` (26).

## PB-012 and PB-013: harness adapter (Kamal)

**What it does.** PB-012 defines the application-owned harness interface and
enforces the rule that DeepSeek Harness packages may only be imported inside
`src/harness/`. PB-013 finishes the adapter: it maps harness failures to typed
errors, adds the structured-output pipeline for subagent results, and records
when a time limit is exceeded.

**How it works.**

_Interface and boundary (PB-012)._ `src/harness/types.ts` defines the
`HarnessRuntime` interface — the only type the rest of the application programs
against. Its methods are `start()`, `configurePermissions()`, `registerTool()`,
`run()`, `launchSubagent()`, `callTool()`, and `close()`, with read-only
properties `info`, `workspaceRoot`, `tools`, and `denials`. Three typed error
classes cover the distinct failure modes: `HarnessRuntimeError` (start and run
failures, with a `kind` field carrying one of eight values including
`credential-missing`, `harness-unavailable`, and `subagent-failed`),
`DelegationError` (depth-limit violations), and `PermissionDeniedError` (tool
denials). `MockHarnessRuntime` in `src/harness/mock-runtime.ts` implements
`HarnessRuntime` without credentials; it is the credential-free runtime used for
demos and most orchestration tests; adapter tests drive `DeepSeekHarnessRuntime`
through a fake client. A `no-restricted-imports` rule in `eslint.config.js`
blocks any `@deepseek-ai/*` import outside `src/harness/`, enforced at lint time.

_Adapter implementation (PB-013)._ `DeepSeekHarnessRuntime` in
`src/harness/deepseek-adapter.ts` translates `HarnessRuntime` calls to the
installed SDK (0.1.5-rc.2). `start()` boots a headless process with `cwd` and
`processCwd` both set to `config.workspaceRoot`, so the harness process starts in
the task workspace (write confinement depends on the harness sandbox and was not
verified live). Error mapping is explicit: a credential pattern in the startup
message produces `credential-missing`; other startup failures produce
`harness-unavailable`; a failing session run in `launchSubagent` produces
`subagent-failed` and attaches the session ID. The harness package name and pinned
version (`@deepseek-ai/dsh`, `0.1.5-rc.2`) are exposed on `runtime.info` and
written into the `RunRecord.harness` field at `audit/audit-draft.json`; each
subagent's `sessionId` goes into `taskOutcomes` in the same record.
`clampElapsed` sets `UsageSnapshot.elapsedLimitExceeded` when `elapsedMs`
exceeds the delegation's `maxElapsedMs` limit; the flag is record-only (no throw,
no truncation). `parseStructured` strips at most one leading ` ```json ` or
` ``` ` code fence, then `JSON.parse` and `safeParse` against an optional Zod
schema supplied on `SubagentRequest.outputSchema`; it never throws, and any
failure populates `SubagentResult.structuredParseError` with the reason.

**Where.** `src/harness/types.ts` (interface and error classes),
`src/harness/deepseek-adapter.ts` (adapter, `clampElapsed`, `parseStructured`),
`src/harness/mock-runtime.ts` (credential-free implementation),
`src/harness/profile-config.ts` (pinned version constants),
`eslint.config.js` (import-boundary rule).

**Tests.** 40 tests across five files: `tests/harness/runtime-contract.test.ts`
(10 — 5 specs run against both `MockHarnessRuntime` and `DeepSeekHarnessRuntime`
via a fake client, showing both satisfy the same contract),
`tests/harness/adapter.test.ts`
(13 — `PrebreakToolRegistry`, `extractUsage`, `collectChildSessionIds`,
`composePrompt`, and core adapter behavior), `tests/harness/adapter-structured.test.ts`
(10 — fence-stripping, JSON parse failures, schema mismatches, no-schema path,
and the mock's schema-validation branch), `tests/harness/adapter-errors.test.ts`
(4 — error-kind mapping from `start()` and `run()`), and
`tests/harness/adapter-limits.test.ts` (3 — `clampElapsed` flag behavior).

**Known limitations.**

- Nothing was run against a live DeepSeek harness; no API key is used in tests.
- SDK 0.1.5-rc.2 has no per-run timeout, token cap, or tool list: `maxElapsedMs`
  is record-only, and `maxOutputTokens`/`toolAllowlist` are checked by the
  permission layer but not forwarded to the harness.
- Typed tools are registered and permission-checked application-side only;
  there is no SDK API on 0.1.5-rc.2 to wire them into a live session.
- `workspace-lead.ts` does not read `SubagentResult.structured` yet; it parses
  `finalText` itself with `ResearchPacketSchema`.

## PB-015: role permissions (Olivia)

**What it does.** Gives every agent role an explicit tool allowlist. Anything
unlisted is denied by default, recorded, and never executed. Enforcement is
application-owned code at the actual tool-execution boundary — not prompts or
documentation.

**How it works.**

- Three layers, all application-owned: policy validation
  (`parseRoleToolPolicies`), a default-deny decision engine
  (`PermissionPolicy.check`), and the execution boundary in both runtimes —
  `run()`/`launchSubagent()` are session gates (an unknown or policy-less
  role never starts a session; a child's allowlist may narrow, never exceed,
  its role policy), and `callTool()` re-checks permission immediately before
  a tool's `execute` runs, so a denied call never reaches the handler. The
  mock and the DeepSeek adapter share one controller, and one test suite
  proves identical behavior on both without credentials.
- Every check fails closed in order: `role-unknown`, `policy-missing`,
  `tool-unknown`, canonical-write refusal, `tool-not-allowlisted`,
  `read-only-role`, `delegation-not-permitted`. Every denial produces a
  structured record — timestamp, task, session, role, tool, mutability
  category, reason, outcome; never credentials, document contents, prompts,
  or tool arguments — kept in memory and mirrored to an injectable recorder
  (`audit/denials.jsonl`, parent directory created on first record). A
  failing recorder keeps the call denied and raises `recorder-unavailable`.
- Every tool carries a mutability class (`read-only`, `task-scoped-write`,
  `canonical-write`, `planning-write`, `control`, `administrative`);
  unclassified tools fail registration. Canonical-write tools are grantable
  to no role at all.

**Key decisions.**

- **Raw filesystem and shell tools (`write`, `edit`, `str_replace_editor`,
  `bash`) are granted to no role, the Lead included.** The harness sandbox is
  workspace-wide — it cannot distinguish an allowed write to `research/` from
  a forbidden write to `evidence/` — so every agent-facing write goes through
  typed, area-constrained tools instead: `write_research_packet`
  (`research/packets/`), `write_scout_findings` (`research/scouts/`),
  `write_verification_record` (`verification/`), plus read-only
  `inspect_workspace`. The writers validate their record schema before
  touching disk, accept only single safe filename segments, and never
  overwrite (`wx`).
- **"Specialist" and "Case Scout" are categories, not role IDs.** Concrete
  roles (`analyst`, `zoning-scout`, `document-scout`, `audit`,
  `verification`) map into categories via `ROLE_CATEGORY`; unknown roles
  receive no tools.
- **Audit is fully read-only**, enforced even against hand-built policy
  tables. Verification's only write is its own non-canonical assessment under
  `verification/`; its verdicts carry no adopted facts, and deterministic
  compilation owns anything downstream.
- **The role × tool matrix is pinned by table-driven tests**, so a policy
  edit that drifts from [the documented matrix](tool-permissions.md) fails
  CI. Delegation stays Lead-only at depth 1 alongside PB-017's guard.

**Where.** `src/harness/tool-permissions.ts`,
`src/harness/denial-recorder.ts`, `src/harness/types.ts`, the adapters,
`src/tools/`, and the `scout-findings`/`verification` schemas.

**Tests.** `tests/harness/tool-permissions.test.ts` (19),
`tests/harness/tool-authorization.test.ts` (29, run identically against the
mock and the live adapter with a fake client),
`tests/tools/typed-writers.test.ts` (30),
`tests/schemas/verification-records.test.ts` (11).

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

### PB-019: research-result assembly and export

**What it does.** Builds the engine's `ResearchOutput` from prepared findings
and PB-011 coverage, using the PB-004 finding/output schemas and PB-005
catalog. The response contains findings, their sources, attempted and
remaining field IDs, and supporting artifact paths. Prebreak still owns
final dossier assembly and publication.

**How it works.**

- `buildResearchResult(request, coverage, prepared)` is a pure builder. Task
  IDs must agree, and coverage must match the request's selected fields and
  catalog metadata. Every completed field needs a finding with the same
  status; unfinished fields cannot carry exported findings.
- PB-011's mapping determines the public field lists: completed fields go
  into `attemptedFieldIds`, and all others go into `remainingFieldIds`.
  A finished outcome can be a conflict or limitation such as
  `requires-document`; completion does not require a single factual value.
- Existing output validation checks value kinds and source references. The
  builder also rejects duplicate patch IDs, inconsistent reuse of source
  IDs, and conflicts whose overall citations omit a candidate's sources.
- `saveResearchResult` reads the saved workspace and current coverage,
  checks that supporting artifacts are readable, and publishes
  `output/research-result-<sha256>.json`. The internal envelope records the
  task, request hash, coverage snapshot, and public output.
  `readResearchResult` validates the hash and saved coverage, so an earlier
  export remains readable after current coverage advances.

**Key decisions.** Findings and the summary are explicitly supplied by the
caller. The exporter validates consistency; it does not conduct research or
independently verify claims. Identical saves reuse the same artifact, while
changed results preserve earlier exports under different names.

**Where.** `src/output/research-result.ts`; API and examples in
[research-result-export.md](research-result-export.md).

**Tests.** `tests/output/research-result.test.ts` (19): complete and partial
fixtures, empty progress, conflicts, task/scope/coverage mismatches, citation
failures, and immutable save/reload with the original inputs preserved.

### PB-020: document text extraction and provenance

**What it does.** Extracts text from supplied PDF, plain-text, Markdown, CSV,
and JSON documents while preserving the PB-009 document identity, original
byte hash, and page or line location. The extracted text is a separate
derived artifact; originals and the intake manifest are unchanged.

**How it works.**

- `extractDocument` reuses PB-009's bounded `readReferencedDocument` reader.
  It compares the bytes' SHA-256 and size with the saved manifest before
  parsing that same buffer. Changed bytes produce `source-changed` with no
  extracted text; a new document version needs a new intake baseline.
- Strict UTF-8 decoding produces physical-line segments for text formats;
  JSON must also parse. PDF.js (`pdfjs-dist@6.4.299`) runs in a terminable
  worker and produces text segments by page. Each segment has a stable ID
  based on the document identity, original hash, method/version, and location.
- Results retain the baseline entry, observed hash, parser version, whether
  parsing was attempted, segments, and explicit outcomes. Missing,
  unreadable, unsupported, corrupt, encrypted, empty, changed, and
  limit-exceeded documents stay visible. Textless PDF pages with recognized
  raster-image operators are flagged `ocr-needed` for the later PB-023 stage.
- `extractWorkspaceDocuments` validates the task and saves
  `research/extractions/extraction-<sha256>.json`, bound to the saved manifest.
  `readDocumentExtractions` verifies the artifact's hash, task, and baseline.

**Key decisions.** Default bounds are 64 MiB per input, 100 PDF pages,
1,000,000 characters, 10,000 segments, and a 10-second PDF deadline, with at
most 100 documents per workspace invocation. Exceeding a bound is explicit;
truncated output is not labelled successful. PDF text ordering follows the
parser, and CSV/JSON extraction does not interpret fields as property facts.
PB-020 does not perform OCR or support Office/CAD files. PDF worker heap
limits do not fully bound native/image memory; parsing still requires an OS
sandbox. Extracted text requires later interpretation and verification.

**Where.** `src/documents/extraction.ts`, `src/documents/pdf-worker.mjs`,
and the shared reader in `src/orchestration/document-manifest.ts`; details in
[document-extraction.md](document-extraction.md).

**Tests.** `tests/documents/extraction.test.ts` (15): supported text formats,
synthetic text/blank/image/password-required PDFs, corrupt and changed files,
path containment, bounds, and persistence. The fixtures do not substitute
for the sponsor's missing example PDF. PB-009's existing configurable read
limit is preserved; the extraction phase applies its own ceiling.

### PB-021: evidence persistence and output preparation

**What it does.** Saves and reloads task-scoped proposed facts, sources,
evidence items, conflicts, specialist assignments, and Research Packets.
It preserves their provenance and limitations and provides an explicit
conversion step into PB-019-compatible prepared results.

**How it works.**

- `appendEvidence` validates the batch, indexes nested packet/evidence
  records, and merges by ID. Identical records collapse; different content
  under the same ID rejects the append. Facts must cite known sources,
  evidence must concern requested fields, conflicts must reference evidence
  on the same field, and packets must match registered assignments.
- An exclusive writer lock protects each append. Transactions are published
  under `evidence/store-1/transactions/<sequence>-<sha256>.json`, recording
  the request hash, batch hash, and previous transaction hash. Exact repeated
  batches return their earlier transaction instead of duplicating state.
  `readEvidenceStore` checks and replays the committed history; incomplete
  temporary files are ignored.
- `prepareEvidenceOutput` requires caller-supplied findings, selected
  evidence/packet IDs, typed value mappings, and a rationale. Public source
  metadata is supplied separately, so internal authority classification does
  not silently become a source type or `primary` flag. Recorded conflicts
  must retain their evidence and competing values; limitations need a packet
  with the corresponding resolution status.
- Preparation saves `evidence/prepared-<sha256>.json` with the decisions,
  patch, and evidence-state hash. It returns patches and supporting paths;
  the caller supplies the summary and updates coverage before PB-019 export.

**Key decisions.** Stored proposals and schema-valid findings are not
independently verified facts. The store does not choose conflict winners or
schedule research/resume work. Evidence, coverage, and export remain separate
operations owned by the caller. A stale evidence-writer lock requires
inspection rather than automatic reclamation. Initial limits are 10,000
transactions and 16 MiB per transaction, with full replay on reads.

**Where.** `src/evidence/store.ts`, `src/evidence/prepare-output.ts`, and
the existing evidence/Research Packet schemas; details in
[evidence-store.md](evidence-store.md).

**Tests.** `tests/evidence/store.test.ts` (27): record contracts, replay and
retries, identity collisions, reference/task checks, conflict preservation,
interrupted writes and locks, altered artifacts, missing public metadata,
and explicit finding conversion.

**Shared storage and demonstration.** All three features use
`src/orchestration/task-artifacts.ts` to validate the saved task, bound
artifact reads/writes, and publish complete immutable JSON files without
replacement. `tests/workspace/task-artifacts.test.ts` adds 3 tests, bringing
the total for these features and their shared helper to 64.
`scripts/demo-integrated-artifacts.mjs` connects extraction, evidence,
explicit preparation, coverage, export, and reload using synthetic inputs.
It checks that both conflicting zoning values survive and that the original
document and manifest remain unchanged. The demonstration makes the caller's
handoffs explicit; connecting the Lead's accepted packets to evidence and
export is still separate integration work. Non-text value encodings and
controls/authority-search shapes were provisional when this was written and
are now finalized by [ADR 0001](adr/0001-output-contract.md) (PB-042);
prior-finding handling (Q7) remains provisional.

## PB-022 – PB-024: dispatch, OCR, subject location (Olivia)

**What it does.** Phase 3 turns confirmed documents into per-subject research
inputs: conditional document safety and dispatch (PB-022), OCR only where
extraction proved insufficient (PB-023), and subject-location normalization
with jurisdiction resolution (PB-024).

**How it works.**

- **PB-022 dispatch** (`src/documents/dispatch.ts`): `planDocumentWork` is a
  pure planner that returns one explicit decision per manifest entry. Work is
  created only for entries PB-009 confirmed `available` — every other status
  becomes a `no-work` decision carrying PB-009's own status and reason, so
  `missing`, `unreadable`, `outside-root`, `unsupported`, `corrupt`, and
  `encrypted` files never create extraction, OCR, or document-agent work. A
  zero-byte confirmed file is refused as `empty-file`. The plan publishes as
  an artifact that is read back only through a verified reader (content hash,
  task binding, and saved-manifest binding all checked), and re-running the
  stage detects repeats instead of duplicating work.
- **PB-023 OCR** (`src/documents/ocr.ts`): OCR work exists only when three
  confirmations line up — dispatch ran (the stage verifies the published
  dispatch artifact and refuses the whole invocation otherwise), PB-020
  classified the verified bytes `ocr-needed`, and the file is still present
  with those same bytes (re-verified by hash and size before any engine
  call). Only the flagged pages are submitted; digital-text pages keep their
  extracted text and are never re-OCR'd. Everything else is a structured
  `unavailable` or `source-changed` outcome that never reaches an engine.
- **PB-024 subject location** (`src/orchestration/subject-location.ts`):
  normalizes the saved PB-008 request subject (address-shape normalization,
  deterministic "City of"/"Town of" stripping), resolves jurisdictions
  through an injectable `JurisdictionResolver` adapter, and persists only
  through PB-021's evidence store. `retrievedOn` is required and hashed into
  source identities, so identical inputs and options reproduce identical
  bytes; the stage refuses to default it to the wall clock.

**Key decisions.**

- **Safety is inherited, never re-decided.** Dispatch trusts only
  PB-009-confirmed entries; OCR re-verifies bytes before any engine call;
  subject location never writes evidence directly.
- **Every artifact is read back through a verified reader** (content hash,
  task binding, saved-input binding), and `repeated` detection makes
  re-running stages idempotent rather than duplicating artifacts.

**Where.** `src/documents/dispatch.ts`, `src/documents/ocr.ts`,
`src/orchestration/subject-location.ts`.

**Tests.** `tests/documents/dispatch.test.ts` (8), `tests/documents/ocr.test.ts`
(9), `tests/orchestration/subject-location.test.ts` (17).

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
