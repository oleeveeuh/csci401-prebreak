# Prebreak — System Overview and Architecture (D7 Handoff, Doc 1 of 4)

Reflects main at a2e2342fa80f4841fa1ab0e9ab58682ec1c05121, 2026-12-06
20:47:24 -0800 (Pacific).

Purpose: give a new engineer, with no prior access to the team, a complete
and accurate picture of what Prebreak is, what the code actually does, how
one request flows through it, and the limits of what was delivered.
Canonical names referenced below are collected in
Appendix A at the end of this document.

## 1. Problem and audience

Entitlement research is the work of answering, for one parcel of land,
what a developer is legally allowed to build on it and what approvals that
would need. The answers are scattered across county parcel records, city
zoning codes, state overlays, environmental hazard maps, title reports, and
local development standards. A single site can touch dozens of authorities
and hundreds of documents.

Prebreak is the sponsor. They run an existing multi-agent pipeline whose
per-run cost is not stated in any repo doc or in the sponsor spec; the
sponsor's primary metric is accuracy, and hallucination is the main risk
(see the sponsor spec at `csci401-capstone-spec`, "Speed and model cost
should be recorded, but research accuracy and completeness are the
primary feedback"). The CSCI 401 team was asked to build an alternative
research engine the sponsor can compare to their own pipeline, piece by
piece, and adopt whichever components win.

The engine's user is an operator at a terminal, not an end customer. There
is no web app, no REST API, no database, and no hosted service. The output
of one run is a JSON file on disk, matching the sponsor's output contract,
with every reported value tied to a cited and saved source and every
unresolved field left open with a reason.

## 2. Features delivered (capability status)

Status: **working** (tested and reached by an entry point), **evaluation path only** (reached by `pnpm evaluation:run`, not `pnpm lead:run`), **built, not called** (exists and tested, but neither entry point reaches it).

| Capability                                                        | PB cards               | Status               |
| ----------------------------------------------------------------- | ---------------------- | -------------------- |
| Request intake and schema validation, 139-field catalog           | PB-002, 003, 005       | working              |
| Document manifest, workspace layout, field coverage               | PB-009, 010, 011       | working              |
| Budget controller and launch limits                               | PB-014, PB-072         | working              |
| Workspace Lead driver (`lead:run`) and specialist agents          | PB-015, 016, 017       | working              |
| Research tools (`read`, `web_search`, `web_fetch`)                | PB-076                 | working              |
| Evidence store (append-only, hash-chained), packet ingestion      | PB-038, PB-039         | working              |
| Claim verification and verification record                        | PB-038                 | working              |
| Standards extraction (`normalizeDevelopmentStandard`)             | PB-033                 | working (both paths) |
| Standards synthesis, deterministic density re-derivation          | PB-033                 | evaluation path only |
| Value-conflict detection and conflict-resolution recording        | PB-039                 | built, not called    |
| Field completion checks, assemblage acreage / max-units           | —                      | built, not called    |
| Refused-fetch recording and hand-supplied document path           | PB-076                 | working              |
| Run authorization gate and receipt; resume / retry                | PB-072, PB-017, PB-018 | working              |
| Output contract (`DossierPatch`, `ResearchOutput`) and validation | PB-019, 020, 021       | working              |
| Evaluation runner, run scoring, audit of a saved evaluation run   | PB-043, 044, 041       | working              |
| Support reviewer (final pass)                                     | PB-049                 | working              |
| CI (typecheck, lint, tests, build)                                | —                      | working              |

Six functions are built and tested but not reached by either entry point: `detectAndRecordValueConflicts` and `recordConflictResolution` (`<repo>/src/orchestration/packet-ingestion.ts:656,739`), `deriveAssemblageMaxUnits` (`<repo>/src/orchestration/field-completion.ts:219`), `readAssemblageAcres` and `calcMaxUnitsRatio` (`<repo>/src/calculations/acreage.ts:64,137`), and `checkFieldCoverage` (`<repo>/src/orchestration/field-completion.ts:63`). The two conflict-recording functions matter for the sponsor's "conflicts never silently resolved" rule; no source says whether leaving them unwired was deferred or out of scope.

`ingestDeterministicDensity` (`<repo>/src/orchestration/standards-stage.ts:192`) and `runStandardsSynthesis` (`<repo>/src/orchestration/standards-stage.ts:406`) are reached only from `pnpm evaluation:run`.

## 3. Diagrams

Four diagrams follow: the module architecture, the data flow, one Lead run, and the two
execution paths side by side. Each diagram is followed by a diagram key that lists every box
and arrow.

### 3.1 Module architecture (static import graph)

Purpose: show the shape of the codebase. Key takeaway: `src/orchestration`
is the hub; `src/schemas` is the shared contract everything depends on;
the Claude adapter (used by `lead:run`) and the DeepSeek adapter both
live under `src/harness` and are the only modules that touch external
model-provider interfaces.

#### Diagram

```mermaid
flowchart TB
  subgraph EP["Entry points (CLI scripts)"]
    direction LR
    sl["scripts/run-lead-research.mjs<br/>pnpm lead:run"]
    se["scripts/run-evaluation-case.mjs<br/>pnpm evaluation:run"]
  end
  subgraph DR["Drivers"]
    direction LR
    evalm["src/evaluation<br/>saved-source runner and scoring"]
    orch["src/orchestration<br/>Lead driver, packet ingestion,<br/>standards, verification"]
    outm["src/output<br/>output compilation"]
  end
  subgraph BB["Building blocks"]
    direction LR
    agents["src/agents<br/>specialist prompts and policy"]
    tools["src/tools<br/>model-callable tools"]
    documents["src/documents<br/>extraction and PDF handling"]
    evidence["src/evidence<br/>append-only evidence store<br/>and finding rules"]
    calculations["src/calculations<br/>deterministic math"]
    harness["src/harness<br/>model adapters"]
  end
  schemas["src/schemas  (Zod contracts)<br/>imported by tools, evidence, documents, agents,<br/>output, orchestration and evaluation"]
  deepseek(["@deepseek-ai/dsh-sdk-client<br/>imported only by deepseek-adapter.ts"])
  anthropic(["Anthropic HTTPS endpoint<br/>called by claude-adapter.ts"])

  sl --> orch
  se --> evalm
  evalm --> orch
  orch --> agents
  orch --> tools
  orch --> documents
  orch --> evidence
  orch --> calculations
  orch --> harness
  evalm --> evidence
  evalm --> documents
  evalm --> calculations
  calculations --> evidence
  harness ==> anthropic
  harness --> deepseek
  BB --> schemas
  DR --> schemas

  class sl,se entry
  class evalm,orch,outm found
  class agents,tools,documents,evidence,calculations,harness lib
  class schemas gate
  class deepseek,anthropic ext

  classDef default fill:#E8EEF7,stroke:#2F5D8C,stroke-width:1.5px,color:#14213D
  classDef entry fill:#FFF3D6,stroke:#B8860B,stroke-width:1.5px,color:#14213D
  classDef lib fill:#E6F2E6,stroke:#3C7A3C,stroke-width:1.5px,color:#14213D
  classDef found fill:#EFE6F7,stroke:#7B4A9E,stroke-width:2px,color:#14213D
  classDef ext fill:#F2F2F2,stroke:#777777,stroke-dasharray:5 4,color:#333333
  classDef gate fill:#FDE8E8,stroke:#B3261E,stroke-width:2.5px,color:#14213D
  classDef store fill:#E3F1F6,stroke:#1B6E8C,stroke-width:2.5px,color:#14213D
```

#### Diagram key

- Purpose: one picture for "where does X live". Readers should walk away
  knowing that `orchestration` integrates nearly everything, that
  `schemas` is at the bottom, and that the DeepSeek SDK is isolated to
  `harness`.
- Boxes (label — meaning — directory — group):
  1. `src/schemas` — Zod schemas and shared contracts — `<repo>/src/schemas/` — Foundation
  2. `src/tools` — model-callable tools — `<repo>/src/tools/` — Agent layer
  3. `src/evidence` — append-only evidence store and finding rules — `<repo>/src/evidence/` — Agent layer
  4. `src/documents` — document extraction and PDF handling — `<repo>/src/documents/` — Agent layer
  5. `src/calculations` — deterministic math (acreage, density) — `<repo>/src/calculations/` — Agent layer
  6. `src/agents` — specialist prompts and policy — `<repo>/src/agents/` — Agent layer
  7. `src/harness` — harness-independent adapter — `<repo>/src/harness/` — Runtime
  8. `src/orchestration` — Lead driver, packet ingestion, standards, verification — `<repo>/src/orchestration/` — Driver
  9. `src/output` — output compilation helpers — `<repo>/src/output/` — Driver
  10. `src/evaluation` — saved-source evaluation runner — `<repo>/src/evaluation/` — Driver
  11. `scripts/run-lead-research.mjs` — Lead-run CLI entry — `<repo>/scripts/` — Entry point
  12. `scripts/run-evaluation-case.mjs` — Evaluation CLI entry — `<repo>/scripts/` — Entry point
  13. `@deepseek-ai/dsh-sdk-client` — external SDK, imported only by `<repo>/src/harness/deepseek-adapter.ts` — npm — External
  14. Anthropic HTTPS endpoint — `https://api.anthropic.com/v1/messages`, called by `<repo>/src/harness/claude-adapter.ts` via raw `fetch` (no `@anthropic-ai/sdk` package) — HTTPS — External
- Arrows (solid = Node/TS import; one arrow is a network call):
  - `harness` → `@deepseek-ai/dsh-sdk-client` (import, confined to
    `deepseek-adapter.ts`; observed by `rg -l` — no eslint rule, no
    `.eslintrc` file, no `eslint.config.*` restriction is committed).
  - `harness` → Anthropic HTTPS endpoint (runtime network call from
    `claude-adapter.ts`; this is the path `pnpm lead:run` uses to
    talk to Claude).
  - `tools`, `evidence`, `documents`, `agents`, `output` → `schemas`
  - `calculations` → `evidence`
  - `orchestration` → `schemas`, `tools`, `evidence`, `documents`,
    `calculations`, `agents`, `harness`
  - `evaluation` → `orchestration`, `schemas`, `evidence`, `documents`,
    `calculations`
  - `scripts/run-lead-research.mjs` → `orchestration`
  - `scripts/run-evaluation-case.mjs` → `evaluation`

### 3.2 Data flow (request to output)

Purpose: show where each piece of state is written and by what, on a Lead
run. Key takeaway: a request enters, every intermediate artifact is written
to disk under `workspace/`, and only one validator (`validateOutput`)
produces the final file.

#### Diagram

```mermaid
flowchart LR
  subgraph IN["1. Inputs"]
    direction TB
    req["Request<br/>inputs/research-request.json"]
    manifest["Document manifest<br/>inputs/document-manifest.json"]
    auth["Authorization file<br/>kept outside the workspace"]
  end
  subgraph PL["2. Plan state"]
    direction TB
    lock["plan/lead.lock"]
    plan["plan/lead-plan.json"]
    cov["coverage/field-coverage.json"]
    attempt["research/lead-attempt.json<br/>written once, never replaced"]
    ledger["research/lead-run-ledger.json"]
  end
  subgraph RS["3. Research state"]
    direction TB
    packets["research/packets/<br/>hash-attempt.json"]
    captured["source captures<br/>content-addressed"]
    refused["research/refused-fetches.json"]
  end
  subgraph EV["4. Evidence and checks"]
    direction TB
    evid[("evidence/store-1/transactions/<br/>append-only, hash-chained")]
    verif["research/verification/id.json"]
  end
  subgraph OUT["5. Output"]
    direction TB
    result["output/research-result-hash.json"]
    receipt["research/lead-receipt.json<br/>written once"]
  end

  req --> plan
  manifest --> plan
  auth -- "hash recorded" --> attempt
  lock -. "gates writes" .-> plan
  plan --> cov
  cov -- "assigned fields" --> packets
  packets --> captured
  packets --> refused
  packets -- "ingested" --> evid
  evid -- "verified against sources" --> verif
  verif == "validateOutput: the single write gate" ==> result
  result --> receipt
  packets -. "request count per step" .-> ledger

  class lock,attempt gate
  class evid store
  class result,receipt found

  classDef default fill:#E8EEF7,stroke:#2F5D8C,stroke-width:1.5px,color:#14213D
  classDef entry fill:#FFF3D6,stroke:#B8860B,stroke-width:1.5px,color:#14213D
  classDef lib fill:#E6F2E6,stroke:#3C7A3C,stroke-width:1.5px,color:#14213D
  classDef found fill:#EFE6F7,stroke:#7B4A9E,stroke-width:2px,color:#14213D
  classDef ext fill:#F2F2F2,stroke:#777777,stroke-dasharray:5 4,color:#333333
  classDef gate fill:#FDE8E8,stroke:#B3261E,stroke-width:2.5px,color:#14213D
  classDef store fill:#E3F1F6,stroke:#1B6E8C,stroke-width:2.5px,color:#14213D
```

#### Diagram key

- Purpose: track every artifact's lifecycle from input to receipt. A
  reader should be able to say, for any file in a Lead workspace, who
  wrote it and from what.
- Boxes (label — path — group):
  1. Request JSON — `workspace/inputs/research-request.json` — Inputs
  2. Document manifest — `workspace/inputs/document-manifest.json` — Inputs
  3. Authorization JSON — operator-provided path, lives outside the workspace — Inputs
  4. Lead plan — `workspace/plan/lead-plan.json` — Plan state
  5. Field coverage — `workspace/coverage/field-coverage.json` — Plan state
  6. Lock file — `workspace/plan/lead.lock` — Plan state
  7. Attempt marker — `workspace/research/lead-attempt.json` — Plan state
  8. Ledger — `workspace/research/lead-run-ledger.json` — Plan state
  9. Packets — `workspace/research/packets/<sha256(fieldId)>-<attempt>.json` — Research state
  10. Source captures — hashed, written by the fetch/supply path; see `<repo>/src/orchestration/source-capture.ts` — Research state
  11. Refused-fetch record — `workspace/research/refused-fetches.json` (writer `<repo>/src/orchestration/fetch-refusals.ts:103`) — Research state
  12. Evidence store transactions — `workspace/evidence/store-1/transactions/<sequence>-<sha256>.json`, one file per ingestion batch (writer `<repo>/src/evidence/store.ts`, schema `Transaction` at line 156) — Evidence
  13. Verification record — content-addressed path under `workspace/research/verification/` via `<repo>/src/orchestration/task-artifacts.ts`; the current path is recorded in the receipt's `verificationPath` — Evidence
  14. Research result — `workspace/output/research-result-<sha256>.json` (writer `<repo>/src/output/research-result.ts:183`) — Output
  15. Receipt — `workspace/research/lead-receipt.json` (writer `<repo>/src/orchestration/lead-run.ts:189`) — Output
- Arrows (label — kind — meaning):
  - Request + Manifest → Lead plan (solid, "planned into") — the Lead
    reads request and manifest and emits the first `plan/lead-plan.json`.
  - Authorization → Attempt marker (solid, "hashed into") — the
    authorization's SHA-256 is recorded in the attempt marker.
  - Plan → Coverage (solid, "drives transitions") — the planner
    transitions fields through PB-011's state machine.
  - Lock → Plan (dashed, "gates writes") — nothing writes to plan
    without the lock held.
  - Coverage → Packets (solid, "assigned fields produce") — each
    assigned field yields one or more packets.
  - Packets → Captured manifest (solid, "captures sources") — every
    source a packet cites lands in the captured manifest.
  - Packets → Refused-fetch record (solid, "records refusals") —
    tool refusals are appended.
  - Packets → Evidence store (solid, "ingested into") — packet ingestion
    appends to the hash-chained store.
  - Evidence → Verification (solid, "verified against sources").
  - Verification → Result (solid, "compiled into").
  - Result → Result (self-loop, dashed, labelled `validateOutput`) —
    the single validator gate.
  - Result → Receipt (solid, "recorded in") — the receipt references
    the result path.

### 3.3 Lead run sequence (one `pnpm lead:run`)

Purpose: show, in order, what happens from the CLI invocation to the
final receipt, so a new engineer can trace a bug to the right file.

#### Diagram

```mermaid
sequenceDiagram
  participant Op as Operator
  participant CLI as run-lead-research.mjs
  participant Cmd as lead-command.ts
  participant Lock as lead-lock.ts
  participant Lead as lead-run.ts
  participant Step as lead-step.ts
  participant Disp as lead-dispatch.ts
  participant Spec as Specialist agent
  participant Rt as HarnessRuntime
  participant Rev as Support reviewer
  participant Ver as claim-verification

  Op->>CLI: pnpm lead:run --authorization ...
  CLI->>CLI: parse CLI args and load request and auth
  CLI->>Cmd: checkLeadAuthorization()
  Cmd->>Cmd: build runtime and register tools
  Cmd->>Lock: acquire plan/lead.lock
  Cmd->>Lead: writeAttemptMarker()
  Lead->>Lead: load plan and coverage
  loop one field per round until done or budget empty
    Lead->>Step: runLeadStep()
    Step->>Disp: dispatch role
    Disp->>Rt: launchSubagent(bounded limits)
    Rt->>Spec: run with tools (read, web_search, web_fetch)
    Spec-->>Rt: ResearchPacket
    Rt-->>Disp: SubagentResult
    Disp-->>Step: packet validated
    Step->>Step: ingest to evidence store
    Step->>Ver: verifyTaskClaims()
    Step-->>Lead: step result + spend
  end
  Lead->>Rev: final review under holdback
  Lead->>Lead: compilePreparedInput() -> compiled findings
  Lead->>Lead: gateOnVerification() drops unverified
  Lead->>Lead: validateOutput()
  Lead->>Lead: writeReceipt()
  Lead->>Lock: release
  CLI-->>Op: exit code
```

#### Diagram key

- Purpose: show the ordered participants and messages in one Lead run.
  Reader should be able to put a breakpoint in the right file for any
  "what happens between X and Y" question.
- Participants (label — what it is — file):
  1. Operator — the human at a terminal
  2. CLI — `<repo>/scripts/run-lead-research.mjs`
  3. Command layer — `<repo>/src/orchestration/lead-command.ts`
  4. Lock — `<repo>/src/orchestration/lead-lock.ts`
  5. Lead runner — `<repo>/src/orchestration/lead-run.ts`
  6. Step — `<repo>/src/orchestration/lead-step.ts`
  7. Dispatcher — `<repo>/src/orchestration/lead-dispatch.ts`
  8. Specialist agent — one of `zoning-scout`, `document-scout`,
     `analyst` (`AGENT_TOOLS`, `AGENT_PROMPTS` in `lead-dispatch.ts`)
  9. HarnessRuntime — `<repo>/src/harness/claude-harness-runtime.ts`
     (adapter)
  10. Support reviewer — `<repo>/src/orchestration/claude-support-reviewer.ts`
  11. Claim verification — `<repo>/src/orchestration/claim-verification.ts`
- Arrows (numbered, in order, "from → to — label — kind"):
  1. Operator → CLI — `pnpm lead:run ...` — synchronous command line.
  2. CLI → CLI — parse args; load `research-request.json`; parse
     `LeadAuthorization`.
  3. CLI → Command — `checkLeadAuthorization()` (gate at ceiling: $5,
     240 requests).
  4. Command → Command — build `ClaudeHarnessRuntime`, register research
     tools via `makeResearchTools()`.
  5. Command → Lock — acquire `workspace/plan/lead.lock`.
  6. Command → Lead — write `workspace/research/lead-attempt.json` with
     exclusive create.
  7. Lead → Lead — load `plan/lead-plan.json` and `coverage/field-coverage.json`.
  8. (Loop) Lead → Step — `runLeadStep()` for the next assigned field.
  9. Step → Dispatcher — pick the role for this field.
  10. Dispatcher → HarnessRuntime — `launchSubagent` with `LEAD_LAUNCH`
      bounds lowered to remaining budget.
  11. HarnessRuntime → Specialist — the model call, scoped to the
      role's tools.
  12. Specialist → HarnessRuntime — `ResearchPacket`.
  13. HarnessRuntime → Dispatcher → Step — validated packet.
  14. Step → Step — save
      `research/packets/<sha256(fieldId)>-<attempt>.json`.
  15. Step → Step — append to the evidence store at
      `evidence/store-1/transactions/<sequence>-<sha256>.json`
      (one JSON file per ingestion batch).
  16. Step → Claim verification — `verifyTaskClaims()` writes a
      verification record whose content-addressed path is recorded
      by the receipt.
  17. Step → Lead — step result and spend, updating
      `plan/lead-plan.json`, `coverage/field-coverage.json`, and
      `research/lead-run-ledger.json`.
  18. (Loop exits on done or exhausted budget.)
  19. Lead → Support reviewer — final review under the review holdback
      (12,288 input bytes).
  20. Lead → Lead — `compilePreparedInput()` builds compiled findings
      and `gateOnVerification` drops findings the final verification
      did not verify (they move to `remainingFieldIds` with a reason
      taken from the first failed check); then `validateOutput()` is
      called before writing.
  21. Lead → Lead — write
      `output/research-result-<sha256>.json`.
  22. Lead → Lead — `writeReceipt()` writes
      `research/lead-receipt.json` (exclusive create).
  23. Lead → Lock — release and close runtime.
  24. CLI → Operator — exit code (0 success, 1 failure, 130 on
      Ctrl+C).

### 3.4 The two execution paths side by side

Purpose: make it unambiguous that `lead:run` and `evaluation:run` are
different paths with different outputs, and show what they share.

#### Diagram

```mermaid
flowchart TB
  subgraph LP["pnpm lead:run  (agent-driven, live sources)"]
    direction TB
    l_cli["scripts/run-lead-research.mjs"]
    l_lead["src/orchestration/lead-run.ts<br/>budget, lock, attempt marker"]
    l_agents["Specialist agents<br/>zoning-scout, document-scout, analyst"]
    l_tools["Research tools<br/>read, web_search, web_fetch"]
    l_out["research-result.json and<br/>lead-receipt.json"]
    l_cli --> l_lead --> l_agents --> l_tools
    l_lead --> l_out
  end
  subgraph SH["Shared foundation"]
    direction TB
    s_schemas["src/schemas"]
    s_evid["src/evidence"]
    s_calc["src/calculations"]
    s_docs["src/documents"]
  end
  subgraph EP["pnpm evaluation:run  (saved-source, deterministic stages)"]
    direction TB
    e_cli["scripts/run-evaluation-case.mjs"]
    e_case["src/evaluation/run-case.ts"]
    e_std["standards-stage.ts<br/>deterministic"]
    e_sources["Saved public sources on disk"]
    e_out["evaluation record and score inputs"]
    e_cli --> e_case --> e_std
    e_case --> e_sources
    e_case --> e_out
  end
  l_lead --> SH
  e_case --> SH

  class l_cli,e_cli entry
  class l_lead,e_case found
  class s_schemas,s_evid,s_calc,s_docs lib
  class l_out,e_out store

  classDef default fill:#E8EEF7,stroke:#2F5D8C,stroke-width:1.5px,color:#14213D
  classDef entry fill:#FFF3D6,stroke:#B8860B,stroke-width:1.5px,color:#14213D
  classDef lib fill:#E6F2E6,stroke:#3C7A3C,stroke-width:1.5px,color:#14213D
  classDef found fill:#EFE6F7,stroke:#7B4A9E,stroke-width:2px,color:#14213D
  classDef ext fill:#F2F2F2,stroke:#777777,stroke-dasharray:5 4,color:#333333
  classDef gate fill:#FDE8E8,stroke:#B3261E,stroke-width:2.5px,color:#14213D
  classDef store fill:#E3F1F6,stroke:#1B6E8C,stroke-width:2.5px,color:#14213D
```

#### Diagram key

- Purpose: anchor the single most important handoff question — "which
  one does the sponsor run, and why?". A reader should finish knowing
  that the Lead run is the agent-driven engine the team was asked to
  build, that the evaluation run is the comparison harness over saved
  sources, and that both share schemas, evidence store, calculations,
  and document handling.
- Boxes, Lead side (left column):
  1. `scripts/run-lead-research.mjs` — CLI entry
  2. `src/orchestration/lead-run.ts` — driver
  3. Specialist agents — `zoning-scout`, `document-scout`, `analyst`
     (`<repo>/src/orchestration/lead-dispatch.ts`)
  4. Research tools — `read`, `web_search`, `web_fetch`
  5. Output — `research-result.json`, `lead-receipt.json`
- Boxes, Evaluation side (right column):
  1. `scripts/run-evaluation-case.mjs` — CLI entry
  2. `src/evaluation/run-case.ts` — driver
  3. `src/orchestration/standards-stage.ts` — deterministic standards
     synthesis
  4. Saved public sources — files in
     `<repo>/examples/evaluation/sanger-run-01/sources/`
  5. Output — evaluation record used by `pnpm audit:run` and scoring
- Shared foundation (middle band): `src/schemas`, `src/evidence`,
  `src/calculations`, `src/documents`. Both sides read schemas, write to
  evidence, use calculations, and parse documents.
- Arrows (which path reaches which component):
  - Lead side arrows are solid. Evaluation side arrows are solid.
  - A dashed arrow runs from each driver's final output back to the
    driver, labelled "compiled by".
  - Arrows from each driver to the shared foundation are solid.

## 4. How the two execution paths relate

The Lead run and the evaluation run are the project's only two user-facing
runners.

**What they share.** Both use the same Zod schemas
(`<repo>/src/schemas`), the same evidence store contract
(`<repo>/src/evidence`), the same document extraction code
(`<repo>/src/documents`), and the same calculation helpers
(`<repo>/src/calculations`). Both write their outputs under a workspace
layout rooted in files owned by `<repo>/src/workspace`.

**What differs.** The Lead run drives model-powered specialist agents
against live sources (web search and fetch) under a hard $5 / 240-request
ceiling, and compiles a sponsor-shape `ResearchOutput`. The evaluation run
reads a case directory of pre-saved sources from disk, runs deterministic
stages such as `standards-stage.ts` and `ingestDeterministicDensity`, and
emits a record scored by `pnpm audit:run`. The evaluation run is the only
path that calls `ingestDeterministicDensity` and the only path that
calls `runStandardsSynthesis`; `normalizeDevelopmentStandard` is called
from both paths (see §2).

**Which one to use when.**

- To see what the engine produces for a new parcel on a live run with
  authorization, use `pnpm lead:run`. Fourteen paid Lead runs have been
  made (PB-068, 2026-12-06, Sanger site, no documents supplied, Claude
  Sonnet 5.5, live `web_search` and `web_fetch`); each one stayed under
  its $5 ceiling. On the final code (runs 12 and 13) the published
  output has 9 verified values, 8 of which match the consultant-report
  reference and none wrong, at measured cost $2.00 and $2.24. See §6 and
  the Testing and QA Summary (doc 5 of the publish set) for details.
- To reproduce an offline comparison against a saved case such as
  `examples/evaluation/sanger-run-01/`, use `pnpm evaluation:run`.
- To inspect or score an existing evaluation-run record, use `pnpm
audit:run <run-dir>`. The audit script reads
  `pb043-run-record.json` under the evaluation-run directory and
  runs the correction loop (PB-041 phase 2) over the saved tasks.
  It does not read a Lead-run workspace.

## 5. Key design choices and why

Each choice is listed with the code location that enforces it.

- **Append-only, hash-chained evidence store** — every ingestion batch
  is written as its own JSON file at
  `evidence/store-1/transactions/<sequence>-<sha256>.json`; every
  transaction carries the previous transaction's `previousSha256`.
  Reorderings and silent rewrites are detectable: `loadStore()` in
  `<repo>/src/evidence/store.ts:169` rejects a broken chain. The
  store carries sources, proposed facts, and evidence batches; the
  verification record is a separate artifact (schema
  `ClaimVerificationRecord` at `<repo>/src/schemas/verification.ts:260`).
- **One validated write path** — the final result file is produced only
  through `validateOutput()` at `<repo>/src/schemas/output.ts:233`. The
  function throws `OutputValidationError` if any reference or placement
  rule fails. Legacy readers (`validateLegacyOutput`) exist for older
  snapshots and are explicitly separate.
- **Deterministic calculations preferred over model output** — standards
  normalization and density re-derivation are plain TypeScript
  (`<repo>/src/calculations/`, `<repo>/src/orchestration/standards-stage.ts`).
  The model is used only where structured reading of sources is needed;
  math is not delegated.
- **Budget ceilings with reserved cost** — the Lead refuses to start if
  the authorization exceeds $5 or 240 requests
  (`<repo>/src/orchestration/lead-command.ts:113`, which reads
  `LEAD_RUN_CEILING` at `<repo>/src/orchestration/lead-launch-limits.ts`).
  Per-launch limits (`LEAD_LAUNCH`: 7 model requests, 12 tool calls,
  210,000 total tokens) are set in the same file, and the support
  reviewer's reservation is held back from the ceiling before research
  begins. The $5 ceiling is enforced on measured spend (PB-072); every
  one of the 14 paid Sanger runs stayed under it, and the ceiling, not
  the request cap, is now the binding bound.
- **Refused fetches are recorded, not worked around** — the research
  tools' refusal sink records every refused URL with reason, HTTP
  status, and launch. Recovery is through a hand-supplied document
  (`pnpm lead:supply`), not through a bypass. Code and files per
  `<repo>/docs/workspace-lead.md` and the research-tools module.
- **Layered verification** — packet ingestion, claim verification, and
  the final support reviewer are independent passes. Each writes its
  own artifact so a reader can audit which pass made which decision.
- **Zod schemas as the contract** — every input, intermediate, and
  output is validated against a Zod schema in `<repo>/src/schemas/`.
  The schemas are re-exported through `<repo>/src/schemas/index.ts`
  and the `z.infer` type aliases are what the orchestration code uses
  at compile time; there is no separate TypeScript interface for any
  shape that already has a Zod schema in the repository on this
  commit. No committed doc records a formal rule to that effect.
- **Vitest and credential-free tests** — the test suite runs without
  network and without API keys. On the commit this document pins
  (`a2e2342`) the suite reports 2,494 tests in 146 files, all passing
  in about 47 s. Four tests skip conditionally on this platform; see
  the Setup and Deployment Guide for which ones and why.

## 6. Known limits

Verified against the code at commit a2e2342.

- **Paid Lead runs: Sanger only, and results vary.** PB-068 made 14 paid runs on the 22-field Sanger site request on 2026-12-06 (Claude Sonnet 5.5, live `web_search` and `web_fetch`, $5 authorizations). On the final code (runs 12 and 13) each published 9 verified values, 8 agreeing with the consultant-report reference and none wrong, at measured cost $2.00 and $2.24. The $5 ceiling held every run. Earlier runs on the same code got different fields right, so one site and one run is not a stable measure. See the Testing and QA Summary §3.5.
- **The output contract covers only the Site Dossier part of the sponsor spec.** Of the spec's 21 output sections, 1 is implemented, 6 are partial and 14 are not implemented (evidence-sufficiency grade, decision path, timeline, warnings, recommendations, cost estimate and others have no schema field). No source says which are deferred.
- **Source refusals are frequent on live fetches.** Expect to supply some documents by hand (`pnpm lead:supply`) before a Lead run completes.
- **Evaluation runner needs the compiled build** under plain `node`, not `tsx`, because the PDF worker exhausts heap on the 138-page Article 2 ordinance (`<repo>/docs/evaluation-run.md`).
- **Four known issues are reachable from `pnpm lead:run`:** authorization is not bound to a workspace or taskId; `--decided-on` overrides the authorization-date check; `containsValue` ignores negation (`permitted` matches `not permitted`); `parseFeet` drops a leading minus, ignores inches, and rejects `35'`. The Operations Runbook §4 gives the workaround for each.
- **Doc drift.** `<repo>/docs/architecture.md` and `<repo>/docs/adding-an-agent.md` are stale; they were used only where re-verified against code.

## Appendix A — Canonical names

Canonical names reused across the four handoff documents, followed by the
verified facts table and a card-to-capability map. `<repo>` is the
repository root on disk.

### A.1 Canonical names (one per concept)

- **Lead run (agent-driven)** — `pnpm lead:run`, script
  `<repo>/scripts/run-lead-research.mjs`, core module
  `<repo>/src/orchestration/lead-run.ts`.
- **Evaluation run (saved-source)** — `pnpm evaluation:run`, script
  `<repo>/scripts/run-evaluation-case.mjs`, core module
  `<repo>/src/evaluation/run-case.ts`.
- **Request** — the sponsor-shape input for one parcel task
  (`ResearchRequest` in `<repo>/src/schemas/research-request.ts`). Example:
  `<repo>/examples/lead/sanger-site-no-documents/request.json`.
- **Workspace** — the task-scoped directory the run writes to. Subfolders:
  `inputs/`, `plan/`, `coverage/`, `research/` (with `research/packets/`),
  and `diagnostics/`.
- **Authorization file** — operator's ceiling file for a live run.
  `LeadAuthorization` at `<repo>/src/orchestration/lead-run.ts:155`:
  `ceilingUsd`, `maxRequests`, `authorizedBy`, `date`, optional `model`.
- **Attempt marker** — `research/lead-attempt.json`, written with exclusive
  create by `writeAttemptMarker` at `<repo>/src/orchestration/lead-run.ts:167`.
  Prevents a second initial run against one workspace.
- **Receipt** — `research/lead-receipt.json`, terminal record written by
  `writeReceipt` at `<repo>/src/orchestration/lead-run.ts:189` (schema in
  `<repo>/src/evaluation/score-lead-run.ts:79`).
- **Evidence-store transaction** — one ingestion batch written under
  `evidence/store-1/transactions/<NNNNNNNN>-<sha256>.json` with
  `previousSha256` linking the chain (`<repo>/src/evidence/store.ts:156`).
  Validated on load; a broken chain is rejected.
- **Verification record** — `ClaimVerificationRecord` at
  `<repo>/src/schemas/verification.ts:260`; the Lead's receipt points at
  it through `verificationPath`.
- **Refused-fetch record** — `research/refused-fetches.json`
  (`REFUSED_FETCHES_PATH` at `<repo>/src/schemas/refused-fetch.ts:66`).
  Recovery path is `pnpm lead:supply`.
- **Research output** — `ResearchOutput` at
  `<repo>/src/schemas/output.ts:84`; validated via `validateOutput` at
  line 233; file path is content-addressed under
  `output/research-result-<sha256>.json`.
- **Support reviewer** — the final pass driven by
  `<repo>/src/orchestration/claude-support-reviewer.ts`.
- **DeepSeek Harness** — the orchestration framework the project uses to
  bound agent launches; SDK `@deepseek-ai/dsh-sdk-client` pinned to
  `0.1.5-rc.2`. Imported only by
  `<repo>/src/harness/deepseek-adapter.ts`.
- **Claude adapter** — `ClaudeHarnessRuntime` at
  `<repo>/src/harness/claude-adapter.ts`; the Lead run's only path to the
  model.
