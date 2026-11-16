# PB-045 (formerly PB-038): Claude integration and a bounded connection test

`ClaudeHarnessRuntime` implements the existing `HarnessRuntime` interface for
one text-only Claude Messages request per call. It adds no dependency and does
not replace the existing DeepSeek adapter. `createClaudeRuntimeFromEnv(root)`
selects it explicitly, reads `ANTHROPIC_API_KEY`, and parses `CLAUDE_MODEL` and
`CLAUDE_ROLE_MODELS`. The calling entry point loads its local `.env`; the runtime
itself does not search the filesystem for credentials.

## Model decision

Start with `claude-sonnet-5-5` for all roles, including the synthetic connection
test and future land-use interpretation. `claude-haiku-5-5` is an available
override for simple classification after comparison on known examples; no
quality comparison has been run. Configurable routing is not evidence that a
cheaper model meets the task's accuracy requirements. Extraction, validation,
evidence storage, and result export remain deterministic code.

For example, `CLAUDE_ROLE_MODELS={"document-scout":"claude-haiku-5-5"}` selects
Haiku for that role's **text-only** calls. It does not make the scout's web/file
workflow executable. Only the two explicitly priced model IDs are accepted.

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
- This first adapter supports **no model tools**. A nonempty subagent tool list
  fails before HTTP. No shell, file reader, web tools, automatic delegation,
  prompt caching, retry loop, or provider fallback is enabled.
- Explicit application `callTool()` still uses the existing permission gate;
  model-generated text never triggers it. The model cannot access the workspace.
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
  `subagent-failed`. `ClaudeRequestError.httpStatus` carries the code. None
  is retried and every one keeps its reservation. A request aborted by
  `close()` says so, distinct from a timeout.
- Usage is taken from the provider response, never from model-written JSON.
  Input, output, elapsed time, zero tool calls, and estimated USD are returned.
  Unexpected cache-write tokens are conservatively priced at the 1-hour rate;
  cache reads at base input price. No cache discount is assumed in preflight.

PB-035 document research and PB-037 scouts currently request file/web tools.
They cannot run against this adapter yet. A permission-controlled tool loop and
their Lead integration remain separate work. This is a provider connection
foundation, not completed live property research or the entire PB-045 card.

## Cost control and durable smoke-test guard

Defaults: one request, 2,048 output tokens, 30 seconds, $1 maximum estimated
request cost, and $5 maximum cumulative estimated cost. All are validated and
can be lowered; allowed upper bounds are explicit in `ClaudeConfig` (16,384
output tokens and 120 seconds at most). Every request sends
`output_config: { effort: "low" }`: omitted, the model thinks at effort `high`,
and thinking tokens count toward `max_tokens`. The cache counts and
`server_tool_use` in the reported usage may be `null`; `null` counts as none.

Preflight reserves one token per UTF-8 input byte plus 1,024 framing tokens at
twice the input rate, plus the output cap. This is a conservative estimate,
not a tokenizer guarantee, provider-side dollar cap, or a limit on other users
of the team's shared key. Reservations and request counts are charged
synchronously before HTTP, so concurrent calls cannot reuse an allowance.
Reservations are not refunded automatically, including after invalid responses,
HTTP errors, and timeouts. Unknown usage is never counted as zero. Measured
cost above the reservation raises the accounting and rejects the response.

### Run budget (PB-014)

Pass a `budget` (PB-014's `BudgetController`, or anything with its
`remaining()` and `record()` shape) to the runtime and every request is
checked against it before anything is sent: the reservation must fit the
remaining cost and tokens, and the request's timeout is clamped to the
remaining elapsed time, refusing when none is left (`budget-exceeded`,
nothing sent, nothing recorded). After the request the budget learns what it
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

|                            | Harness `anthropic` route                                                             | Direct text-only adapter (this doc)                                       |
| -------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Reaches the model through  | DeepSeek Harness multi-provider adapter                                               | Native `fetch` to the Messages API                                        |
| Tools                      | The harness's tools; web tools stay on the DeepSeek route and need `DEEPSEEK_API_KEY` | None; a nonempty tool list fails before HTTP                              |
| Per-delegation limits      | Accepted by the interface, not forwarded                                              | Enforced: output tokens, elapsed time, input bytes                        |
| Usage and cost             | Best-effort from harness events; cost not computed                                    | Provider-reported usage; estimated cost reserved before and charged after |
| Run budget (PB-014)        | Not connected                                                                         | Connected through `budget` (above)                                        |
| Retries, caching, fallback | Harness behaviour                                                                     | None                                                                      |
| Used by                    | `workspace:example --live` (demonstration skeleton)                                   | The first real run's synthesis calls (PB-032 packets, PB-043 driver)      |

**Decision.** The first real run (Deliverable 6) uses the direct adapter for
its few text-only synthesis calls, because the sources are saved and need no
tools, the per-request and per-run ceilings are enforced locally, and the run
record needs provider-reported usage with an estimated cost. The harness route
remains the path for giving agents the harness's tools (PB-035 document
research, PB-037 scouts) once a permission-controlled tool loop exists, and
for autonomous source discovery after that. Neither path is merged into the
other; reconciling them is a per-purpose choice, revisited when the tool loop
lands. One open item on the harness side: its README example still names a
dated Haiku id (`claude-haiku-4-5-20251001`); the direct adapter pins
`claude-sonnet-5-5` and `claude-haiku-5-5`.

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
