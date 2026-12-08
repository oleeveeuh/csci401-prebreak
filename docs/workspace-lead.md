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

| Path                                       | Owner  | Content                                                                                                     |
| ------------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------- |
| `plan/lead-plan.json`                      | Lead   | The current plan, its revision number, and a history of every revision                                      |
| `research/packets/<hash>-<attempt>.json`   | Lead   | Each accepted Research Packet, one file per attempt                                                         |
| `plan/open-questions.json`                 | Shared | The Lead appends packets' open questions to PB-010's scaffold                                               |
| `coverage/field-coverage.json`             | PB-011 | Changed only through `transitionField`, then saved with `saveFieldCoverage`                                 |
| `research/refused-fetches.json`            | Lead   | PB-076: every refused fetch — URL, reason, HTTP status, launch — appended by the tools' refusal sink        |
| `research/lead-follow-up-attempt-<n>.json` | Lead   | PB-076: the follow-up pass's attempt marker (the main drive's `research/lead-attempt.json` stays exclusive) |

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
5. **Validate.** Read the reply's JSON (`parsePacketReply`: the whole text,
   else a ` ```json ` fence, else the first `{` to the last `}`, so
   prose around the object is fine), stamp the Lead's bookkeeping fields
   onto it (`stampLeadPacket`, below), and check the result with
   `parseResearchPacket`. A reply that names a different field is refused,
   never re-labelled. A valid packet is written to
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
  error message says so; remove it once no call is running. A lock left on
  this machine by a process that no longer exists is reclaimed
  automatically. Reclaiming is serialized by `plan/lead.lock.reclaim`
  (exclusive create): a call replaces the lock only while holding it, and
  only if the lock still holds the stale content it inspected, so two calls
  that found the same stale lock cannot both run (code review fix). A crash
  in the instant between creating and removing that file leaves it behind;
  the error names it, and it is removed by hand like a stale lock. A release
  removes the lock only while it is still the call's own.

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

## The research command: `npm run lead:run` (PB-066, PB-069)

> The lead scripts (`lead:run`, `lead:supply`, `lead:follow-up`) run the
> compiled `dist/`, and refuse before doing anything when `dist/` is missing
> or older than any file under `src/` (`scripts/dist-freshness.mjs`): run
> `corepack pnpm build` first. With `--request`, every check that can refuse
> a live run (the authorization parses and is dated today, the key is set)
> runs before the workspace is created, so a refused run leaves nothing
> behind.
>
> Code: `scripts/run-lead-research.mjs` (arguments, key, authorization file,
> attempt marker, receipt, Ctrl+C), `src/orchestration/lead-command.ts` (the
> wiring, and PB-074's workspace-from-a-request-file creation), `lead-run.ts`
> (the loop driver), `lead-dispatch.ts` (one launch per field),
> `lead-launch-limits.ts` (every per-launch number and the cost
> arithmetic), `lead-run-budget.ts` (the one run budget), and
> `model-call-observer.ts` (`observeLeadToolLoop`, PB-074's per-turn and
> per-tool-call trace events).

As merged in PB-066 the command could not send a request: launches carried
two of the six loop bounds, no tool was registered, and the runtime was
built with the adapter's one-request default. PB-069 wired it. On December 6 (PB-068) it made
fourteen paid runs on the Sanger site request; the results and costs are in
`docs/d7/Backlog_Known_Issues_Roadmap.md` §3a.

```
npm run build
npm run lead:run -- <workspace> --bundle <dir> --dry-run [--authorization <file>]
npm run lead:run -- <workspace> --bundle <dir> --authorization <file> \
  [--decided-on YYYY-MM-DD] [--elapsed-minutes N]
```

### Starting from a request file (PB-074)

`--request <file>` creates the workspace from a PB-008 research request, so
a run can begin without a hand-built workspace:

```
npm run lead:run -- <workspace-root> --request <file> [--bundle <dir>] \
  --dry-run [--authorization <file>]
npm run lead:run -- <workspace-root> --request <file> [--bundle <dir>] \
  --authorization <file> [--decided-on YYYY-MM-DD] [--elapsed-minutes N]
```

The positional argument is then the **root** the workspace directory is
created under (`<root>/task-<sha256(taskId)>`); the root must exist. The
request's documents resolve against `--bundle`, which defaults to the
request file's own directory and may be omitted when the request lists
none. The created workspace is the PB-010 stakeholder format, adopted by
the Lead untouched (the evaluation runner advances coverage in its own
workspaces, which this command refuses to double-drive). Creation is
all-or-nothing: every validation runs before any write, and a workspace
that already exists is refused — never overwritten, never resumed. After
creation the command behaves exactly as it does for a hand-built workspace.

A Sanger site request with no documents lives on its own in
`examples/lead/sanger-site-no-documents/` — deliberately outside the
evaluation case's `requests/` folder, which the evaluation runner loads in
full.

### Tracing (optional, PB-074)

With `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` (and optionally
`LANGFUSE_BASE_URL`) set — in the environment or the gitignored `.env` — a
live run exports one `lead-run` trace per run (see `docs/diagnostics.md`):
every launch, every turn of every launch, every tool call with its
permission outcome, every support review, and the checkpoints. Absolute
paths never enter the export; a dry run sends nothing and exports nothing;
with no keys configured the run behaves exactly as it does without tracing.
`LANGFUSE_CAPTURE_CONTENT=true` additionally exports each support review's
prompt and reply (path-redacted and bounded); launch turns stay
metadata-only.

### The authorization

`{ ceilingUsd, maxRequests, authorizedBy, date, model? }` pays for ONE drive
of one workspace:

| Field          | What it bounds                                                                                                                                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ceilingUsd`   | Everything the run spends: every turn of every launch and every support review, measured, on one budget. Also the runtime's and the reviewer's own reservation caps. At most $5 (the adapter's maximum; above it the run is refused, not lowered). |
| `maxRequests`  | Model requests for the whole run: every turn of every launch and every review (not launches). At most 240 (PB-072, raised from 160). It also sets the research-round cap (at most 64).                                                             |
| `authorizedBy` | Recorded in the attempt marker and the receipt.                                                                                                                                                                                                    |
| `date`         | Must be the run date (Pacific calendar, or `--decided-on`).                                                                                                                                                                                        |
| `model`        | Optional; `claude-sonnet-5-5` when omitted. The cost arithmetic is priced on it.                                                                                                                                                                   |

`--elapsed-minutes` (default 90, `LEAD_DEFAULT_ELAPSED_MINUTES`) is the run's
time budget: the model request time of every launch and review. At about 3
turns of 10 to 30 s per launch, 22 to 44 launches take 11 to 66 minutes, so
the old default of 30 stopped a full run part-way.

### Per launch

Every launch carries all six loop bounds (`LEAD_LAUNCH`), each lowered to
what the run has left:

| Bound             | Value        | Why                                                                                                          |
| ----------------- | ------------ | ------------------------------------------------------------------------------------------------------------ |
| `maxRequests`     | 7 turns      | search, fetch, several windows of the saved page, and the reply (was 5; paid runs' ordinance scouts ran out) |
| `maxToolCalls`    | 12           | a turn may ask for several tools at once                                                                     |
| `maxOutputTokens` | 4,096 / turn | a packet with two cited facts is about 1,000 tokens; effort is low                                           |
| `maxTotalTokens`  | 210,000      | 7 × (about 25,000 input tokens at the 49,152-byte cap + 4,096 output)                                        |
| `maxTotalCostUsd` | $0.50        | a measured-cost stop; lowered to the run's remaining ceiling less the review holdback                        |
| `maxElapsedMs`    | 300 s        | the adapter's maximum; lowered to the run's remaining time less the review holdback                          |

Every turn's input (system prompt, tool definitions, and the whole
conversation) stays under 49,152 bytes. What one turn, one launch, and one
review can reserve with Sonnet 5.5: $0.241664, $1.691648 (7 turns), and
$0.155648. A reservation is checked against the run's remaining ceiling
before it is sent, so a run never spends past `ceilingUsd`.

### One budget

The Lead's plan-backed budget, the Claude runtime, and the support reviewer
draw on one allowance (`LeadRunBudget`). The runtime and the reviewer record
each turn into it — that record is the one place a turn is counted — and the
Lead step does not count a launch again (it adds only the time between turns
spent running tools). The totals live in the plan (the final review's
included, saved after it runs; see "Verification and the reviewer"), the
request counters in
`research/lead-run-ledger.json`; a resumed drive continues both, and its
authorization bounds the totals so far, not only the new spending.

The research phase keeps back room for the final review: one request per
requested field (at most a quarter of `maxRequests`), $0.073728 each, and 15
s of time each (at most a quarter of the run's time;
`REVIEW_HOLDBACK_ELAPSED_MS`). Each launch's time bound is the run's
remaining time less that holdback, and no launch starts once only the
holdback is left, so the review is never starved of time.

**The ceiling counts measured cost (PB-072).** Every request is still
reserved before it is sent, and refused (`RunBudgetRefusal`) when its
reservation does not fit what is left. Once the provider reports usage, the
runtime and the reviewer count the request at its measured cost in place of
its reservation; a request with no reported usage keeps its reservation.
Before, the runtime's own total only ever grew by reservations, so $5 paid
for about 18 three-turn launches whatever they actually cost.

**Decision (PB-072): $5 and 160 requests** (raised to 240 requests in
PB-068, after the paid runs' launches needed more turns) for a research run of all 22
Sanger site fields (`LEAD_RUN_CEILING` in `lead-launch-limits.ts`, which also
sets the adapter's maxima):

- Launches: 22 fields, up to two attempts each, so 22 to 44.
- Requests: about 3 turns a launch, so 66 for one launch per field or 132 if
  every field needs its second, plus 22 reviews: 88 typical, 154 at most.
- Dollars: a launch is expected to cost $0.02 to $0.05 and a review about a
  cent, so about $0.70 to $2.40 measured, against $5. The 22 reviews keep
  back $1.62, leaving $3.38 for research. A launch still needs its own
  reservation (at most $0.88) to fit what is left.
- Counted by reservations at every per-launch cap, the 44 launches and 22
  reviews would be $42.17.

The dry run prints the reservation bound and what the ceiling allows: how
many launches fit at the estimated $0.05 and 3 requests per launch
(`ESTIMATED_LAUNCH`, an estimate until a paid run measures it), by the
ceiling and by the request cap, and whether every planned launch does. For
the 22-field request under $5 and 160 requests: 50 by the ceiling, 46 by the
request cap, so all 44 fit; at the old 100-request cap only 26 would.

**Raised to 240 requests (December 6, 2026).** Paid full runs research more
than three turns a launch: the fifth Sanger run made 145 requests and
stopped on the request cap at $2.50 of its $5 ceiling, with fields still
unresearched. At 240 the $5 ceiling, not the request count, ends a run.

### What the agent is told, and what the Lead stamps

The task text (`realAgentTask` in `src/orchestration/lead-dispatch.ts`)
carries, in order:

- the task id and the field (with its catalog label);
- a **subject block** from the request: APN, related APNs (a subject's
  `relatedApns` or `assemblageApns`, when the request carries them),
  address, coordinates, county and state, the jurisdiction the request
  names, the objective, the development intent, and the request's notes
  (the Sanger requests name the four-parcel assemblage there). It is marked
  as data, not instructions, and every part is clipped (`SUBJECT_BOUNDS`:
  200 characters a value, 300 for objective and intent, 4 notes of 400, 20
  related APNs);
- **earlier findings as leads**: other fields' evidenced or derived values
  from this run, with the URL each came from (at most 2,000 characters), so
  a setback scout knows the zone and a flood scout the parcel. They are
  leads, not evidence: the agent cites its own source;
- the plan's jurisdictions;
- the **documents supplied with the request** (below): how to read and cite
  them, and one `request-document:` line per document (at most 4) with its
  stored path, source record, and locator prefix. With no readable
  documents, the agent is told to find and fetch public sources first;
- "research first, then reply with the JSON": a paid run lost six fields to
  launches that answered in one turn with no tool call;
- a **reply template** holding only what the model fills —
  `resolutionStatus`, `value`, `proposedFacts`, `sources`,
  `authoritiesSearched`, `openQuestions`, `limitations`, and `conflicts`
  for a conflicting field — with the status rules and one example item per
  list. `not-researched` is only for missing or failed tools;
- the **value-format rules** (`valueFormatInstructions` in
  `src/orchestration/lead-value-format.ts`): the general rules plus the
  field's own, and the value kind's rule: a setback or height copied with
  its unit as the ordinance writes it ("(35) feet"), a map-service value as
  the attribute value alone, a list as a JSON array written as one string,
  and caveats in `limitations.inputLimitations`, never in the value;
- the citing rules for a fetched page (`CITATION_INSTRUCTIONS`): the
  source's `sourceId`, which the Lead expands to the captured record.

**Lead-stamped fields** (`LEAD_STAMPED_FIELDS`). The model does not write
these; whatever a reply writes for them is replaced before validation:

| Field           | Stamped value                                                                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packetVersion` | `1`                                                                                                                                                                    |
| `packetId`      | `lead:<field>:attempt-<n>` (`leadPacketId`), so a retry never reuses an earlier attempt's id                                                                           |
| `task`          | the field's assignment, identical on every attempt: `packetTaskId`, the field, the plan's jurisdictions, the role its domain routes to, and the intake manifest's date |
| `catalogRowId`  | the delegated field (a reply naming another field is refused)                                                                                                          |
| `usage`         | the `{ toolCalls: 0, elapsedMs: 0 }` placeholder: packet identity never varies with the wall clock; measured usage is on the run (ledger, events, checkpoints)         |
| `producedAt`    | the Lead's date                                                                                                                                                        |

An open question without `raisedAt`, or a conflict without `recordedAt`,
gets the Lead's date. The Lead also builds `supportingPassages` from the
proposed facts (a paid run failed on one mistyped copy of a locator) and
replaces a bare `sourceId` of a page the run captured with that page's
source record. Everything else is the model's, and `research-packet.ts` is
still the strict check on the stamped packet.

The first turn (system prompt, task, and the three tool definitions) is
about 11.6 KB for the Sanger site request with its zoning-ordinance PDF,
and at most about 18.1 KB for a request that fills every bound
(`tests/orchestration/lead-agent-task.test.ts` measures both). The rest of
the 49,152-byte cap, less `TURN_OVERHEAD_BYTES` per turn, is the launch's
reply allowance. The dry run sizes the same first turn, including the
request documents the run will register.

**Documents supplied with the request.** They live in the input bundle,
outside the workspace `read` is confined to, and a PDF is readable by page
only as a captured copy. So `prepareLeadRun` registers every available
request document in the captured manifest (`registerRequestDocuments`,
through PB-076's `addSuppliedSource`) as a copy whose record says
`supplied: { how: "supplied with the request", by: "the research
request" }`. Its URL is the reference's own `url` when the request gives an
http(s) one, otherwise `urn:prebreak:request-document:<id>` (it was never
fetched). The bytes are checked against the intake manifest's sha256 first:
a document that changed since intake is skipped, never registered under the
request's name (`prepared.requestDocuments` lists what was registered and
skipped). Registration is idempotent. The agent then reads the copy with
`read` (a PDF by `page` or `find`) and cites it exactly like a fetched page,
so claim verification confirms it the same way. These copies are not
"supplied by hand": receipts, results, the follow-up pass, and the
evaluation record (`suppliedWithRequest`) keep the two apart.

### Tools, capture, and citing

The command registers `read`, `web_search`, and `web_fetch` on the runtime,
with the PB-064 capture store for the task's workspace as their sink. A
fetched page is saved under `research/captured/` before the agent sees any of
it. A search results page is saved apart, under `research/captured-search/`
(with its own `manifest.json`, `captured-search-pages-1`): it is never cited
or extracted, so it does not spend the run's citable-source cap (100 less the
intake documents, extraction's bound) and has its own cap of 200 pages. When
a cap is reached, the tool call fails with the reason, which the agent is
shown (`ModelFacingToolError`), instead of a bare "execution failed". `read` and `web_fetch` reply with one window of the text at a time, an
HTML page as its readable text rather than its markup, numbered as
extraction numbers it (see [tool-permissions.md](tool-permissions.md)); the `web_fetch` reply names the
saved copy and how to cite it, and the task text tells the agent the form:
the source record copied unchanged, `locatorPrefix` + `line:<n>`, and a
passage copied from that one line. For a PDF the locator is the page alone
(`page:<n>`), and the passage may run across consecutive lines of that page,
since verification compares it with the page's whole text, whitespace
normalized; a table row such as Table 2-3's "1 DU/based upon zone
designation" breaks across lines. A source captured in a round is extracted
before that round's claims are verified.

A PDF is extracted as soon as `web_fetch` captures it (PB-071,
`src/documents/captured-pdf.ts`), with the run's extraction limits, and its
page texts are kept at `research/captured-text/<sha256>.json`. The `web_fetch`
reply shows the first page that has text, with a `pdf` section: the page,
the pages that have text, `nextPage`, and the locator to cite (`page:<n>`).
`read` on the saved copy takes `page` (or `find`, which jumps to the first
page with a line containing a phrase, matched as the page's window matches
it, so the window then shows the match) and windows within that page. A PDF with no text
layer is reported as such (`web_fetch`: `pdf.status` `no-text`; `read`:
refused `no-text-layer`), and one over the extraction limits (more than 100
pages, too much text, too slow, encrypted, corrupt) is refused with the
extraction's reason. The packet cites `locatorPrefix` + `page:<n>`, which is
the locator claim verification resolves against the same extraction.

### Verification and the reviewer

Verification after each round runs without the support reviewer. The final
verification — for a finished or budget-exhausted run, not an interrupted or
failed one — runs with it, on the run's budget, with a 2,048-token cap: each
claim is reviewed once.

**The review's spend is saved to the plan (code review fix).** The review
runs after the last Lead step, and only Lead steps saved the plan's budget,
so its tokens and cost reached the run budget (and its requests the ledger)
but not `plan/lead-plan.json`: a resumed run continued from totals without
the review. The driver now measures the final verification's spend and, when
it sent at least one review request, saves the plan once more: the budget
becomes the run budget's state (totals and any exhaustion), and a history
entry ("the final verification's support review was charged to the run
budget") records the requests, input and output tokens, and cost. Without a
run budget, a reviewer that reports `spending` (like `ClaudeSupportReviewer`)
is charged to the plan's budget the way a launch is, and a limit it crosses
is saved as the plan's exhaustion. A reviewer that reports nothing, or a run
whose final verification sends no review, adds no entry.

**What the verifier gets (PB-073).** Every verification in a Lead run gets
the inputs the evaluation runner gives it:

- **Typed values.** The typed value of every completed field that compiles
  (the PB-070 rule), mapped to each of its evidence items. A number an agent
  found is checked as that number (it must appear in the cited passage), and
  the reviewer is shown the typed value as the claim. A quotation whose value
  is the whole passage is reviewed against its typed value instead of being
  set aside (PB-057). Fields that do not compile have no typed value, as
  before.
- **The re-deriver** for values computed in code (`leadRederiver` in
  `src/orchestration/lead-derivations.ts`: the PB-033 density rule the
  evaluation run uses, the minimum lot area rule, and the acreage rule; see
  "Values computed in code" below).
- **A saved-record reader, only when one is injected.** Decision: a Lead run
  may use a reader for lookup records saved and hash-checked before the run,
  such as the evaluation case's Sanger exports in its input bundle, through
  `runLeadResearch({ recordReader })` or `LeadRunOptions.recordReader`. It is
  never used for sources captured during the run; those are checked through
  extraction and the support review. `lead:run` builds none: no general
  reader exists, and a run with no saved documents has no saved records.

**How a list is verified.** Per item, against the place it was read
(PB-059's rule). Each fact naming one item is checked as that one-item list
on its own line, and the reviewer is shown that one item; only a fact quoting
the whole list is checked against the whole list. Each item verifies on its
own, and so does the field: for a list field whose packet value is a JSON
list that no one fact carries whole, the verifier anchors each item instead.
Every item must be carried by its own reviewed fact (a fact that states a
value and is not set aside); an item no such fact carries fails the anchor
and the field is `unsupported`. The field's verdict is then the worst of its
facts' verdicts, so one item that fails review holds the whole list back. A
field of any other kind is still anchored as text, even when its value looks
like JSON.

### What stops a run

| Outcome            | When                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `finished`         | every step is done or dropped                                                                                                              |
| `budget-exhausted` | the request cap is spent, the ceiling (less the holdback) cannot pay for another first turn, or a BudgetLimits bound (rounds, time) is hit |
| `interrupted`      | Ctrl+C, between steps (a launch in flight finishes first); a second Ctrl+C exits without a receipt                                         |
| `failed`           | the driver refused or broke: a coverage owner conflict, a write failure, or a **configuration** error                                      |

A configuration error — a launch missing a bound, a role with no registered
tool, a role policy that does not permit a tool — is found by a preflight
before the attempt marker is written. If a launch is refused for such a
reason anyway, the step undoes its attempt and the run stops as `failed`
with `errorCode: "configuration"`. It is never counted as a step or read as
a spent budget.

A launch the runtime refuses before sending because the run cannot pay for
it (`RunBudgetRefusal`: its reservation does not fit the run's remaining
budget or the adapter's request and cost caps) also undoes its attempt, and
the run stops as `budget-exhausted` with the field remaining (PB-071).
Before, the field was retried with the next role, dropped, and the run
reported `finished`. A refusal partway through a launch, after earlier turns
were sent and paid for, carries their usage (`usageSoFar`); that attempt
counts, and the run still stops as `budget-exhausted`.

### The receipt

`research/lead-receipt.json` records the outcome (and why it stopped), the
authorization's figures, the budget limits and per-launch bounds, the review
holdback, and `spent`, taken from the budget: launches, launches that sent,
model requests (and review requests), tool calls, input and output tokens,
estimated cost, elapsed time, and rounds. A failed run's receipt carries the
same figures. When the run recorded refusals, the receipt also carries
`refusedFetches` (every refused fetch with its URL, reason, status, and
launch), the fields still `waitingOnDocument`, and any `suppliedSources`
(PB-076).

### The dry run

`--dry-run` needs no key, sends nothing, writes no attempt marker, and
leaves the workspace unchanged. It prints each planned launch (field, role,
tools, attempts left, first-turn bytes), the per-launch bounds, and the
most the run can reserve: under the authorization when one is given (the
ceiling, against every planned launch and review at its maximum), or under
the per-launch bounds alone.

### The research result (PB-070)

A finished or `budget-exhausted` run compiles a finding for every completed
field whose accepted packet is `evidenced` (or `derived`, for a value code
computes; below) (`compilePreparedInput` in `lead-run.ts`), then publishes
only the findings the final verification verified (`gateOnVerification`).
The value is typed in code by `readFieldReading`
(`src/evidence/finding-rules.ts`), the same rule the evaluation runner uses,
never taken from the model alone:

- Text, date, boolean, range, and location fields read as the stages' values
  read. A number must parse as a number.
- The Table 2-3 standards go through `normalizeDevelopmentStandard`.
  `min_lot_area` and `max_density` need the parcel's zone code: the adopted
  `land_use.base_zoning_code` packet's value, with an adopted fact stating it
  (no stored conflict). Only the adopted packet counts, so a retried field's
  earlier attempt is not read, and "AE20" and "AE-20" are one code
  (`zoneCodeKey`). Without it they are not typed.
- A list must arrive as a JSON array of non-empty strings, and each of the
  packet's facts is one item, cited where it was read (PB-059). A fact whose
  value is not an item of the list stops the field. The empty list `[]` is
  an explicit "none found" (no overlay zone applies): its facts state the
  absence, each is reviewed against the empty list, and it is published only
  when they verify (see "Empty lists" below).
- For any other kind, the **same-value rule** compares only value-bearing
  facts: each that types on its own (a fact reading "35 feet") must type to
  the packet's value, and those that do not type must be one value. A fact
  quoting its whole passage (derivation `direct-source-quotation`, value
  equal to the passage) is context, not a second value: it must carry the
  packet's value (a text field's value in its words; any other kind, typed
  the same when it types), and verification checks it like every fact. So
  an extra context quotation no longer stops the field. Agents are told this
  in `LEAD_VALUE_FORMAT_INSTRUCTIONS` (`src/orchestration/lead-value-format.ts`).

**Values computed in code.** Three fields are computed from the cited inputs
when their adopted packet cites what the rule reads
(`src/orchestration/lead-derivations.ts`):

| Field                    | Input the packet cites                                                          | Rule (calculation version)                                                |
| ------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `standards.max_density`  | a Table 2-3 quotation containing "zone designation", plus the adopted zone code | 1 du per designation-number acres: AE20 → 0.05 (`pb033-v1`)               |
| `standards.min_lot_area` | the same kind of quotation, plus the adopted zone code                          | the designation number in acres: AE20 → 20 (`lead-lot-area-v1`)           |
| `parcel.gross_acres`     | an area stated in square feet, square metres, or hectares                       | converted at 43,560 sq ft per acre, rounded to 4 places (`lead-acres-v1`) |

The run stores the computed value as its own evidence item
(`arithmetic-from-cited-inputs`, with the calculation version), citing the
input's source and locator and naming the inputs' evidence IDs in its
passage, before verification. Verification re-derives it from those stored
inputs with `leadRederiver`; no passage has to state the number (a number
such as 0.05 never appears in "1/20"). The finding publishes the computed
value: `evidenced` when the packet was `evidenced`, or `derived` (with
`inputFactIds: ["land_use.base_zoning_code"]` and the rule as its `method`)
when the packet was `derived`. A `derived` packet for any other field, or
for acreage (whose input is its own evidence, not another finding, so ADR
0001 does not allow `derived`), stays remaining with that reason. A
quotation that states its own number ("20 acres") is read as stated, not
computed. An acreage the packet states differently from the conversion (to
the precision it was written with) stays remaining. An ArcGIS
`Shape__Area` value carries no unit, so it is converted only when the fact
states its unit (in its value, or as `normalizedValue`).

**Decision: only what verification verified is published.** A compiled
finding is published when the final claim verification verified what it
rests on: for a value stated by the evidence, the field's subject verdict is
`verified`; for a computed value, its computed item verified by re-derivation
and every input it read verified (a context quotation that claims no value
counts when it passed its source and wording checks), and a `derived`
finding's input findings are published too. Every other verdict leaves the
field remaining, with the verdict and its first failed check as the reason
("not published: its verification verdict is unsupported (support review
found the passage insufficient: ...)"). **An `unverifiable` verdict because
the support review did not run** — no reviewer configured, a failed review
call, or the run budget refused it — is handled the same way: the field is
remaining, never published, and its reason names why the review did not
run. A resumed run reopens it like any other uncompiled field (which
researches it again). The result summary says this rule in words. This is
a light gate in the Lead's compile, not PB-042's `releaseVerifiedResponse`.
A limitation status (`not-found`, `unavailable`, `not-applicable`,
`requires-document`) claims no value, so it is published without the gate
(see Known limits).

**Empty lists.** ADR 0001 defines a list as an array of nonblank strings in
caller order; nothing requires an item, and an empty list is a value, not
a null or placeholder. So an `evidenced` empty list with a cited source is
allowed, and the Lead publishes one when the source states the absence and
that fact verifies (the verifier anchors an empty packet list in the facts
stating the absence). A source that simply does not mention the item is
`not-found`, not an empty list. Only the Lead opts in
(`readFieldReading(..., { allowEmptyList: true })`); the evaluation runner
still refuses `[]`.

**Decision: a run saves what compiled and verified.** A completed field that
cannot be compiled or published is moved back to `remaining` in coverage
(through `reopenFields`, then finalization), because the export requires
every completed field to carry a finding. The result's summary lists every
remaining field with its reason, and so do the run's
`compilationLimitations` and receipt. A run with nothing published saves no
result.

**A budget stop saves what compiled too** (code review fix). Before, a
`budget-exhausted` run saved no result, so fields that had already finished
and compiled were lost from the output. A budget stop finalizes coverage
like a finished run, so it now saves the same partial result: the compiled
fields, and every other requested field as remaining. The summary names a
field the run never completed as cut off by the budget ("the run budget ran
out before this field was completed"), and the receipt records the outcome
and stop reason. A resumed run reopens those fields and saves a new result.
An `interrupted` run still saves nothing: Ctrl+C means stop, and its
coverage is not finalized.

**Resuming a stopped run.** At the end of every run, each unfinished field
is marked `remaining`. A resumed run first reopens the fields the earlier
run stopped on rather than finished: a field whose step is still `planned`
(the driver's caps stopped before launching it), `done` (its finding did not
compile), or `dropped` by a budget stop (which drops every open step), as
long as it has attempts left. A step is otherwise dropped only once its
attempts are spent. Each goes back to `pending` and
`planned`, the plan records the revision, and the run's
`reopenedFieldIds` names them. A field dropped after its last attempt stays
dropped; `retryField` is still the way to grant it another attempt.

**Retried fields compile and verify from the adopted packet.** The evidence
store keeps every attempt's facts. The result compiles only the facts of the
packet the run adopted (its latest attempt), and verification is told which
earlier packets that attempt replaced (`supersededPacketIds`), so an audit
correction's new value is neither blocked by the old one nor left
unverifiable.

### Scoring a run (PB-075)

`node scripts/score-lead-run.mjs <workspace> [reference.json]` scores the
saved result with the evaluation runs' scorer, through the latest receipt's
`researchResultPath` and `verificationPath` (a follow-up pass's receipt when
one saved a result), and lists where each answer's source came from. See [run-scoring.md](run-scoring.md#scoring-a-lead-research-run-pb-075).

### Refused sources and hand-supplied documents (PB-076)

Some public sources refuse scripted downloads (the Sanger run met this on
fresnocountyca.gov). A run records it, and a person can supply the
document so the run can still use it.

**The refusal record.** Every fetch or search a source refuses — the URL,
the guard's reason, the HTTP status when there was one, and the launch it
belonged to (field, attempt, role, execution id) — is written through to
`research/refused-fetches.json` (`research/refused-fetches.json`,
`formatVersion: "refused-fetch-record-1"`) before the refusal reaches the
model (`src/orchestration/fetch-refusals.ts`; the tools take it as the
`refusals` sink beside the capture sink). The receipt carries the run's
refusals, and so does the run result (`refusedFetches`). The dry run
prints the fields already waiting. A refused fetch is never worked
around: no pretending to be a browser, no ignoring a site's access rules;
the specialist prompts say so.

**Waiting on a document.** A refusal where the source refused the
download — an http 4xx access refusal (404 is the honest not-found), a
blocked content type, an oversized reply — is not "not found". A field
whose launch recorded such a refusal ends completed as
`requires-document` (the Lead step overrides a retry status), and its
compilation limitation names the URL: "waiting on a document: <url> was
refused by its source (http-error 403); supply the document by hand, then
run the follow-up pass". At the end of a finished run the field stands
remaining in coverage (the PB-070 finality for an uncompiled field), with
the URL in the result's summary and `waitingOnDocument` in the result and
receipt. Availability failures (dns, timeout, network) and rule failures
(private address, scheme, redirects) are recorded but never mark a field
waiting: the URL itself is the problem. A refused **search** never marks a
field waiting either: the search provider refusing (a 403 or 429, a bot
challenge) says nothing about any source, and there is no document a person
could supply for it.

**Supplying a document.** A person saves the page in a browser and adds
it with `npm run lead:supply` (`scripts/lead-supply-document.mjs`,
`addSuppliedSource` in `src/orchestration/source-capture.ts`):

    npm run lead:supply <workspace-path> --file <saved-file> \
      --url <original-url> --supplied-by <who> \
      [--display-name ...] [--publisher ...] [--as-of YYYY-MM-DD] [--licence ...]

The bytes go through the same content-addressed store as a fetch
(PB-064), so extraction and verification treat the copy exactly like a
captured page. The record carries the original URL, the words "supplied
by hand", who supplied it, and when; its retrieval time is the saved
file's modification time (the Sanger bundle's convention). Identical
bytes are stored once. The supply command holds the Lead's lock, so it
never interleaves with a running drive.

**The follow-up pass.** `npm run lead:follow-up`
(`scripts/run-lead-follow-up.mjs`, `src/orchestration/lead-follow-up.ts`)
researches only the fields still waiting — refused fetches of the waiting
kind intersected with coverage — under its OWN authorization file, dated
today, paying for this pass (the pass's budget and request ledger restart
at zero; the main run's spend stays in its own receipt). The pass
reopens the waiting fields (PB-018's explicit reopen), replans their
steps (each attempt limit rises by one, so the pass is its own attempt
number — packet files are exclusive by attempt), adds the captured
documents to the plan's readable list, and stamps the launch task text
with how to cite each hand-supplied document (the same source record and
locator prefix a fetched page's `captured.cite` carries). Its numbered
attempt marker (`research/lead-follow-up-attempt-<n>.json`) and receipt
(`research/lead-follow-up-receipt-<n>.json`) leave the main drive's
marker untouched — a second main drive is still refused. The result and
its summary name every source supplied by hand.

### Known limits

- Values compile from `evidenced` packets, and from `derived` ones only for
  a value code computes; they are published only when verification verifies
  them (the gate above).
- A completed field whose packet is `not-found`, `unavailable`,
  `not-applicable`, or `requires-document` becomes that limitation finding,
  built only from the packet: its cited sources, its limitations as the
  search notes or reason, and, for `requires-document`, the documents its
  open questions name. It claims no value, so it skips the verification
  gate. A packet missing what the status needs (a `requires-document`
  naming no document, a `not-applicable` or `unavailable` citing no source)
  stays remaining with that reason, as does a field waiting on a
  hand-supplied document (PB-076).
- A computed value's subject verdict in the verification record can stay
  short of `verified` while the value is published: the packet's own reading
  (the Table 2-3 template, or "12.34" acres) is not what the computed item
  states, so the packet's value anchor does not hold. The gate reads the
  computed item and its inputs, not that anchor.
- A field held back only because its support review did not run is
  researched again by a resumed run (the PB-070 reopen), not just
  re-verified.
- A retried field goes to the next specialist role; when the request has
  no readable documents, a role without web tools (the analyst) is skipped,
  since it could only read what is not there.
- Which sites refuse a scripted download is discovered by the research
  run itself (PB-068's boundary), not by PB-076: the card records what
  happened and takes a hand-supplied copy. A timeout or dns failure is
  never a waiting field — it is retryable availability, not an access
  rule.
- A PDF with no text layer (a scan) has no text to read: no OCR engine
  ships with the repository, and the tools say so.
- `TURN_OVERHEAD_BYTES` (1,500 per turn) is an estimate of what the
  assistant's own blocks add to the conversation; a turn that still
  overflows the cap is refused and the launch fails.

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
