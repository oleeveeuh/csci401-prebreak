# PB-048: structured diagnostics, checkpoints, and recovery

Status: implemented; purely additive — no existing contract changed, and every run behaves identically with observability off.

Every agent and orchestration boundary now produces structured diagnostics for
failures and execution traces, with safe checkpoint and resume behavior when
work is interrupted. The design goal is **operational observability and
recovery**, not verbose logging: a reader can tell what ran, what failed, where
it failed, what was preserved, and what should happen next — without secrets
leaking and without any subagent gaining write access.

## Quick reference (the 60-second version)

| I want to…                         | Do this                                                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| See what ran and what failed       | open `<workspace>/diagnostics/events.jsonl` — one JSON line per boundary event                                                                          |
| See only failures and next actions | `jq -r 'select(.status=="failed" or .status=="rejected") \| [.code, .error.code, .error.suggestedAction] \| @tsv' <workspace>/diagnostics/events.jsonl` |
| See what work is safely saved      | `<workspace>/checkpoints/` — content-addressed, hash-verified records; read them with `readTaskCheckpoints` (`src/orchestration/checkpoints.ts`)        |
| Resume an interrupted run          | call `runLeadStep` again (plan + coverage are the state; see [retry-resume](retry-resume.md)); `retryField` for one field                               |
| Share traces with the team         | set `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` in `.env` — events export to your Langfuse project automatically ([below](#exporting-to-langfuse))    |
| Run the end-to-end demo            | `pnpm build && pnpm observability:example` (credential-free)                                                                                            |
| Add events to a new stage          | follow ["Adding observability to a new agent"](#adding-observability-to-a-new-agent) below                                                              |

Everything below is the full reference — schemas, codes, policies, and the
troubleshooting table.

| Depends on                                                                                                                                                                                          | Consumes                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| PB-010 [stakeholder workspace](stakeholder-workspace.md)                                                                                                                                            | the task-scoped area every event lives in |
| PB-014 [execution budget](execution-budget.md)                                                                                                                                                      | budget state on events and checkpoints    |
| PB-015 [tool permissions](tool-permissions.md)                                                                                                                                                      | the denial audit stream (unchanged)       |
| PB-016/017/018 [Workspace Lead](workspace-lead.md), [delegation](delegation-depth.md), [retry](retry-resume.md)                                                                                     | the boundaries that emit                  |
| PB-037 [case scouts](case-scouts.md), PB-035/031/036/032/034 specialists, PB-021 [evidence](evidence-store.md), PB-038 [verification](claim-verification.md), PB-042 [release](verified-release.md) | emitters                                  |

## The three record kinds stay separate

| Kind                  | Where                                                                                                                                    | Nature                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Diagnostic events** | `diagnostics/events.jsonl` in the workspace                                                                                              | operational; append-only, rotated; **never evidence**, never research state    |
| **Audit records**     | `audit/denials.jsonl`, `plan/lead-plan.json` (`delegationRejections`, `retries`, `history`), `audit/audit-*.json`, `audit/review-*.json` | security/policy-relevant; immutable; **not touched by PB-048**                 |
| **Checkpoints**       | `checkpoints/checkpoint-<sha256>.json`                                                                                                   | validated statements about safely completed work; content-addressed, immutable |

Logs are not evidence, and canonical research state is never reconstructed
from them. The canonical state remains the Lead's plan and coverage files,
the PB-021 transaction chain, and the content-addressed stage artifacts.

## Schemas

All in `src/schemas/diagnostics.ts` and `src/schemas/checkpoint.ts`, exported
from `src/schemas/index.ts`.

- **`diagnostic-event-1`** (`DiagnosticEvent`) — one JSON line of
  `diagnostics/events.jsonl`. Fields: `at`, `severity`
  (`debug|info|warning|error`), `category` (15 values, e.g. `delegation`,
  `budget`, `validation`, `checkpoint`, `release`), a stable dotted `code`
  (`lead.step.delegation-failed`), `status`
  (`started|completed|limited|failed|cancelled|checkpointed|resumed|denied|refused|rejected|published`),
  and — all optional, present only when the stage honestly knows them:
  `runId`, `taskId`, `requestId`, `executionId`, `parentExecutionId`,
  `assignmentSha256`, `role`, `delegationDepth`, `stage`, `operation`,
  `attempt`, `elapsedMs`, `usage`, `budgetRemaining`, `tool`, `sessionId`,
  `childSessionIds`, `artifact {path, sha256?}`, `checkpoint {path, sha256?}`,
  `error` (a `normalized-error-1` record), and a bounded `detail` object.
  Missing is meaningful; nothing is fabricated.
- **`normalized-error-1`** (`NormalizedError`) — `code` from a closed
  24-value taxonomy (below), bounded sanitized `message` (≤1024), `stage`,
  optional `operation`, `retryable`, `partialWorkPreserved`, `references`
  (artifact paths + hashes), optional `checkpoint`, optional
  `assignmentId`/`fieldId`, a bounded sanitized `causeChain` (≤3 links), and
  a `suggestedAction`.
- **`checkpoint-1`** (`Checkpoint`) — `checkpointId` (`checkpoint-<sha256>`
  over the body, re-verified on read), `taskId`, optional `runId`,
  caller-supplied `createdAt` (never a wall-clock default), `sequence`,
  `status` (`complete|incomplete|failed|resumable`), `stage`, sorted
  `completedStages` / `pendingStages` / `failedStages` (over the closed
  `CHECKPOINT_STAGES` list), optional `precedingCheckpoint`, hash-bound
  `artifactRefs` (always including the plan and coverage hashes when the
  Lead writes one), `budget {limits, totals, remaining}`, `error` exactly
  when `status: 'failed'`, bounded `note`.

Schema honesty rules a `Checkpoint` enforces: no stage may be both completed
and pending or both completed and failed; `failed` requires an error and a
named failed stage; `complete` requires at least one completed stage. A
checkpoint therefore cannot imply that evidence was stored, verified,
reviewed, or released unless that operation actually committed — the
writers list only what they observed.

## Correlation IDs

| ID                 | Who assigns it                                                                                                                                                                                                                                                                                                                              | Links                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `runId`            | the caller of a stage (demo, driver)                                                                                                                                                                                                                                                                                                        | every event and checkpoint of one run                                          |
| `taskId`           | the saved request                                                                                                                                                                                                                                                                                                                           | everything in the workspace                                                    |
| `executionId`      | deterministic per boundary: `lead:<fieldId>:attempt-<n>` for Lead delegations, `scout:<assignmentSha256[:16]>` for scouts, `doc-research:`/`site-parcel:`/`history-research:<assignmentSha256[:16]>` for specialists, `land-use:`/`physical-services:<taskId>:<fieldId>` for synthesis fields, `verify-claims:<taskId>`, `release:<taskId>` | one execution's events; **assignment- or index-stable, never timestamp-based** |
| `assignmentSha256` | the delegation assignment hash                                                                                                                                                                                                                                                                                                              | task letter ↔ validated reply ↔ published artifact                             |
| `sessionId`        | the harness/adapter                                                                                                                                                                                                                                                                                                                         | events ↔ denial records ↔ run records                                          |

Parallel children never share an executionId (it is derived from each
assignment's hash), so one run can be followed across the Lead, specialists,
scouts, tool denials, verification, retries, and the release without relying
on timestamps or log ordering.

## Who records what

The **parent orchestrator owns persistence**. Subagents return structured
outcomes through their declared contracts and gain no filesystem or
evidence-write privileges for logging.

| Boundary                             | Recorder                                                                                                                                                                                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch attempted / refused / failed  | the parent's orchestration module (lead-step, case-scout, specialist runners)                                                                                                                                                                     |
| Permission decisions                 | the runtime's denial recorder → `audit/denials.jsonl` (audit); the parent adds a diagnostic event with the normalized error                                                                                                                       |
| Budget decisions                     | the parent (BudgetController results land on events + checkpoints)                                                                                                                                                                                |
| Tool calls                           | unchanged: denials are audit records; allowed calls stay inside the child's session. PB-074: a traced Lead run also emits `lead.launch.tool-call-*` events per model-requested call (name, permission outcome, timing; never the input or result) |
| Reply received / validation rejected | the parent, with the reply's usage and a normalized error                                                                                                                                                                                         |
| Artifact publication                 | the parent (packet, scout result, verification record, release snapshot)                                                                                                                                                                          |
| Evidence handoff                     | the parent prepares; `appendEvidence` records `evidence.append.*`                                                                                                                                                                                 |
| Checkpoint publication               | the parent only (subagents never write checkpoints)                                                                                                                                                                                               |
| Retry / resume                       | `runLeadStep` (`lead.step.resumed`, `lead.recovery.applied`); the retry itself remains an audit record in the plan                                                                                                                                |
| Completion / failure                 | the parent, on the run's structured result                                                                                                                                                                                                        |
| Per-turn model calls (PB-074)        | `lead-command` wraps the Claude runtime's loop observer: `lead.launch.turn-*` per Messages request of every launch                                                                                                                                |

Both sides record meaningfully different facts where they both act (e.g. a
denial exists in `audit/denials.jsonl` AND as a `permission-denied`
diagnostic event); they connect through `sessionId` and `executionId`.

## Severities, suppression, retention

- `debug` — per-call lifecycle noise (`lead.step.started`, reply-received).
- `info` — outcomes worth seeing (publications, checkpoints, completions).
- `warning` — expected failures and honesty rejections.
- `error` — unexpected failures.
- `JsonlFileDiagnosticRecorder` takes `minSeverity` to suppress repetitive
  low-value diagnostics. **Failures, refusals, denials, limits,
  cancellations, and checkpoints are never suppressed**, and the audit
  streams (`audit/denials.jsonl`, plan records) are not sampled by anything
  here.
- Limits: `maxFileBytes` (default 8 MiB) per file with segment rotation to
  `events.1.jsonl`, `events.2.jsonl`, … keeping `maxSegments` (default 3);
  per-field text ≤1024 chars; `detail` ≤8192 bytes total (excess replaced by
  an explicit `truncated` marker); cause chains ≤3 links; `references` ≤8.
  Rotation drops only diagnostic segments — audit records never rotate.

## Redaction policy

Every string passes `sanitizeText`: control characters (including ANSI
escapes and newlines) are stripped, length is capped with an explicit
`[truncated]` marker, and known absolute workspace roots are replaced with
`<workspace>`. A Windows root (`C:\…` or `\\server\share\…`) holds the
user's name, so it is matched in any separator spelling (either slash, or a
backslash doubled by JSON escaping) and in any letter case; a POSIX root is
matched as written. PB-042's release gate uses the same matching for its
workspace-path leak check. Errors flatten to `name: message` — never stacks (stacks carry
unrestricted paths), never raw thrown objects, never provider bodies, never
prompts or model replies. Events carry IDs, hashes, byte counts, statuses,
tool names, and bounded messages only. The same redaction runs at the
recorder boundary (`redactRoots`), so a caller-built event cannot leak a path
either.

## Checkpoints

`src/orchestration/checkpoints.ts` publishes through the repository's
existing atomic, content-addressed publication (`publishArtifactOnce`), so a
checkpoint that exists has committed; an interrupted write leaves no file, and
identical bytes re-publishing is a no-op (`repeated: true`).

Every boundary that precedes or follows a **token-consuming model
delegation** is checkpointed:

| Stage                                                                                      | Checkpoints written                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace Lead (`runLeadStep`)                                                             | `child-launch-accepted` (write-ahead before each delegation), `child-result-validated` (accepted packet published), `run-stopped` (`complete` when finished; `resumable` with a named failed stage when budget-exhausted) |
| Case scouts (`runCaseScout`)                                                               | `child-launch-accepted` (write-ahead before the launch), `child-result-validated` (findings published; pending PB-021 handoff named)                                                                                      |
| Specialists (`runDocumentResearch`, `runSiteParcelResearch`, `runPlanningHistoryResearch`) | `child-launch-accepted` (write-ahead), `child-result-validated` (result published)                                                                                                                                        |
| Synthesis runners (`runLandUseSynthesis`, `runPhysicalServicesSynthesis`)                  | per field: `child-launch-accepted` (write-ahead), `evidence-transaction-committed` (the field's adoption committed to PB-021)                                                                                             |
| PB-041 (`buildEntitlementAudit`, both reviews)                                             | `review-completed` after each audit/review publication — including after the judge boundary, a review's token spend                                                                                                       |

Checkpoint `budget` is present when the stage owns a PB-014
`BudgetController` (Lead, scouts, specialists) and honestly **omitted** when
it does not (synthesis fields and PB-041, whose budget is runtime-owned) —
never fabricated. A checkpoint persistence failure is an event
(`*.checkpoint.failed`), never a run failure — and the run's resumability
claim then rests only on the stage's own artifacts, which is stated in the
event's suggested action. For the Lead, that fallback is the plan and
coverage files; for everything else it is the content-addressed result
artifact.

Note the recovery semantics these checkpoints buy: the Lead's write-ahead
checkpoint is what `reconcileWithCoverage` honors (an interrupted delegation
is recovered, its attempt counted — no blind re-spend). The other stages'
write-ahead checkpoints record that tokens were about to be spent; those
stages are single-call, so a re-run re-launches, and the checkpoint history
is how an operator (or a future driver) sees which launches already happened
before re-spending.

## Retry, resume, and provider fallback

- **Resume = re-call.** Nothing special: the Lead's plan + coverage are the
  canonical resumable state (`docs/retry-resume.md`). PB-048 adds the events
  and validated checkpoint records on top; `latestCheckpoint(root, taskId,
needs)` finds the newest compatible one by **stage lists and artifact
  bindings — never by runId or timestamps**. A stale or incompatible
  checkpoint fails its hash/identity checks loudly.
- **Retries** stay PB-018's bounded path (`retryField`, recorded in the plan,
  running on remaining or explicitly raised budget). No event or checkpoint
  bypasses the attempt limits.
- **Provider fallback: none, by design.** No stage switches models,
  providers, tools, or sources automatically; the adapters never retry. If a
  configured alternative is ever introduced it must be explicit caller
  configuration, and the used route must be recorded on the events — until
  then, exhaustion returns the honest `budget-limited` / `delegation-failed`
  / structured rejection outcome.
- If **checkpoint persistence itself fails**, nothing claims resumability
  from it; earlier checkpoints are untouched (content-addressed files are
  never rewritten).

## Concurrency

Parallel scouts run with per-scout isolation: own `executionId` (from the
assignment hash), own BudgetController, own events, own errors, own
checkpoints, own retry counts, own artifact references. One child's timeout,
malformed reply, or logging failure never corrupts a sibling; `runCaseScouts`
returns results aligned 1:1 with the launches by index (deterministic
ordering), including `completed`, `limited`, `failed`, and not-launched
(`budget-limited`) outcomes. A logging failure masks nothing: emission is
fail-open, and the run's structured result stays authoritative.

## Inspecting a failed run

```sh
# the events, one JSON line per boundary event
cat <workspace>/diagnostics/events.jsonl | jq -r 'select(.status=="failed") | [.code, .error.code, .error.message] | @tsv'
# the checkpoints, validated on read
node -e 'import("./dist/orchestration/checkpoints.js").then(async (m) => { const { initializeStakeholderWorkspace } = await import("./dist/orchestration/stakeholder-workspace.js"); console.log(m.readTaskCheckpoints("<workspace>", "<taskId>")); })'
# what the lead will do next (recovery already applied)
cat <workspace>/plan/lead-plan.json | jq '.history[-1]'
# permission denials (audit, separate stream)
cat <workspace>/audit/denials.jsonl
```

`summarizeTrace(events)` (`src/orchestration/diagnostics.ts`) builds the
parent summary programmatically: totals by status/category, the failure list
(code, execution, stage, retryability), the checkpoints, and the last
failure's suggested action. `pnpm observability:example` prints one.

## Adding observability to a new agent

1. Add the stable event codes to `DIAGNOSTIC_EVENT_CODES` in
   `src/schemas/diagnostics.ts` (the catalog test keeps docs honest).
2. Take an optional `diagnostics?: DiagnosticRecorder` (and `runId?`) on the
   run's options/inputs interface — additive; no caller changes.
3. Build the emitter with `makeDiagnosticEmitter(recorder, {taskId, runId?,
stage, redactRoots: [resolve(workspacePath)]}, now)` and emit
   `started` → boundary outcomes (`completed`/`rejected`/`failed`/`limited`)
   with `normalizeFailure` for anything that failed.
4. Never record raw causes, paths, prompts, or model text; never write from
   the agent role itself; never make emission change the outcome (emit paths
   are fail-open).
5. Follow the demo (`scripts/demo-observability.mjs`) for the shape of a
   full scenario, and add credential-free tests mirroring
   `tests/orchestration/lead-observability.test.ts`.

## Troubleshooting

| Code                       | Likely cause                                                                         | Recovery                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `config-error`             | invalid limits/options refused before work                                           | fix the options; nothing ran                                               |
| `permission-denied`        | role policy refused a tool/session (also in `audit/denials.jsonl`)                   | fix the role policy or the tool allowlist; never bypass                    |
| `scope-violation`          | work outside the requested fields, or a completion claim over budget                 | narrow the work; do not store the result                                   |
| `delegation-violated`      | PB-017 refusal (non-lead launch, depth, lead-as-child, delegation tool, child-agent) | fix the delegation request; recorded in the plan                           |
| `budget-exhausted`         | a hard limit stopped the run                                                         | `retryField` (optionally `raiseLimits`, recorded); resume from checkpoints |
| `timeout` / `cancelled`    | wall-clock bound exceeded / interrupted                                              | resume; the interrupted delegation attempt already counted                 |
| `provider-failure`         | harness/provider transport failure, 429, 5xx                                         | retry; check provider status if it repeats                                 |
| `credential-missing`       | API key absent or 401/403                                                            | supply credentials; retry cannot succeed without them                      |
| `malformed-response`       | child reply was not JSON                                                             | retried within the attempt limit; check the reply contract if it repeats   |
| `schema-validation-failed` | reply failed its schema or provenance checks                                         | see `issues` on the event; retry or fix the prompt/schema                  |
| `identity-mismatch`        | echoed hash/field disagrees with the assignment                                      | never adopt; re-launch the assignment                                      |
| `stale-artifact`           | verification/audit record no longer binds the current evidence state                 | re-run the producing stage (PB-038 verify again)                           |
| `publication-failed`       | atomic write failed (ENOTDIR, permissions, EEXIST-with-different-bytes)              | retry; earlier artifacts are untouched                                     |
| `checkpoint-failed`        | checkpoint validation/publication failed                                             | rely on plan+coverage (the canonical state); fix the checkpoint area       |
| `evidence-store-failed`    | PB-021 validation refused the batch                                                  | fix the batch; the store is append-only and unchanged                      |
| `verification-failed`      | PB-038 record unreadable or verdicts do not support the candidate                    | re-run claim verification over the current state                           |
| `review-gate-failed`       | PB-041/PB-042 review refused (incl. `review-unavailable`)                            | follow the review verdict; the candidate is preserved                      |
| `contract-invalid`         | PB-019 contract/invariant gate rejected                                              | fix the prepared findings; the gate named the violations                   |
| `workspace-invalid`        | workspace missing/mismatched/inconsistent                                            | inspect/repair the workspace; see `docs/stakeholder-workspace.md`          |
| `unsupported-operation`    | operation not supported on this path                                                 | use the documented path for the stage                                      |
| `internal-error`           | unexpected failure (including bare adapter Errors)                                   | inspect the preserved artifacts and the cause chain; report                |

## Exporting to Langfuse

`src/orchestration/diagnostics-langfuse.ts` ships the same events to a
Langfuse project (cloud or self-hosted) for shared trace tracking — plain
`fetch` over the **OTLP/HTTP JSON endpoint** (`POST /api/public/otel/v1/traces`)
with the `x-langfuse-ingestion-version: 4` header, **no new dependency**.
The legacy `/api/public/ingestion` trace path is deprecated by Langfuse
(cloud serves it only until 2026-11-16), so the sink speaks the supported
v4 transport. Opt-in: the sink exists only when API keys are configured, so
demos and tests stay credential-free.

```sh
cp .env.example .env   # then set:
# ANTHROPIC_API_KEY=sk-ant-…      (required only for the live command below)
# LANGFUSE_PUBLIC_KEY=pk-lf-…     (project API key)
# LANGFUSE_SECRET_KEY=sk-lf-…     (never commit; CI keeps it out too)
# LANGFUSE_BASE_URL=…             # optional; self-hosted or non-EU cloud
```

After this branch is merged, the repository owner should put the real values
in that gitignored `.env` (never in a committed file). Langfuse export starts
automatically when both Langfuse keys are present. Supplying only one key
leaves export disabled and prints which variable is missing.

The approved live command is:

```sh
pnpm evaluation:run -- --live --authorization authorization.sanger-run-01.json --support-reviewer --reference /private/path/to/sanger-reference.json
```

Mapping (OTLP spans; Langfuse reads observation types from
`langfuse.observation.type` attributes):

| PB-048 field       | Langfuse object                                                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runId`            | one **trace** per run; a root span named from the trace context (default `prebreak-run`) creates it                                                                                   |
| trace context      | `langfuse.trace.name`, `langfuse.session.id`, `langfuse.user.id`, `langfuse.trace.tags`, `langfuse.environment`, `langfuse.trace.metadata.<key>` — copied onto every exported span    |
| `executionId`      | one **span** per execution (start = first event, end = last) — the per-delegation waterfall in the UI                                                                                 |
| model executions   | synthesis and PB-049 support-review calls export as distinct **`generation`** spans, with model, timing, measured token usage, and `langfuse.observation.cost_details` when available |
| each event         | one zero-duration **`event`** span under its execution (or the root), named by its stable code                                                                                        |
| `severity`         | `langfuse.observation.level` (`debug→DEBUG`, `info→DEFAULT`, `warning→WARNING`, `error→ERROR`); failed executions also carry OTEL ERROR status                                        |
| failures/refusals  | `langfuse.observation.status_message` and the span status message carry the bounded, sanitized text                                                                                   |
| whole event        | `langfuse.observation.metadata.event` (JSON), redacted exactly like the local file                                                                                                    |
| trace Input/Output | the root span's observation input/output: a run summary (case id, run date, revision / event count, last event) — Langfuse renders the trace-level fields from it                     |

**Content capture (opt-in).** Off, generations carry only safe metadata
(request shape, status, usage) and no prompt or reply text anywhere in the
payload. Set `LANGFUSE_CAPTURE_CONTENT=true` (environment or `.env`) to
export each live model call's prompt and reply on its generation's
Input/Output: the synthesis call exports `{role, callType, systemPrompt,
task}` in and `{status, finalText}` out; the support-review call exports the
full `PassageSupportRequest` in and `{status, outcome, rationale}` out
(failures export the normalized, sanitized error). The content still passes
a sanitizer before export — absolute workspace paths become `<workspace>`,
control characters are stripped, and each side is capped at 100,000
characters — delivered through the sink's `recordGeneration` content
channel, so the event pipeline (`record`) stays content-free for every
other sink.

Behavior: `sanitizeEvent` runs **before** anything is buffered (no absolute
paths, no control characters, bounded text — pinned by tests against the
wire payload); ids are deterministic hashes of correlation identity (OTEL
shapes: 32-hex trace ids, 16-hex span ids); batches
POST when the buffer fills (default 20) and `flush()` drains the rest; a
network failure, 429, or 5xx is retried once, then counted in `stats`
(`accepted / sent / rejected / dropped`) and **dropped — never thrown into
the run**; the buffer is bounded (default 1000) and drops lowest-severity
events first, so failures and checkpoints survive pressure that would clip
`debug` noise.

Usage — fan out so the local file stays the source of truth:

```ts
import { CompositeDiagnosticRecorder } from './orchestration/diagnostics.js';
import { langfuseSinkFromEnv } from './orchestration/diagnostics-langfuse.js';

const sinks = [jsonlRecorder];
const sink = langfuseSinkFromEnv({ redactRoots: [resolve(workspacePath)] });
if (sink !== undefined) sinks.push(sink);
const diagnostics = new CompositeDiagnosticRecorder(sinks);
// … pass as the run's diagnostics option; await sink.flush() at the end.
```

The evaluation CLI wires this automatically: with keys configured, every
`pnpm evaluation:run` exports one `evaluation-run` trace per run (session =
case id; tags `dry-run`/`live` + `evaluation`), with the run's event stream
bridged onto it (`runEventToDiagnostic`), PB-038 verification events through
the runner's diagnostics hook, and — in live mode — distinct generations for
every synthesis call and every support-review call. Generations carry model
identity, timing, safe status, and measured token/cost usage when available;
they never carry prompts, passages, replies, or rationales unless
`LANGFUSE_CAPTURE_CONTENT=true` opts the run into the content channel
(above). The CLI loads the
gitignored `.env` in every mode and flushes before exit.

The Lead research CLI wires the same export (PB-074): with keys configured,
every live `pnpm lead:run` exports one `lead-run` trace per run (session =
task id; tags `live` + `lead` + revision). The trace shows every launch (the
Lead step's delegation and checkpoint events), every **turn** of every
launch as a `lead-turn-model-call` generation (model, timing, measured
token/cost usage — one generation per Messages request), every
**tool call** with its permission outcome (`lead.launch.tool-call-*` event
spans nested under the launch's execution), and every support **review** as
a `support-review-model-call` generation. Events carry no key material and
no absolute path (redacted against the workspace). A dry run sends nothing,
so it exports nothing; with no keys configured the run behaves exactly as
it does without the block. Content capture exports the support review's
prompt and reply only — a launch's conversation stays inside the adapter,
whose event pipeline is content-free by construction.

A failed turn's generation carries **that turn's own usage**, as a completed
turn's does, so the trace never counts the launch's earlier turns twice: the
provider's measured usage when it reported one (an invalid or rejected reply,
measured cost above the reservation, a run-budget crossing after the reply);
no token or cost fields — unknown, never zero — when the request was sent but
reported none (HTTP error, timeout); and zero when the turn was refused
before it was sent. What the launch measured so far, the failed turn
included, rides in the event's `detail.launchUsage`, with its tokens and cost
likewise absent when the failed turn's are unknown. This matches the run
budget, which records the measured usage or, when none was reported, the
reservation (code review fix).

Known limitations of the export: it ships after the fact per flush (not a
live tail); a POST whose response is lost after a successful write can
duplicate spans on retry, so deterministic IDs do not make delivery exactly
once; retention,
project settings, and access control live in your Langfuse project, not in
this repository; and — content capture off — no customer content, prompts,
or model replies ever enters the payload by construction.

## Verification

```sh
pnpm typecheck && pnpm lint && pnpm format && pnpm build
pnpm test                                            # includes tests/schemas/diagnostics.test.ts,
                                                     # tests/orchestration/{diagnostics,checkpoints,
                                                     # lead-observability,observability-boundaries}.test.ts
pnpm observability:example                           # the failure-and-resume demonstration (credential-free)
```

## Known limitations

- Events are process-local diagnostics: `runCaseScouts` appends to one file
  from one process (synchronous appends do not interleave mid-line, but a
  multi-process writer needs per-process files — not supported yet).
- The PB-019 export and PB-042 release gates emit events but write no
  checkpoint files: both are single deterministic passes whose outputs are
  already content-addressed and repeat-safe (`repeated: true`), and a
  rejection preserves every artifact. PB-041's audit and reviews DO write
  `review-completed` checkpoints.
- A wall-clock `now` appears on events (diagnostics only); content-addressed
  domain artifacts keep the repository's no-wall-clock identity rule, and
  `createdAt` on checkpoints is caller-supplied.
- The cost limit still cannot trigger by itself (the harness reports no
  cost — unchanged PB-014 limitation).
- Rotation drops the oldest diagnostic segment beyond `maxSegments`; keep
  `maxSegments` high enough for your retention needs, and remember audit
  streams never rotate.
- A crashing process can leave a torn final JSONL line; the verified reader
  fails loudly on it rather than silently skipping (delete or repair the
  last line to recover). A broken recorder cannot record its own
  degradation: `summarizeTrace(...).degraded` is set only when a caller
  explicitly emits a `diagnostics.recorder-degraded` event through another
  channel.
- Live-provider validation (real timeouts, real 429/5xx streams, real usage
  reports) is not exercised by these credential-free tests; the adapters'
  classification of such failures is covered by their existing harness
  tests.
