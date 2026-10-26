# Status report 8 implementation record

Local work, October 26, 2026. No live Claude requests or other paid API calls
were run. The live smoke test is deferred so Ian can coordinate shared-credit
use with teammates. No real API key was read or used during implementation.

## Branches

| Local branch                       | Base / purpose                                                                                                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `feat/pb-038-claude-integration`   | `358aa46` (`origin/main`); text-only Claude adapter, model configuration, usage/cost checks, persistent one-attempt smoke test, documentation and 34 offline tests. Feature commit `2ffa6cb`. |
| `feat/pb-032-land-use-preparation` | Same main; role, prompt, one-field assignments, source/conflict/uncertainty validation, dependency notes and 12 tests. Feature commit `0f845f2`.                                              |
| `integration/claude-land-use`      | Combines both topic branches without changing local main; adds two tests exercising land-use requests through the Claude adapter with fake HTTP. Current review checkout.                     |

All branches are local. No fetch, push, PR, remote merge, Trello completion,
or teammate message was performed. The two topic branches can be reviewed
independently. The combined branch contains the cross-feature test and this
record in addition to both features.

## What is implemented

**PB-038:** `src/harness/claude-adapter.ts` implements `HarnessRuntime` using
the Messages API with native fetch. All HTTP in tests is injected and simulated.
`claude-config.ts` validates two priced model IDs, optional role overrides, input
and output bounds, deadline, request count, and cost ceilings. Sonnet is the
baseline; Haiku is an available comparison candidate. No benchmark or automatic
switch to a cheaper model is claimed.

The adapter reuses existing role permission and delegation checks, refuses
nonempty tool requests, sends bounded text, validates completion/usage, and
returns the existing result shape. Invalid structured output preserves measured
usage. Timeout/transport failures retain their conservative reservation. There
are no SDK retries, server tools, subprocesses, or model-driven file writes.
No new dependency was installed or added.

**Small-test preparation:** `src/harness/claude-smoke.ts` defines a synthetic
setback passage and expected ResearchPacket. `scripts/claude-smoke.ts` defaults
to a no-network plan; only an explicit future `--live` uses the key. A durable,
exclusive attempt file is flushed before the request and blocks reruns. A
separate receipt records usage and validation outcome. Neither becomes research
evidence. The observed dry-run reservation is $0.031736, compared with a $1
estimated request ceiling and $5 overall allowance; actual spending was zero.
This is local estimated-cost control, not a provider-enforced account cap.

**PB-032:** `src/agents/land-use.ts` defines the specialist instructions;
`src/orchestration/land-use.ts` builds an assignment-bound depth-1 request and
validates its proposed packet. It preserves caller-supplied sources, exact
quotations, locators, evidence IDs, authority treatment and stated effective
dates. Conflicts cannot select a winner. Missing evidence requires a limitation
and open question; unresolved applicability also requires legal counsel. The
validator checks consistency with the supplied evidence, not its truth or legal
validity. The current contract forbids model-created facts or classifications.

## Verification

All commands ran inside the existing sandbox. Existing installed tools were
invoked directly: pnpm's automatic dependency check attempted a network install,
so direct entry points avoided changing dependencies. Vitest's default config
bundling hit a sandbox subprocess restriction; its supported native config
loader and thread pool ran the suite without elevating permissions.

| Check                                                                          | Observed result                                                                       |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`               | Pass                                                                                  |
| `node node_modules/typescript/bin/tsc -p tsconfig.build.json`                  | Pass                                                                                  |
| `node node_modules/eslint/bin/eslint.js .`                                     | Pass                                                                                  |
| `node node_modules/prettier/bin/prettier.cjs --check .`                        | Pass                                                                                  |
| `node node_modules/vitest/vitest.mjs run --configLoader native --pool threads` | 772 passed, 17 failed, 3 skipped/pending; 792 total                                   |
| Four new test files                                                            | All 48 passed: adapter 27, smoke controls 7, PB-032 12, cross-feature 2               |
| Reproduce affected tests at unchanged main                                     | The exact same 17 failed test names reproduced; no new failures in the combined suite |

The 17 pre-existing failures are in `verify-installation.test.ts` (10),
`no-delegation-patch.test.ts` (3), `typed-writers.test.ts` (1), and
`lead-resume.test.ts` (3). Failures include blocked subprocess spawning,
symlink permissions, and existing resume lock/path assertions on Windows.
The affected baseline run passed 61 tests and failed those 17. Local machine
reports are under ignored `tmp/status8-main-baseline.json` and
`tmp/status8-final-tests.json`. GitHub CI for these new branches was not run.

## Remaining work

- Coordinate the paid smoke test with teammates; recheck current prices/model
  availability, configure the key locally, and explicitly opt into one live call.
- Implement and permission-test a Claude tool loop before using PB-035/PB-037
  document/web workflows. Broader workflows need shared durable budget handling;
  the adapter's in-memory budget is per runtime and the durable guard is specific
  to the smoke command.
- Connect PB-032 to PB-028's verified lookup outputs and the pending PB-029
  interface, bind the chosen field to the stakeholder request in the Lead,
  and implement explicit PB-021 adoption. Review authority/applicability
  classifications and run representative property evaluations.
- Publish/review branches and inspect GitHub CI before treating them as merged
  or marking the cards complete.

See [Claude implementation details](claude-integration.md) and
[land-use contract and dependency review](land-use-agent.md).
