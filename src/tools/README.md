# Tools

Application-owned typed tools live here. A typed tool pairs a name, a
description, a Zod input schema, a Zod output schema, and (when it runs
in-process) a deterministic `execute` function
(`TypedTool` in `src/harness/types.ts`).

## Two kinds of tools

1. **Deterministic in-process tools** (calculators, validators) — implement
   `execute`. They must be pure functions of their input: same input, same
   output, no network, no model calls.
2. **Shell-backed deterministic tools** — a deterministic script the harness
   shell tool (`bash`) runs inside the workspace sandbox. This is the
   supported way to expose new _executable_ tools to the model in harness
   `0.1.5-rc.2`; brand-new model-callable tools otherwise require a harness
   plugin row (see `docs/adding-a-tool.md`).

## Registration

Tools are registered on the runtime (`runtime.registerTool`) so every run
records the tool inventory in its metadata. Registration validates the
schemas immediately — a bad tool fails at registration, never mid-run.

## Rules

- Deterministic only. Anything non-deterministic is an agent concern, not a
  tool.
- No DeepSeek Harness imports in this directory.
- Every tool ships with a test that pins its output format.
