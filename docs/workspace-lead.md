# PB-016: Workspace Lead

> **Status: implemented as a skeleton with a demonstration specialist.** The
> agreed decisions are recorded at the end of this document.
>
> Code: `src/orchestration/lead-state.ts` (load), `lead-plan.ts` (plan),
> `lead-step.ts` (one step), and the `LeadPlan` schema in
> `src/schemas/workspace-lead.ts`.

The Workspace Lead is the persistent supervisor of one research task. Each
call loads the task's workspace from disk, plans or revises the work for the
requested fields, delegates at most one bounded step to a specialist, validates
what comes back, and saves everything before returning. It keeps no state in
memory between calls.

It builds on:

| Ticket     | Provides                                                                           |
| ---------- | ---------------------------------------------------------------------------------- |
| PB-010     | The `stakeholder-research-1` workspace and `inspectStakeholderWorkspace`           |
| PB-011     | `coverage/field-coverage.json` and its state transitions                           |
| PB-014     | `BudgetController`: `startRound()`, `remaining()`, `exhaustion` limitation records |
| PB-012/013 | `HarnessRuntime`: `start`, `launchSubagent` (depth 1), `close`                     |

## Scope

In scope: load state, build an initial plan, run one delegate-validate-revise
step per call, persist plan changes and packets, and a mocked loop that
completes.

Out of scope:

- **Real research.** The specialist in this ticket is a demonstration; prompts
  and tools for real research are later tickets.
- **The evidence ledger.** The Lead never writes `evidence/`. Accepted packets
  are proposals; the Evidence Merger adopts them later.
- **Output compilation.** Nothing here produces sponsor output, so internal
  coverage states cannot leak into finding statuses.
- **Retrying failed fields (PB-018).** `completed` and `remaining` are final
  within a run, as PB-011 defines; [retry and resume](retry-resume.md)
  reopens one failed field at a time.

The Lead's planning and revision are **deterministic code, not model calls.**
Only specialists use the model. Tests stay credential-free and reproducible,
and making the Lead model-driven later changes only the decision functions,
not the files below.

## Files

The Lead reads PB-010's files and PB-011's coverage, and owns three things:

| Path                                     | Owner  | Content                                                                     |
| ---------------------------------------- | ------ | --------------------------------------------------------------------------- |
| `plan/lead-plan.json`                    | Lead   | The current plan, its revision number, and a history of every revision      |
| `research/packets/<hash>-<attempt>.json` | Lead   | Each accepted Research Packet, one file per attempt                         |
| `plan/open-questions.json`               | Shared | The Lead appends packets' open questions to PB-010's scaffold               |
| `coverage/field-coverage.json`           | PB-011 | Changed only through `transitionField`, then saved with `saveFieldCoverage` |

Packet file names use `sha256(fieldId)`, never the field ID itself, following
PB-010's rule that caller text is never a path. Every write is atomic (temp
file and rename), as elsewhere in the repo.

`plan/lead-plan.json` (schema: `LeadPlan` in `src/schemas/workspace-lead.ts`):

```ts
{
  leadPlanVersion: 1,
  taskId: string,
  revision: number,              // 1 for the initial plan
  jurisdictions: string[],       // from the request subject; ['unresolved'] if none
  availableDocumentIds: string[],
  unavailableDocuments: Array<{ documentId: string, status: string }>,
  maxAttemptsPerField: number,   // 2 by default
  round: number,                 // research round in progress; 0 before the first
  limits: BudgetLimits,          // the run's limits, so every call uses the same ones
  budget: BudgetResumeState,     // BudgetController.resumeState(): totals + any exhaustion
  steps: Array<{
    fieldId: string,
    role: 'zoning-scout' | 'document-scout' | 'analyst',
    attempts: number,
    status: 'planned' | 'delegated' | 'done' | 'dropped',
    existingFindingStatus?: string,
    note?: string,               // why it was routed, retried, or dropped
  }>,
  history: Array<{ revision: number, at: string, reason: string, changes: string[] }>,
}
```

## One call: `runLeadStep(workspacePath, runtime, options)`

1. **Load.** Run `inspectStakeholderWorkspace`; stop with a structured error
   if the workspace is invalid. Read the request, the document manifest,
   coverage (initialize it with PB-011's `initializeFieldCoverage` if absent),
   and `lead-plan.json` if it exists.
2. **Plan.** With no plan yet, build revision 1: one step per requested field,
   in request order, routed by catalog domain (below). The plan records which
   documents the manifest marks available, so specialists are pointed only at
   readable ones.
3. **Budget.** Rebuild the controller from the plan's saved state with
   `new BudgetController(limits, { resumeFrom })`. PB-014 defines a research
   round as one pass over the work, not one delegation, so the Lead calls
   `startRound()` when a pass begins: on the first step, and when every step
   of the current pass is finished but some fields still need a retry. With
   the default attempt limit of 2, a run needs at most 2 rounds, within
   PB-014's default of 3. If the budget is exhausted, record the limitation,
   move unfinished fields to
   `remaining` with `markUnfinishedRemaining`, save, and stop. Incomplete
   research is never reported as complete.
4. **Delegate.** Take the next `planned` step, move its field
   `pending → assigned`, and launch one specialist at depth 1 through
   `HarnessRuntime`.
5. **Validate.** Parse the reply with `parseResearchPacket`. The packet must
   be for the field that was delegated. A valid packet is written to
   `research/packets/` and the field moves `assigned → attempted`. An invalid
   one is recorded in the plan history, the field goes back to `pending`, and
   nothing is adopted.
6. **Revise.** Apply the rules below to the new packet, the open questions,
   and the coverage counts. Bump the revision and record why.
7. **Save.** Coverage, plan, and open questions, then return a summary:
   revision, field counts by state, budget remaining, and whether more steps
   remain.

Calling `runLeadStep` repeatedly is the loop. A second call picks up exactly
where the first stopped because everything it needs is on disk.

### Behavior details

- **The caller starts the runtime** and may reuse it across calls; the Lead
  only calls `launchSubagent`.
- **Each call returns one outcome:** `accepted`, `rejected`,
  `delegation-failed`, `finished`, or `budget-exhausted`, with counts of
  fields per coverage state and the budget remaining. `done` is true only for
  `finished` and `budget-exhausted`: the stopping call is the one that moves
  unfinished fields to `remaining`, so keep calling until `done`.
- **Delegation is checkpointed.** The step is saved as `delegated`, with its
  attempt counted, before the specialist runs. If a call dies mid-delegation,
  the next call recovers the step (back to `planned`, the field back to
  `pending`) and records that in the plan history.
- **A reply that crosses a budget limit is still judged.** The work was
  already done, so its packet is validated and kept if acceptable; then the
  run stops.
- **The demonstration specialist gets only the `read` tool.** Real research
  tools come with the specialist tickets.
- **A stale lock** (`plan/lead.lock`) is left only by a crashed call. The
  error message says so; remove it once no call is running.

### Routing (initial plan)

| Catalog domains                                                     | Role             |
| ------------------------------------------------------------------- | ---------------- |
| `jurisdiction`, `land_use`, `standards`, `physical`                 | `zoning-scout`   |
| `parcel`, `ownership`, `assessment`, `transfer`, `title`, `history` | `document-scout` |
| `services`                                                          | `analyst`        |

### Revision rules

| Packet `resolutionStatus`                               | What the Lead does                                                                                          |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `evidenced`, `derived`, `conflicting`, `not-applicable` | Field `attempted → completed` with that status; step `done`                                                 |
| `requires-document`                                     | `completed` with `requires-document`; its open questions are appended                                       |
| `not-found`, `unavailable`                              | Retry once with another role (`attempted → assigned`); after the last attempt, `completed` with that status |
| `not-researched`, or an invalid packet                  | Retry up to the attempt limit, then the step is `dropped` and the field stays unfinished                    |

The attempt limit defaults to 2 per field. Unfinished fields become
`remaining` only when the run stops (budget exhausted or every step done or
dropped).

## Verification

| PB-016 checklist item                                   | Where it is tested                                                                                                                                                                           |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Load task and workspace state                           | `tests/orchestration/lead-state.test.ts`                                                                                                                                                     |
| Create an initial plan from requested fields and inputs | `tests/orchestration/lead-plan.test.ts`                                                                                                                                                      |
| Launch a specialist and validate its Research Packet    | `tests/orchestration/lead-step.test.ts`: non-JSON, invalid, and wrong-field replies are rejected and never written                                                                           |
| Inspect evidence, open questions, and progress; revise  | `tests/orchestration/lead-step.test.ts`: retries, open questions, not-researched, recovery                                                                                                   |
| **A minimal mocked research loop completes**            | `tests/orchestration/lead-loop.test.ts`: five fields with mixed results run until `done`; three end `completed`, two `remaining`                                                             |
| **Plan changes and agent results persist across calls** | Every Lead test uses a fresh runtime per call and reads only from disk; `lead-loop.test.ts` checks the full revision history and all six accepted packets, and that the run is deterministic |

The tests use a scripted `HarnessRuntime` in `tests/helpers/lead-fixtures.ts`,
so the shared `MockHarnessRuntime` (which always echoes) is left unchanged.

## Decisions

Agreed on 2026-10-17.

1. **Jurisdictions on a task.** `ResearchTask.jurisdictions` needs at least one
   entry, but a sponsor request's `jurisdiction`, `county`, and `state` can all
   be null. The Lead uses whichever are present. If none are, it uses the
   literal `unresolved`, meaning "no jurisdiction known yet", never a real
   place.
2. **Budget across calls.** `BudgetController` kept usage only in memory.
   PB-014 gains a `resumeFrom` option and a `resumeState()` method (its own
   PR, for Jin to review), and the Lead saves and restores its budget with
   them. An exhausted run stays exhausted across calls.
3. **Existing findings (PB-011's provisional Q7).** Fields with an existing
   finding are researched like any other field, and `existingFindingStatus`
   is kept as a note on the step until the sponsor answers.
4. **The old skeleton.** `runWorkspaceLeadSkeleton` stays for the older
   workspace format; the new Lead is added beside it.
5. **One writer.** PB-011 assumes one writer per workspace. The Lead creates
   `plan/lead.lock` exclusively at the start of a call and removes it at the
   end, so two simultaneous calls cannot interleave.
