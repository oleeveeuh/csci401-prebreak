# Architecture

For Deliverable 3, [PB-003's request intake](research-request.md) is the new
standalone engine boundary. Its task-scoped `research-engine-1` workspace is
separate from the legacy project/workspace skeleton described below. Connecting
research execution and resume to the new layout remains a follow-up task.
[PB-009's document manifest](document-manifest.md) turns the request's document
references into path-safe, hash-stamped entries for later stages, and
[PB-010's stakeholder workspace](stakeholder-workspace.md) initializes a
durable task-scoped workspace from both.

## Overview

Prebreak is a workspace-based research pipeline. One **project run** gets
one deterministic **workspace** on disk. A **Workspace Lead** plans
research, delegates bounded tasks to specialist agents, collects structured
**Research Packets**, and records a durable **RunRecord**. DeepSeek Harness
supplies the agent loop, sessions, workspace access, tools, permissions,
task tracking, and subagent machinery; everything Prebreak-specific —
schemas, orchestration policy, evidence contracts, deterministic
computation — lives in this repository.

```
┌────────────────────────────────────────────────────────────┐
│  application-owned (must not import the harness)           │
│                                                            │
│  schemas/        contracts: ProjectInput … RunRecord       │
│  orchestration/  workspace init, budget, Workspace Lead    │
│  agents/         specialist roles (prompts, policies)      │
│  tools/          typed deterministic tools                 │
│  evidence/       ledger services (future ticket)           │
│  calculations/   deterministic calculators (future)        │
│  output/         candidate/final compilation (future)      │
└──────────────┬─────────────────────────────────────────────┘
               │ HarnessRuntime interface (src/harness/types.ts)
┌──────────────┴─────────────────────────────────────────────┐
│  src/harness/  (the only harness-dependent module)         │
│    deepseek-adapter.ts   DeepSeekHarnessRuntime            │
│    profile-config.ts     sandbox pin, child env, versions  │
│    tool-permissions.ts   per-role allowlists               │
│    verify-installation.ts installation checks              │
│    mock-runtime.ts       credential-free test double       │
└──────────────┬─────────────────────────────────────────────┘
               │ @deepseek-ai/dsh-sdk-client 0.1.5-rc.2 (exact)
┌──────────────┴─────────────────────────────────────────────┐
│  DeepSeek Harness runtime (`dsh --profile sdk`)            │
│  agent loop · sessions · tools · sandbox · subagents       │
└────────────────────────────────────────────────────────────┘
```

## Why the adapter

DeepSeek Harness is developer-preview software with compatibility-breaking
changes between releases. The application-owned `HarnessRuntime` interface
is shaped by what the pipeline needs (start a run, pin a workspace, provide
a system prompt, register typed tools, launch a bounded subagent, collect a
structured result, record session/failure metadata). If the harness is
upgraded or replaced, only `src/harness/` changes.

## Permission enforcement (PB-015)

Every agent role has an explicit tool allowlist; anything unlisted is denied
by default, recorded, and never executed. Enforcement is application-owned
and sits at the real tool-execution boundary: `run` and `launchSubagent` are
session gates (unknown or policy-less roles never start a session; a child's
allowlist may narrow, never exceed, its role policy), and `callTool` re-checks
permission immediately before a typed tool's `execute` runs. Both runtimes
share the same controller, so the mock enforces exactly what the live adapter
does. Denials are structured records (`who/what/why`, never contents or
arguments) kept in memory and mirrored to an injectable recorder such as
`audit/denials.jsonl`. Raw filesystem and shell tools (`write`, `edit`,
`str_replace_editor`, `bash`) are in no default role policy — agents write
only through typed, area-constrained tools — and canonical-write tools are
ungrantable to every role: promotion into `evidence/` and `output/` belongs
to deterministic services. See [tool-permissions.md](tool-permissions.md)
for the role × tool matrix, area ownership, and residual risks.

## How a run executes today

1. `initializeWorkspace` validates the caller's `ProjectInput` (a county/APN
   project brief plus application identity), refuses to overwrite, and writes
   workspace files atomically (`src/orchestration/workspace-initializer.ts`).
   Resolved site context is separate; omitted facts are saved as explicit nulls.
   See [the input contract](input-contract.md) for the format-2 migration.
2. A `HarnessRuntime` implementation is started against the workspace.
3. `runWorkspaceLeadSkeleton` validates the workspace, writes a placeholder
   plan from the catalog, launches exactly one depth-1 subagent, collects a
   schema-validated packet, and writes `audit/audit-draft.json`
   (`src/orchestration/workspace-lead.ts`).
4. The `BudgetController` bounds rounds, delegation depth (exactly one level
   beneath the Lead), tokens, tool calls, elapsed time, and estimated cost
   (`src/orchestration/budget-controller.ts`).

For a stakeholder research request (the `stakeholder-research-1` workspace),
the PB-016 Workspace Lead replaces step 3: each `runLeadStep` call plans or
revises, delegates one field, validates the returned Research Packet, and
saves its state, so repeated calls form the research loop. See
[the Workspace Lead](workspace-lead.md). The skeleton above stays for the
older workspace format.

## How the harness runtime is embedded

The adapter uses `@deepseek-ai/dsh-sdk-client`'s `DeepSeekHarness`, which
spawns `dsh --profile sdk` (JSON-RPC 2.0 over stdio) and performs the
`initialize` handshake with the workspace as the session cwd. The child
process runs **inside the workspace**, so the harness `dsh-base` sandbox
policy (`workspaceRoot: process.cwd()`) confines agent file writes to the
project workspace. The adapter pins `DSH_PERMISSION_MODE=workspace-write`
and passes a scrubbed, allowlisted child environment.

Key facts verified against the installed `0.1.5-rc.2` packages (not
assumed):

- profiles are composition layers over plugin rows; `dsh --dump-config`
  prints the composed tree (used by `verify:harness`),
- the shipped `sdk` profile serves the SDK protocol and binds stdin EOF to
  a clean shutdown — the credential-free start test,
- the base bundle mounts: `tool-fs`, `tool-fs-search`, `tool-web`
  (`web_search`/`web_fetch`), `tool-bash`, `tool-todo`, `tool-goal`,
  `tool-subagent`, `sandbox-policy`, `permission` presets, `system-prompt`,
  `agent-loop`, and durable JSONL session persistence under `$DSH_HOME`.

## Version pinning

- `package.json` depends on `@deepseek-ai/dsh` and
  `@deepseek-ai/dsh-sdk-client` at exactly `0.1.5-rc.2`.
- The harness's internal packages declare caret ranges among themselves, so
  `pnpm-workspace.yaml` `overrides` force **every** `@deepseek-ai/dsh*`
  package to `0.1.5-rc.2` (the list is enumerated; pnpm overrides do not
  support globs). The lockfile contains zero non-pinned harness versions.
- `src/harness/verify-installation.ts` fails loudly if the installed
  package or Node.js drifts from the required versions.

## Evidence ownership

Agents propose facts inside `ResearchPacket`s with exact supporting
passages, source records, derivation method, and conflicts. The canonical
ledger (`evidence/*.jsonl`) is owned by deterministic services (future
tickets) that adopt or reject proposals; verification re-runs deterministic
derivations before anything reaches `output/final.json`.
