# Adding a typed tool

Tools are the deterministic building blocks agents call: calculators,
validators, extractors. This guide walks through adding one.

## 1. Decide which kind of tool you are adding

| Kind                  | Runs where                          | Model-visible?                                                                                                                                                                          |
| --------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In-process typed tool | In this process via `execute`       | On the Claude route, yes: PB-062's bounded loop advertises registered typed tools narrowed by the launch allowlist, re-checking permission per call. Otherwise called by pipeline code. |
| Shell-backed script   | Harness sandbox via the `bash` tool | Yes on the DeepSeek route — the supported path for new agent-callable tools there                                                                                                       |

On the Claude route, making a tool model-callable is now registration plus an
allowlist entry: the loop never advertises harness-native tools, so an
application typed tool is the only way a model reaches a tool there.

## 2. Define the tool

Create `src/tools/<name>.ts`:

```ts
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';

const Input = z.strictObject({
  frontYardFt: z.number().positive(),
  requiredSetbackFt: z.number().positive(),
});

const Output = z.strictObject({
  fits: z.boolean(),
  slackFt: z.number(),
});

export const setbackCheck: TypedTool = {
  name: 'setback_check',
  description: 'Check whether a front yard satisfies the required setback.',
  inputSchema: Input,
  outputSchema: Output,
  async execute(raw) {
    const input = Input.parse(raw);
    const slackFt = Math.round((input.frontYardFt - input.requiredSetbackFt) * 100) / 100;
    return Output.parse({ fits: slackFt >= 0, slackFt });
  },
};
```

Rules:

- `name` is lowercase `snake_case` — it must match
  `HarnessToolName` in `src/harness/tool-permissions.ts`.
- `mutability` is required: one of `TOOL_MUTABILITY_CLASSES`
  (`read-only`, `task-scoped-write`, `canonical-write`, `planning-write`,
  `control`, `administrative`). A tool without a valid class fails
  registration, and a `canonical-write` tool is grantable to no role —
  canonical writes belong to deterministic services.
- Deterministic only: no clock, no network, no model. The one exception is
  the PB-063 network read tools (`web_fetch`, `web_search`), which exist to
  cross the network and must go through the shared guard in
  [src/tools/guarded-fetch.ts](../src/tools/guarded-fetch.ts) — public
  addresses only, re-checked redirects, a content-type allowlist, and a byte
  cap; never open your own connection in a tool. Fetched bytes go to the
  injected capture sink before any content is returned (PB-064's seam).
- Always `Output.parse` the return value so the pinned shape is enforced.
  Model-facing refusals are returned as data with a reason from a closed
  enum — never throw provider or site text at the model.
- New tools are denied for every role until a role's allowlist in
  `src/harness/tool-permissions.ts` grants them (default deny).

## 3. Register it

```ts
runtime.registerTool(setbackCheck);
```

Registration rejects duplicate names and checks the schemas are parseable;
a bad tool fails at registration, never mid-run.

The research tools are registered per run by the run code: for the Lead
command that is `prepareLeadRun` in `src/orchestration/lead-command.ts`
(PB-069), which binds the PB-064 capture store as the sink and one reply
allowance per launch, then checks before anything is sent that every role's
allowlisted tool is registered and permitted. A tool whose reply can be
long must reply in bounded windows (`fitWindowedReply` in
`src/tools/text-window.ts`): a Claude tool launch holds every reply in a
conversation capped at 32,768 bytes, and an overflowing conversation is
refused, not clipped.

## 4. Test it

Add `tests/tools/<name>.test.ts` pinning at least: one accepted input, one
rejected input, and one exact output value. Run `pnpm test`.

## 5. If agents should call it through the shell

1. Write the deterministic script under `src/tools/scripts/` (or expose the
   calculation through a small CLI).
2. Document its exact stdin/stdout contract in the tool's description.
3. Add the tool name to the roles that need it in
   `src/harness/tool-permissions.ts`.
4. Note in the packet-facing docs that the agent's evidence must cite the
   script's deterministic output (derivation `computed-by-tool`).
