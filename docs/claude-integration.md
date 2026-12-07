# PB-045 (formerly PB-038): Claude integration and a bounded connection test

`ClaudeHarnessRuntime` implements the existing `HarnessRuntime` interface for
Claude over the Messages API: one text-only request per call (PB-045), and —
since PB-062 — a bounded tool-use loop for launches with a nonempty
`toolAllowlist`. It adds no dependency and does not replace the existing
DeepSeek adapter. `createClaudeRuntimeFromEnv(root)` selects it explicitly,
reads `ANTHROPIC_API_KEY`, and parses `CLAUDE_MODEL` and
`CLAUDE_ROLE_MODELS`. The calling entry point loads its local `.env`; the
runtime itself does not search the filesystem for credentials.

## Model decision

Start with `claude-sonnet-5-5` for all roles, including the synthetic connection
test and future land-use interpretation. `claude-haiku-5-5` is an available
override for simple classification after comparison on known examples; no
quality comparison has been run. Configurable routing is not evidence that a
cheaper model meets the task's accuracy requirements. Extraction, validation,
evidence storage, and result export remain deterministic code.

For example, `CLAUDE_ROLE_MODELS={"document-scout":"claude-haiku-5-5"}` selects
Haiku for that role's calls. It does not make the scout's web/file workflow
executable on its own: those tools must exist as registered typed tools
(PB-063) and the launch must carry the loop bounds. Only the two explicitly
priced model IDs are accepted.

The pricing table was checked on October 26, 2026: Sonnet input/output is
$2/$10 per million tokens; Haiku is $0.10/$0.50 for inputs below 100,000 tokens.
The adapter caps input text at 32,768 UTF-8 bytes (16,384 by default), well below
that tier. Recheck rates and account/model access before the deferred live test.
Sources: [pricing](https://platform.claude.com/docs/en/about-claude/pricing),
[Sonnet](https://platform.claude.com/docs/en/models/sonnet-5-5/overview),
[Haiku](https://platform.claude.com/docs/en/models/haiku-5-5/overview), and
[Messages API](https://platform.claude.com/docs/en/api/messages/create).

## Execution and permission boundary

- `start()` validates the key without network activity. Never log the key or
  provider error bodies. `.env` stays ignored by Git.
- `run()` authorizes a known role; `launchSubagent()` also requires depth 1,
  rejects a lead-as-child, and checks the requested allowlist against policy.
- An empty subagent `toolAllowlist` is the text-only path of PB-045, unchanged:
  no `tools` key is sent, and only a completed `end_turn` text reply is
  accepted. A nonempty allowlist is the PB-062 tool loop, described below.
- Explicit application `callTool()` still uses the existing permission gate;
  model-generated text never triggers it. The model can reach a workspace
  tool only through the bounded loop below.
- `max_tokens` is sent to the API, bounded by both role request and runtime
  configuration. A deadline aborts the request locally. Aborting is not a
  guarantee that the provider stops billing immediately.
- Only a completed text response is accepted. Truncation, tool-use responses,
  missing usage, unexpected model IDs, and invalid envelopes fail. Structured
  parsing failure returns `structuredParseError` plus measured usage; callers
  must reject it and run their domain/semantic validation before accepting data.
- Provider errors are classified by HTTP status, never by body text: 401 and
  403 are a rejected credential (`credential-missing`; check
  `ANTHROPIC_API_KEY`), 429 is a rate limit and 5xx or 529 overload
  (`harness-unavailable`; wait and start a new runtime), anything else is
  `subagent-failed`. `ClaudeRequestError.httpStatus` carries the code. A
  request aborted by `close()` says so, distinct from a timeout.
- **Retries** (`src/harness/claude-retry.ts`). A 429, 529, or other 5xx is
  re-sent inside the same turn request, with the same body, at most twice:
  after the provider's `retry-after` (seconds or an HTTP date, capped at
  20 s), otherwise after 1 s and then 2 s, and only while the wait plus a
  2-second attempt still fits the request's deadline (its timeout, already
  clamped to the launch's and the run's remaining time). A `close()` during
  the wait cancels the request. The attempts are **one request under one
  reservation**: `beforeRequest` runs once, the request counts once against
  `maxRequests`, and the run budget is charged once — at the measured usage
  of the attempt that succeeded, or, when the last attempt also fails, at the
  retained reservation, as before (a refused attempt carries no usage and the
  provider does not bill it, so nothing is double-counted). Nothing else is
  retried: not a 401/403 or other 4xx, not a timeout or network failure (the
  request may have been billed), not an unusable reply. A failure says
  `retried <n> times; reservation retained` or `no retry; reservation
retained`. The support reviewer (`claude-support-reviewer.ts`) retries the
  same statuses by the same rule inside its synchronous call; its child
  bridge hands back the provider's `retry-after`.
- A tool that fails with a `ModelFacingToolError` (application text, at most
  400 characters, such as a capture cap that was reached) is answered with
  `tool "<name>" failed: <reason>`; any other tool failure is still the
  fixed `tool "<name>" execution failed`.
- Usage is taken from the provider response, never from model-written JSON.
  Input, output, elapsed time, and estimated USD are returned; tool calls are
  counted from the reply's `tool_use` blocks (none on the text-only path).
  Unexpected cache-write tokens are conservatively priced at the 1-hour rate;
  cache reads at base input price. No cache discount is assumed in preflight.

### The tool loop (PB-062)

A launch with a nonempty `toolAllowlist` runs a bounded conversation instead
of one text call. **Decision recorded (PB-062): the tool loop lives on the
direct Messages adapter, not on the DeepSeek Harness anthropic route** — the
direct adapter already carries the synchronous reservation, measured usage,
run-budget checks, live-run guards, and error classification the loop needs,
while the harness route's launch options are neither enforced nor forwarded
and its usage extraction is untested against a model.

- Tools are advertised from the **registered typed tools narrowed by the
  launch allowlist** (`zod` input schemas become JSON Schema before the first
  request; a schema with no JSON Schema form fails the launch). Harness-native
  names (`read`, `web_search`, …) are not executable in this runtime and are
  never advertised; if the model calls one anyway, the reply is an error tool
  result, not a denial. The tools themselves (fetch, search, read) are
  PB-063's; this card is the loop.
- Before every tool call the runtime re-checks **the role policy and the
  launch allowlist** (in that order). A denied call is recorded
  (`runtime.denials` and the mirror recorder) and returns an error tool
  result, so the conversation continues honestly — the tool never ran. Model
  input is validated against the tool's schema before execution; a failing or
  unserializable tool result comes back as a fixed-text error result, with no
  tool internals or error text exposed to the model. A denial that cannot be
  recorded (recorder failure) aborts the launch, fail closed.
- Every loop bound is REQUIRED on this path: `maxRequests`, `maxToolCalls`,
  `maxTotalTokens`, `maxTotalCostUsd`, and `maxElapsedMs` (the wall-clock
  deadline). Each is checked before the turn or tool call it would allow, and
  reaching one stops the loop with a `budget-exceeded` failure that carries
  the usage spent so far — the run budget holds every turn's measured usage.
  `maxTotalCostUsd` and `maxTotalTokens` hold at the next turn's
  reservation: a turn is sent only when what the launch has spent plus that
  turn's reservation fits, so a launch never ends a whole turn over its limit
  (before the code review fix it only had to start under it).
  `maxToolCalls` counts the `tool_use` blocks processed (executed or denied
  alike), so a denial loop cannot spin either. A tool call itself runs under
  the launch's remaining wall clock, so a hung tool stops at the deadline
  instead of hanging the launch. On the text-only path the loop bounds are
  accepted but ignored: a text launch makes exactly one request, which the
  runtime's own caps (one request, $1, $5) already bound.
- Every turn is reserved against the run budget **over the whole conversation
  so far**, and its measured usage is recorded afterwards; the budget's
  totals are the sum of the turns. A per-launch `maxRequests` does not
  replace the runtime's own request and cost caps — both apply, and the
  default configuration still allows one request per runtime, so a tool loop
  must be raised deliberately. The Lead command (PB-069,
  `src/orchestration/lead-command.ts`) raises them the way the evaluation
  runner does: request cap and cost ceiling from the authorization, 4,096
  output tokens per turn, 300 seconds, and 32,768 input bytes from
  `LEAD_RUNTIME` in `src/orchestration/lead-launch-limits.ts`, and its
  launches carry every loop bound from `LEAD_LAUNCH` there.
- The run budget the adapter records into is the caller's. In the Lead
  command it is `LeadRunBudget` (`src/orchestration/lead-run-budget.ts`): the
  Lead's plan-backed budget and the support reviewer use the same object, so
  each turn is recorded once, there, and its `remaining()` reports no room
  once the authorization's `maxRequests` model requests are spent, which
  makes the adapter refuse the next request before sending it. The runtime's
  own `reservedCostUsd` counts against `maxTotalCostUsd`: each request is
  reserved before it is sent and, since PB-072, settled to its measured cost
  once the provider reports usage (a request with no reported usage keeps its
  reservation). A refusal partway through a launch, after earlier turns were
  sent, carries their usage (`RunBudgetRefusal.usageSoFar`), so the caller
  can tell spent work from a launch that sent nothing.
  A launch whose turn fails after it was sent reports the launch's usage on
  its `ClaudeRequestError`: the earlier turns plus the failed turn's measured
  usage, or, when the failed turn reported none, no token or cost fields
  (unknown, never the earlier turns alone as if the failed turn cost
  nothing). The loop observer's failed-turn observation carries the turn's
  own usage and this launch total separately (`launchUsage`; code review
  fix).
- The `maxInputBytes` cap applies before every turn to the system prompt, the
  tool definitions, and the whole message history. **Decision recorded
  (PB-062): an overflowing conversation is refused (`budget-exceeded`),
  never truncated.** Tool results are serialized JSON; a tool that returns
  megabytes ends the conversation at the cap rather than being clipped.
  PB-069 keeps the cap at 32,768 for the first research run and makes the
  research tools fit it instead: `read` and `web_fetch` reply with one
  bounded window of the text (about 4,000 bytes) and say where the next
  window starts, and a per-launch reply allowance shrinks replies to what
  the conversation can still hold (`src/tools/text-window.ts`).

PB-035 document research and PB-037 scouts request file/web tools, and since
PB-065 every specialist runner launches on this loop: the site-parcel
researcher (PB-031), the document researcher (PB-035), the planning-history
researcher (PB-036), and the case scouts (PB-037) each launch with every loop
bound, sized from the runner's own PB-014 budget by
`specialistLaunchLimits` (`src/orchestration/specialist-launch-limits.ts`), and
each is proven on this adapter over a stub transport with its valid result
accepted (`tests/integration/claude-research-agents.test.ts`; the land-use and
physical-services specialists already had such tests). The Workspace Lead's
own research command (`npm run lead:run`) runs on it since PB-069; see
[workspace-lead.md](workspace-lead.md).

## Cost control and durable smoke-test guard

Defaults: one request, 2,048 output tokens, 30 seconds, $1 maximum estimated
request cost, and $5 maximum cumulative estimated cost. All are validated and
can be lowered; allowed upper bounds are explicit in `ClaudeConfig` (16,384
output tokens and 300 seconds at most; 300 since a Lead launch of five
4,096-token turns plus a retried 429/529 did not fit 120). Every request sends
`output_config: { effort: "low" }`: omitted, the model thinks at effort `high`,
and thinking tokens count toward `max_tokens`. The cache counts and
`server_tool_use` in the reported usage may be `null`; `null` counts as none.

Preflight reserves one token per UTF-8 input byte plus 1,024 framing tokens at
twice the input rate, plus the output cap. This is a conservative estimate,
not a tokenizer guarantee, provider-side dollar cap, or a limit on other users
of the team's shared key. Reservations and request counts are charged
synchronously before HTTP, so concurrent calls cannot reuse the runtime's own
allowance. A reservation is settled to the measured cost when the provider
reports usage, and kept when it does not (invalid responses, HTTP errors,
timeouts). Unknown usage is never counted as zero. Measured cost above the
reservation raises the accounting and rejects the response.

### Run budget (PB-014)

Pass a `budget` (PB-014's `BudgetController`, or anything with its
`remaining()` and `record()` shape) to the runtime and every request is
checked against it before anything is sent: the reservation must fit the
remaining cost and tokens, and the request's timeout is clamped to the
remaining elapsed time, refusing when none is left (`budget-exceeded`,
nothing sent, nothing recorded). The run budget learns a request's cost only
after its reply, so the runtime also subtracts the reservations of its
requests still in flight: launches running at once on one runtime (case
scouts use `Promise.all`) cannot all pass the check against the same
remaining budget. Runtimes sharing one budget do not see each other's
requests in flight. After the request the budget learns what it
cost: the provider's measured tokens and estimated cost when it reported
usage, otherwise the reservation's token counts and cost. Unknown usage is
never recorded as zero. A valid response whose recording still crosses a run
limit (in practice only elapsed time, since cost and tokens were checked
against the reservation) is reported as a `budget-exceeded` failure that
carries its usage. The adapter's own caps stay in force beside the run
budget; they bound one runtime instance, the budget bounds the run.

```ts
const budget = new BudgetController(resolveBudgetLimits({ maxEstimatedCostUsd: 5 }));
const runtime = new ClaudeHarnessRuntime(root, { apiKey, budget });
```

The smoke command adds a cross-process guard at the repository root:

- `.claude-smoke-attempt.json` is created exclusively and flushed **before**
  HTTP. It contains model, request hash, caps, reservation and time; no key or
  source text. An existing attempt prevents another paid call, including after
  a crash, timeout or a different working directory.
- `.claude-smoke-receipt.json` records validation status and available measured
  usage afterward. These are local ignored audit files, not research evidence.
- No reset/force flag is offered. Keep the attempt and reconcile uncertain
  usage before deliberately authorizing another test. Deleting these files or
  using another checkout bypasses this local guard and is outside its protection.

## Decision record: two Claude paths

Recorded November 1, 2026. Main carries Olivia's harness Anthropic route
(`src/harness/anthropic-route-patch.ts`, PR #45); this branch carries the
direct adapter above. Both read the same `ANTHROPIC_API_KEY`. They are kept,
and they serve different purposes:

|                            | Harness `anthropic` route                                                             | Direct adapter (this doc)                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Reaches the model through  | DeepSeek Harness multi-provider adapter                                               | Native `fetch` to the Messages API                                                            |
| Tools                      | The harness's tools; web tools stay on the DeepSeek route and need `DEEPSEEK_API_KEY` | Registered typed tools via the PB-062 bounded loop; harness-native tools are never advertised |
| Per-delegation limits      | Accepted by the interface, not forwarded                                              | Enforced: output tokens, elapsed time, input bytes                                            |
| Usage and cost             | Best-effort from harness events; cost not computed                                    | Provider-reported usage; estimated cost reserved before and charged after                     |
| Run budget (PB-014)        | Not connected                                                                         | Connected through `budget` (above)                                                            |
| Retries, caching, fallback | Harness behaviour                                                                     | 429/529/5xx retried twice within the deadline (above); no caching or fallback                 |
| Used by                    | `workspace:example --live` (demonstration skeleton)                                   | The first real run's synthesis calls (PB-032 packets, PB-043 driver)                          |

**Decision.** The first real run (Deliverable 6) uses the direct adapter for
its few text-only synthesis calls, because the sources are saved and need no
tools, the per-request and per-run ceilings are enforced locally, and the run
record needs provider-reported usage with an estimated cost. Tool use now
also lives on the direct adapter (PB-062's bounded loop, above), recorded as
the route decision on that card: the reservation, measured usage, budget, and
live-run guards already existed here, while the harness route would have
needed all of them rebuilt. The harness route remains the path for DeepSeek
models and for autonomous source discovery after that. Neither path is
merged into the other; reconciling them is a per-purpose choice. One open
item on the harness side: its README example still names a dated Haiku id
(`claude-haiku-4-5-20251001`); the direct adapter pins `claude-sonnet-5-5`
and `claude-haiku-5-5`.

## Commands

```sh
pnpm claude:smoke                 # default: no HTTP, no credentials, no ledger writes
pnpm claude:smoke --dry-run       # same cost/limit plan
pnpm claude:smoke --live          # future explicit opt-in; consumes the one attempt
```

The live test has **not been run**. Check with teammates before spending shared
credits. It uses a short synthetic setback passage, expects one schema-valid
ResearchPacket with exact fixture provenance, and verifies the known answer.
It does not measure research quality and never writes to PB-021 evidence.

Credential-free tests inject a fake HTTP transport; they cover request wiring,
model routing, permissions/depth, cost limits, concurrency, invalid output,
usage preservation, missing credentials, timeout, cancellation by `close()`,
HTTP status classification, run-budget preflight and recording (measured
usage, the reservation when usage is unknown, a crossing after a valid
response), and durable rerun prevention.
On Windows where Vite's default config bundler cannot spawn a process, use:

```sh
node node_modules/vitest/vitest.mjs run tests/harness/claude-adapter.test.ts tests/harness/claude-smoke.test.ts --configLoader native --pool threads
```
