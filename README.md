# Prebreak

An entitlement-research pipeline for real-estate development, built on
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

This repository is a **tested foundation**: shared schemas, deterministic
workspace initialization, bounded-orchestration configuration, and a
harness-independent adapter. PB-003 adds standalone research-request intake
using PB-005's fully validated catalog, with PB-004's finding/result schemas
available through the shared schema exports, PB-009 adds the internal
[document manifest](docs/document-manifest.md) built from a validated
request's document references, and PB-010 initializes the durable
[stakeholder research workspace](docs/stakeholder-workspace.md) from both.
PB-019 through PB-021 add validated
[research result export](docs/research-result-export.md), bounded
[document extraction](docs/document-extraction.md), and an immutable
[evidence store](docs/evidence-store.md). The Phase 3 stage set adds
conditional [document dispatch](docs/document-dispatch.md),
[conditional OCR](docs/document-ocr.md) around an injectable engine adapter,
and deterministic
[subject-location normalization and jurisdiction proposals](docs/subject-location.md),
and [parcel assessor lookup](docs/parcel-assessor.md), and
[GIS and physical site lookup](docs/site-gis.md) over parcel-matched layers.
PB-035 adds the [Documents and Title Research Agent](docs/document-research.md):
a bounded read-only specialist that interprets confirmed documents through the
Workspace Lead's delegation model and returns validated proposals. PB-037 adds
configurable [Case Scout agents](docs/case-scouts.md): the Lead launches
narrowly scoped discovery scouts — per-assignment question, field IDs, tool
allowlist, and budget — that return validated `ScoutFindings` proposals for
review. PB-031 adds the [Site and Parcel Research Agent](docs/site-parcel-research.md):
a bounded read-only specialist that interprets the saved subject, PB-024
jurisdiction proposals, PB-025 parcel-assessor proposals, and PB-026
parcel-matched GIS layers into validated parcel, ownership, jurisdiction, and
physical-site packets — with GIS-scoped fields carrying values only from
parcel-matched PB-026 sources, and staying explicitly unavailable when
PB-026 has not run. PB-032 adds the [Land Use and Legal Controls Agent](docs/land-use-agent.md):
a tool-free specialist that reads PB-028's zoning candidates and PB-029's
quoted provisions for one `land_use.*` or `standards.*` field at a time,
keeps quoted passages as evidence rather than values, may draw a verbatim
reading from a binding passage, and whose validated packet is adopted into
PB-021 explicitly; `pnpm land-use:example` runs it on fixtures with a
scripted runtime. PB-034 adds the [Physical Conditions and Services Agent](docs/physical-services-agent.md):
a tool-free specialist that carries PB-027's outcome for one `physical.*`
or `services.*` field into a validated packet (evidenced or conflicting from
supported candidates, not-found with the search cited, unavailable with the
holding source cited, requires-document naming the customer document), never
reading the absence of a source as the absence of a condition; `pnpm
physical-services:example` runs it on fixtures with a scripted runtime. PB-038 adds deterministic
[claim verification](docs/claim-verification.md): a read-only service that
re-proves each stored proposal against the PB-020/PB-023 artifacts it cites
and returns an internal verdict — `verified`, `unsupported`, `contradicted`,
or `unverifiable` — as an immutable, content-addressed record under
`verification/`. Verification re-proves retrieval, quotation, and form on
its own; the semantic "does this passage support this field" question is an
injected, bounded reviewer boundary, so without one nothing is ever
`verified`. Research execution, resume, and producing/exporting completed
results remain separate tasks. Prebreak owns final dossier assembly and
publication.
See [the request contract](docs/research-request.md) for the current engine boundary.

PB-045 adds an opt-in [direct Claude text-only runtime and connection-test preparation](docs/claude-integration.md).
`pnpm claude:smoke` prints a dry-run plan without contacting Claude. The live test
is deferred; model-driven file/web tools and full property runs are not enabled.
It reads the same `ANTHROPIC_API_KEY` as the harness `anthropic` route described
under "Run against the real model" below; the two paths differ in what they offer
(harness tools versus bounded text-only calls with local cost limits), not in setup.
The [Deliverable 4 summary](docs/deliverable-4.md) lists every card with its
status and docs, including [requested-field coverage](docs/field-coverage.md)
and the [execution budget](docs/execution-budget.md).
PB-030 adds [planning case and comparables search](docs/planning-history.md)
for the `history.*` fields. PB-042 adds the
[verified-release boundary](docs/verified-release.md): one entry point
assembles a comparison-ready PB-019 response from an eligible PB-021
evidence snapshot and returns it only after the contract, invariant,
completion, claim-verification, and audited-review gates pass — stopping
with a structured `review-unavailable` result at the PB-041 gate whenever no
review reader is injected (still the production default). PB-049 part B adds
the real audit reader over PB-041's published records
([docs/pb-049.md](docs/pb-049.md)), injected explicitly at the call site;
release succeeds only with a bundle built from real, hash-bound records.
PB-036 adds the bounded
[Planning History and Comparables Research Agent](docs/planning-history-research.md):
the Workspace Lead delegates interpretation of PB-030's verified artifact to
a read-only specialist, then parent-side validation distinguishes confirmed
decisions from recommendations, pending matters, and unstated outcomes;
preserves conflicts; and requires passage-grounded comparable relevance.
Validated results remain unverified PB-021 proposals, with no coverage or
export side effects.
PB-047 adds [saved-source resolvers for the Sanger case](docs/sanger-resolvers.md),
which run the lookup stages offline over the PB-046 bundle of real Fresno County records.
PB-043 adds the [evaluation runner](docs/evaluation-run.md): `pnpm build && pnpm
evaluation:run` takes every request in a case through PB-020, the lookup stages
on the case's resolvers, PB-039 ingestion, the PB-032 and PB-033 synthesis steps
(planned in the default dry run; launched only with a matching authorization
file), the fixed finding rules, the PB-019 result, and the PB-038 verification
record, and writes a validated `evaluation-run-1` record under
`tmp/evaluation/<caseId>/<runId>/` for PB-044 to score. The comparison system is
never executed; the record keeps a slot for the externally supplied reference.
PB-048 adds [structured diagnostics, checkpoints, and recovery](docs/diagnostics.md):
every orchestration boundary emits validated `diagnostic-event-1` events with
normalized errors and stable codes to `diagnostics/events.jsonl`, the Lead and
scouts publish content-addressed `checkpoint-1` records, and
`pnpm observability:example` demonstrates failure, resume, parallel isolation,
redaction, and honest terminal limitations end to end — credential-free.
Setting `LANGFUSE_PUBLIC_KEY`/`LANGFUSE_SECRET_KEY` additionally exports the
same events to a shared Langfuse trace UI (opt-in, redacted, fail-open).

## Quickstart: run and test on your machine

Everything below runs on macOS and Linux (Windows works through the
harness's PowerShell stack, but this repo is developed on macOS/Linux).

### 0. Prerequisites

- **Node.js >= 22.19.0** — check with `node --version`. Older versions fail
  verification with a clear message.
- **pnpm 11.7.0** — check with `pnpm --version`. Install with:

  ```sh
  npm install -g pnpm@11.7.0
  ```

### 1. Install dependencies

```sh
git clone <repo-url> && cd prebreak   # or your checkout location
pnpm install
```

The first install takes a minute and builds a few native addons the harness
needs (approved via `allowBuilds` in `pnpm-workspace.yaml`).

### 2. Verify the harness installation

```sh
pnpm verify:harness
```

Every line should start with `PASS` and the command should end with
`DeepSeek Harness verification passed`. This needs **no API key and no
network**. It checks Node's version, the exact `0.1.5-rc.2` pin, the
composed headless profile, all nine required capabilities, the
`workspace-write` sandbox, and a clean SDK-profile boot.

### 3. Run the tests

```sh
pnpm test
```

Tests across 9 files, in a few seconds. **Tests never need an API key**
— the orchestration tests use the credential-free mock runtime.

### 4. Run the system (example workspace end to end)

```sh
pnpm workspace:example
```

This creates `tmp/example-workspaces/example-project/` (gitignored), seeds
it with the labeled development catalog fixture, and runs the Workspace Lead
skeleton end to end: it inspects the workspace, writes a research plan,
launches one depth-1 demonstration subagent, and writes the run record.
Expected tail of the output:

```
inspection valid:  true
skeleton run:      completed (run-…)
packet status:     not-researched
run record:        …/tmp/example-workspaces/example-project/audit/audit-draft.json
```

Inspect the generated workspace:

```sh
cat tmp/example-workspaces/example-project/workspace.json
cat tmp/example-workspaces/example-project/plan/research-plan.json
cat tmp/example-workspaces/example-project/audit/audit-draft.json
```

### 5. Run against the real model (optional)

```sh
cp .env.example .env      # then put your real DEEPSEEK_API_KEY in .env
pnpm workspace:example -- --live
```

`--live` boots the actual DeepSeek Harness runtime (sandboxed to the
example workspace, `workspace-write`) and makes **one small model call** for
the demonstration subagent. Without a key it exits with a clear error;
without `--live` nothing calls the model. The example workspace is
disposable scaffolding — delete `tmp/` whenever you like.

**Anthropic models instead of DeepSeek:** the harness's multi-provider
adapter is wired for an `anthropic` route
([src/harness/anthropic-route-patch.ts](src/harness/anthropic-route-patch.ts)),
so a live run can select a Claude model with your `ANTHROPIC_API_KEY`:

```sh
pnpm workspace:example -- --live --provider anthropic --model claude-haiku-4-5-20251001
```

Any Anthropic catalog model id works (`--model` is required for the route).
Web search stays on the DeepSeek route regardless, so with only an Anthropic
key the demo's model call runs but web tools do not.

### 6. Daily development loop

```sh
pnpm typecheck   # strict TypeScript — must pass before you push
pnpm lint        # eslint
pnpm format      # prettier check (pnpm format:fix to autofix)
pnpm test        # vitest, watch mode: pnpm test:watch
pnpm build       # production build to dist/
```

All five must pass before merging. `pnpm lint:fix` and `pnpm format:fix`
autofix most issues.

## What this repository is (and is not)

- **DeepSeek Harness is developer-preview software** and iterates with
  compatibility-breaking changes. This repository pins it to exactly
  `0.1.5-rc.2` — the pin covers the whole `@deepseek-ai/dsh` package family
  (see `pnpm-workspace.yaml` `overrides`) so no part of the harness floats.
- **The adapter exists so the harness can be replaced.** All harness-specific
  imports live in `src/harness/`. Every other module programs against the
  application-owned `HarnessRuntime` interface in
  [src/harness/types.ts](src/harness/types.ts).
- **Agents propose facts; deterministic services own the canonical evidence
  ledger.** A `ResearchPacket` is a proposal with sources and exact support.
  Adoption into `evidence/*.jsonl` is a later, deterministic step that no
  agent can bypass.
- **No live model calls in tests.** The test suite and the example-workspace
  script use a credential-free mock runtime
  ([src/harness/mock-runtime.ts](src/harness/mock-runtime.ts)).

## Project inputs

**Deliverable 3 entry point:** use the standalone research request, with task ID,
property/project context, requested field IDs, existing findings, and document
references. Run `corepack pnpm build` then `corepack pnpm workspace:research-example`
inside a sandbox for a credential-free intake demonstration using the supplied
example. This uses format `research-engine-1` and does not execute research.
See [the request contract](docs/research-request.md) for validation and handoffs,
and [the field catalog and findings](docs/findings-and-catalog.md) for the
catalog lookups and the result format.

**Legacy original-brief demo:**

The customer brief requires county + APN, target units, project type, and a
description. A known address and the sponsor's other optional fields are
accepted without requiring derived city/ZIP/location information. Application
metadata is added separately; unresolved site facts remain explicit unknowns.
See [the input contract](docs/input-contract.md) for the sponsor field mapping,
examples, validation choices, version-1 workspace migration, and sandbox test
commands. New workspaces use format version 2.

## Environment variables

Copy the example file and fill in real values. **Never commit `.env`.**

```sh
cp .env.example .env
```

| Variable (example names) | Used for                                                                                                                                          | Required for tests? |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `DEEPSEEK_API_KEY`       | Model calls, web search, web fetch in the harness runtime                                                                                         | No                  |
| `DEEPSEEK_BASE_URL`      | Optional endpoint override (e.g. a proxy)                                                                                                         | No                  |
| `ANTHROPIC_API_KEY`      | Claude models on either path: the harness `anthropic` route (`--provider anthropic`) or the direct text-only adapter (`pnpm claude:smoke --live`) | No                  |
| `DSH_PERMISSION_MODE`    | Harness sandbox mode; the adapter pins `workspace-write` itself                                                                                   | No                  |
| `DSH_HOME`               | Optional persistent harness home; the adapter defaults to a disposable one                                                                        | No                  |
| `LANGFUSE_PUBLIC_KEY`    | Optional Langfuse export of diagnostic events ([docs/diagnostics.md](docs/diagnostics.md)); without keys, diagnostics stay local                  | No                  |
| `LANGFUSE_SECRET_KEY`    | Langfuse secret key; **never commit** — enable the shared trace UI by setting both keys                                                           | No                  |
| `LANGFUSE_BASE_URL`      | Optional Langfuse API base (self-hosted or EU cloud; defaults to Langfuse cloud)                                                                  | No                  |

`.env` is loaded automatically by the example-workspace script. Only an
allowlisted subset of the parent environment reaches the harness child
process (`src/harness/profile-config.ts`).

## Where to add your code

### Directory map

| Directory            | What belongs here                                                                                                                                                        | Add tests in                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| `src/schemas/`       | Shared contracts: one Zod schema + exported type per document                                                                                                            | `tests/schemas/`                           |
| `src/orchestration/` | Workspace initialization, budget enforcement, the Workspace Lead                                                                                                         | `tests/workspace/`, `tests/orchestration/` |
| `src/harness/`       | **The only directory that may import `@deepseek-ai/*`** — adapter, profile config, tool policy and permission gates, denial recorders, installation checks, mock runtime | `tests/harness/`                           |
| `src/agents/`        | Specialist agent roles: system prompts, per-role notes                                                                                                                   | `tests/schemas/` (packets)                 |
| `src/tools/`         | Application-owned typed tools (deterministic)                                                                                                                            | `tests/tools/`                             |
| `src/calculations/`  | Pure deterministic calculators (setbacks, fees) — future ticket                                                                                                          | `tests/calculations/`                      |
| `src/evidence/`      | Deterministic evidence-ledger services — future ticket                                                                                                                   | `tests/evidence/`                          |
| `src/output/`        | Candidate/final output compilation — future ticket                                                                                                                       | `tests/output/`                            |
| `scripts/`           | CLI helpers (verification, example workspace)                                                                                                                            | exercised by `pnpm` scripts                |
| `tests/fixtures/`    | Shared test data (explicitly labeled; no production data)                                                                                                                | —                                          |
| `docs/`              | Contributor documentation                                                                                                                                                | —                                          |

Create a test directory if it does not exist yet; keep one `*.test.ts` file
per module under test.

### The one rule that matters

**`src/harness/` is the only code allowed to import DeepSeek Harness
packages.** Everything else programs against `HarnessRuntime`
([src/harness/types.ts](src/harness/types.ts)). If you find yourself
writing `from '@deepseek-ai/...'` outside `src/harness/`, stop and put the
logic behind the interface instead — that boundary is what keeps a future
harness upgrade to a single-module change.

### "I want to…" recipes

| Task                                 | Do this                                                                                                                             |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Add a shared document schema         | New file in `src/schemas/`, export from `src/schemas/index.ts`, test in `tests/schemas/`                                            |
| Add a deterministic calculator       | `src/calculations/<name>.ts` (pure function, explicit units), wrap as `TypedTool` if agents need it, test it                        |
| Add a typed tool                     | [docs/adding-a-tool.md](docs/adding-a-tool.md) — define in `src/tools/`, register via `runtime.registerTool`                        |
| Add a specialist agent role          | [docs/adding-an-agent.md](docs/adding-an-agent.md) — role + allowlist in `src/harness/tool-permissions.ts`, prompt in `src/agents/` |
| Add research-tooling or catalog rows | Extend `src/schemas/catalog.ts` consumers; production 139-row catalog lands in `coverage/catalog-139.json` (separate ticket)        |
| Add evidence-ledger behavior         | `src/evidence/` — deterministic services only; agents never write the ledger directly                                               |
| Add output compilation               | `src/output/` — deterministic, schema-validated reads of verified evidence only                                                     |
| Add a CLI helper                     | `scripts/<name>.ts` + a `package.json` script; no logic that tests depend on                                                        |

### Review expectations for new code

- strict `typecheck` clean, `lint` and `format` clean,
- tests for every new schema invariant, tool, and orchestration branch —
  runnable without credentials (use `MockHarnessRuntime`),
- no secrets, no generated workspaces (`tmp/`, `workspaces/`, `.dsh-home/`
  are gitignored), no new dependencies without discussion.

## Verifying DeepSeek Harness (details)

`pnpm verify:harness` checks, with **no credentials and no network**:

1. Node.js satisfies `>= 22.19.0` (clear failure otherwise),
2. `@deepseek-ai/dsh` is exactly `0.1.5-rc.2` (clear failure otherwise),
3. the headless profile composes (87 plugin rows at the pinned version),
4. every capability the pipeline needs is present: agent/session support,
   system prompt construction, workspace file access, filesystem search, web
   retrieval, shell-backed deterministic tools, task and goal tracking,
   subagent delegation, and sandbox/permission controls,
5. the headless profile boots with `DSH_PERMISSION_MODE=workspace-write` and
   its sandbox policy reads that variable (`--dump-config` shows the
   unevaluated policy, so enforcement inside a session is not verified here),
6. the SDK profile starts and shuts down cleanly.

When a harness launch fails, the FAIL line says why: blocked by the
environment (`EPERM`/`EACCES`, for example a sandbox that forbids child
processes), timed out, killed by a signal, or exited non-zero with its stderr.
Only the last one points at the harness or this repository's code.

## Current limitations

- **Research execution, extraction, resume, calculators, and external source
  retrieval remain unimplemented.** PB-005's full
  catalog loader is connected to intake; PB-004's result schemas are included.
  PB-038 adds deterministic [claim verification](docs/claim-verification.md)
  over stored document-anchored proposals, but claims citing sources outside
  the saved manifest stay `unverifiable` until PB-039, and nothing verifies
  without an injected support reviewer — PB-049 adds the opt-in
  [Claude support reviewer](docs/pb-049.md) for live evaluation runs
  (`--support-reviewer`); no reviewer ships by default, and dry runs never
  carry one. PB-042 adds the
  [verified-release boundary](docs/verified-release.md): the production path
  assembles and validates a PB-019 response through every contract,
  invariant, completion, and claim-verification gate, then stops honestly
  at the PB-041 audit gate (`review-unavailable`, candidate preserved)
  whenever no review reader is injected. PB-049 part B adds the real reader
  over PB-041's published audit and review records
  ([docs/pb-049.md](docs/pb-049.md)): with the adapter explicitly injected,
  release succeeds only on a bundle built from real, hash-bound records
  whose verdicts pass — a missing, mismatched, tampered, or non-passing
  record set still fails closed at the same gate. The end-to-end production
  path is complete for audited evidence; research planning/routing remains
  future work. The legacy mock workspace uses an
  explicitly labeled two-row development fixture. Prebreak owns final dossier
  assembly and publication.
- **Role permissions are enforced at the application's tool boundary, with a
  documented residual risk.** Every role has an explicit allowlist
  ([docs/tool-permissions.md](docs/tool-permissions.md)); denied calls are
  recorded and never executed. Harness-native tools inside a live model
  session cannot be intercepted per-call on the pinned harness version —
  bounded today because no default policy grants any mutating
  harness-native tool.
- The Workspace Lead is a **skeleton**: it initializes/inspects the
  workspace, writes a placeholder plan, launches exactly one demonstration
  subagent at depth 1, and records the run. Round-based research is future
  work.
- Typed tools are registered application-side; making a brand-new tool
  model-callable requires a harness plugin row (the supported path today is
  shell-backed scripts via the `bash` tool). See `docs/adding-a-tool.md`.
- Token/cost reporting is best-effort: the harness SDK does not guarantee
  per-run usage on the wire at `0.1.5-rc.2`, so measurements stay optional
  and elapsed time/tool-call counts are always present.
- "No deeper delegation" inside the model's own tool use: the adapter launches
  the harness with a profile patch (`src/harness/no-delegation-patch.ts`)
  that disables every agent-starting tool row (`subagent`, `subagent_fork`,
  `workflow`, `ralph`, and the child-control tools). `verify:harness` checks
  the composed configuration (`delegation-tools-disabled`) without
  credentials. That a live session really lacks those tools rests on the
  pinned loader's documented `disabled` behavior, and has not been checked
  with a model run. The orchestration layer still enforces depth and records
  observed child sessions.
- Live model execution requires `DEEPSEEK_API_KEY` and is not exercised by
  automated tests by design. Harness process-boot checks also require a sandbox
  that permits restricted child processes; six checks remain blocked in
  the current Windows sandbox. See [PB-003 validation](docs/pb-003-validation.md).

## Assumptions made during setup

- The harness is consumed via its shipped `sdk` profile (JSON-RPC over
  stdio, `dsh-base` tool set) — the supported embedding surface of
  `@deepseek-ai/dsh-sdk-client` — rather than by forking harness internals.
- The harness CLI's transitive internal packages use caret ranges; the pin
  is enforced for the whole `@deepseek-ai/dsh*` family through pnpm
  overrides so the runtime matches the released `dsh-v0.1.5-rc.2` snapshot.
- `workspace-write` is the default sandbox mode for all runs; stricter
  (`read-only`) or looser (`danger-full-access`) modes are explicit caller
  choices recorded in configuration.
