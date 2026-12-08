# Prebreak

**An entitlement-research engine for real-estate development.** Given a
research request for a parcel (APN, county, project intent, and the fields
the sponsor wants answered), Prebreak plans the research, sends AI research
agents to public records, and returns a structured result in which **every
answer cites a saved, hashed source** and every unanswered field stays open
with a reason.

CSCI 401, Fall 2026, Team 2: Olivia Liau, Ian Gravallese, Jin Yang, Kamal
Nallandighal, Rishi Sujit. Final release: [`v1.0.1-d7`](https://github.com/oleeveeuh/csci401-prebreak/releases/tag/v1.0.1-d7).
Demo: https://drive.google.com/file/d/1GgW4jF5mbFI9HyH7_jlsFk5CyboiUVxs/view?usp=drive_link

> **Start here:** [Quick start](docs/d7/README_QuickStart.md) ·
> [Deliverable 7 handoff](docs/deliverable-7.md) ·
> [System overview](docs/d7/System_Overview_and_Architecture.md) ·
> [Changelog](docs/d7/ChangeLog_and_Version_History.md) ·
> [Backlog and known issues](docs/d7/Backlog_Known_Issues_Roadmap.md) ·
> [Architecture](docs/architecture.md)

## How it works

```
research request ──► intake & workspace ──► Workspace Lead ──► research agents
  (JSON, PB-003)      (PB-008–011)          plans one launch    (Claude + web_search,
                                             per field           web_fetch, read)
                                                  │
                    saved sources ◄────────────────┘  every page/PDF fetched is
                    (hashed, PB-064)                  captured as a document
                          │
                          ▼
        claim verification ──► support review ──► verified result
        (re-proves every quote   (Claude judges      (only verified
         against saved bytes)     "does this          answers are
                                  passage support     published)
                                  this value?")
```

Three rules hold throughout:

1. **Agents propose; code decides.** An agent returns a _Research Packet_
   (a proposal with sources and exact quotations). Deterministic code
   validates it, stores it as evidence, and decides what is published.
2. **Nothing is published unverified.** Each claim is re-checked against the
   saved source bytes and reviewed for support. Calculated values (density,
   lot area, acreage) are re-derived in code, not trusted from the model.
3. **Spending is bounded.** Every run has a dollar ceiling, a request cap, and
   a time limit, decided in a dated authorization file. One authorization pays
   for one run.

## What we built, and where it is documented

Each deliverable's write-up describes its cards (PB tickets) in full, with
the owner, implementation, and how it was verified.

| Deliverable                      | What it added                                                                                                                | Write-up                                                          |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **D3** Foundation and intake     | Repo foundation on DeepSeek Harness, the research-request contract, field catalog, finding schemas, CI                       | [deliverable-3-integration.md](docs/deliverable-3-integration.md) |
| **D4** Workspace and Lead        | Document manifest, research workspace, field coverage, harness adapter, budgets, permissions, delegation depth, retry/resume | [deliverable-4.md](docs/deliverable-4.md)                         |
| **D5** Research layer            | Lookup stages (assessor, GIS, zoning, code search, planning history), specialist agents, claim verification                  | [deliverable-5.md](docs/deliverable-5.md)                         |
| **D6** Sanger evaluation run     | A real four-parcel case in Fresno County with saved public sources, evaluation runner, audit, scoring, Claude reviewers      | [deliverable-6.md](docs/deliverable-6.md)                         |
| **D7** Live research and handoff | Claude tool loop, research tools, source capture, the Lead-driven `lead:run` command, code-review fixes, handoff docs        | [deliverable-7.md](docs/deliverable-7.md)                         |

### Documentation by PB card

**Request, workspace, and contracts (D3–D4)**

| PB                         | Topic                                                            | Doc                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| PB-003                     | Research-request intake                                          | [research-request.md](docs/research-request.md), [pb-003-validation.md](docs/pb-003-validation.md)                     |
| PB-004, PB-005             | Findings, output schema, field catalog                           | [findings-and-catalog.md](docs/findings-and-catalog.md), [ADR 0001: output contract](docs/adr/0001-output-contract.md) |
| PB-007                     | Continuous integration                                           | [ci.md](docs/ci.md)                                                                                                    |
| PB-008                     | Project input contract                                           | [input-contract.md](docs/input-contract.md)                                                                            |
| PB-009                     | Document manifest                                                | [document-manifest.md](docs/document-manifest.md)                                                                      |
| PB-010                     | Stakeholder research workspace                                   | [stakeholder-workspace.md](docs/stakeholder-workspace.md)                                                              |
| PB-011                     | Requested-field coverage                                         | [field-coverage.md](docs/field-coverage.md)                                                                            |
| PB-014                     | Execution budget                                                 | [execution-budget.md](docs/execution-budget.md)                                                                        |
| PB-015                     | Role tool permissions                                            | [tool-permissions.md](docs/tool-permissions.md)                                                                        |
| PB-016, PB-066–076, PB-068 | Workspace Lead, the `lead:run` command, fixes from the paid runs | [workspace-lead.md](docs/workspace-lead.md)                                                                            |
| PB-017                     | Delegation depth                                                 | [delegation-depth.md](docs/delegation-depth.md)                                                                        |
| PB-018                     | Retry and resume                                                 | [retry-resume.md](docs/retry-resume.md)                                                                                |

**Documents and evidence (D4)**

| PB         | Topic                             | Doc                                                         |
| ---------- | --------------------------------- | ----------------------------------------------------------- |
| PB-019     | Research result export            | [research-result-export.md](docs/research-result-export.md) |
| PB-020     | Document extraction               | [document-extraction.md](docs/document-extraction.md)       |
| PB-021     | Evidence store                    | [evidence-store.md](docs/evidence-store.md)                 |
| PB-019–021 | Integration handoff               | [pb019-021-handoff.md](docs/pb019-021-handoff.md)           |
| PB-022     | Document dispatch                 | [document-dispatch.md](docs/document-dispatch.md)           |
| PB-023     | OCR                               | [document-ocr.md](docs/document-ocr.md)                     |
| PB-024     | Subject location and jurisdiction | [subject-location.md](docs/subject-location.md)             |

**Lookup stages and specialist agents (D5)**

| PB     | Topic                                   | Doc                                                               |
| ------ | --------------------------------------- | ----------------------------------------------------------------- |
| PB-025 | Parcel assessor lookup                  | [parcel-assessor.md](docs/parcel-assessor.md)                     |
| PB-026 | GIS and physical site lookup            | [site-gis.md](docs/site-gis.md)                                   |
| PB-027 | Physical conditions and services lookup | [site-services.md](docs/site-services.md)                         |
| PB-028 | Zoning and planning lookup              | [zoning-planning.md](docs/zoning-planning.md)                     |
| PB-029 | Municipal code and statute search       | [code-statute-search.md](docs/code-statute-search.md)             |
| PB-030 | Planning cases and comparables          | [planning-history.md](docs/planning-history.md)                   |
| PB-031 | Site and Parcel Research Agent          | [site-parcel-research.md](docs/site-parcel-research.md)           |
| PB-032 | Land Use and Legal Controls Agent       | [land-use-agent.md](docs/land-use-agent.md)                       |
| PB-033 | Development standards                   | [development-standards.md](docs/development-standards.md)         |
| PB-034 | Physical Conditions and Services Agent  | [physical-services-agent.md](docs/physical-services-agent.md)     |
| PB-035 | Documents and Title Research Agent      | [document-research.md](docs/document-research.md)                 |
| PB-036 | Planning History and Comparables Agent  | [planning-history-research.md](docs/planning-history-research.md) |
| PB-037 | Case Scout agents                       | [case-scouts.md](docs/case-scouts.md)                             |
| PB-038 | Claim verification                      | [claim-verification.md](docs/claim-verification.md)               |
| —      | Fixture end-to-end run                  | [fixture-run.md](docs/fixture-run.md)                             |

**Evaluation, review, and release (D6)**

| PB                     | Topic                                            | Doc                                                                                                    |
| ---------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| PB-041                 | Entitlement audit, correction loop, Claude judge | [entitlement-audit.md](docs/entitlement-audit.md)                                                      |
| PB-042                 | Verified release                                 | [verified-release.md](docs/verified-release.md)                                                        |
| PB-043                 | Evaluation runner                                | [evaluation-run.md](docs/evaluation-run.md)                                                            |
| PB-044, PB-075         | Scoring a run against a reference                | [run-scoring.md](docs/run-scoring.md)                                                                  |
| PB-045, PB-050, PB-062 | Claude integration, limits, tool-use loop        | [claude-integration.md](docs/claude-integration.md)                                                    |
| PB-046, PB-047         | Sanger bundle and saved-source resolvers         | [sanger-resolvers.md](docs/sanger-resolvers.md)                                                        |
| PB-048                 | Diagnostics, checkpoints, Langfuse               | [diagnostics.md](docs/diagnostics.md), [team-observability-setup.md](docs/team-observability-setup.md) |
| PB-049                 | Claude support reviewer and release review       | [pb-049.md](docs/pb-049.md)                                                                            |

**Handoff (D7)**

| Document                               | Link                                                                                                                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quick start                            | [README_QuickStart.md](docs/d7/README_QuickStart.md)                                                                                                                          |
| System overview and architecture       | [System_Overview_and_Architecture.md](docs/d7/System_Overview_and_Architecture.md) ([PDF](docs/d7/pdf/System_Overview_and_Architecture.pdf))                                  |
| Setup and deployment guide             | [Setup_and_Deployment_Guide.md](docs/d7/Setup_and_Deployment_Guide.md) ([PDF](docs/d7/pdf/Setup_and_Deployment_Guide.pdf))                                                    |
| Operations runbook                     | [Operations_Runbook.md](docs/d7/Operations_Runbook.md) ([PDF](docs/d7/pdf/Operations_Runbook.pdf))                                                                            |
| API and data reference                 | [API_and_Data_Reference.md](docs/d7/API_and_Data_Reference.md) ([PDF](docs/d7/pdf/API_and_Data_Reference.pdf))                                                                |
| Testing and QA summary                 | [Testing_and_QA_Summary.md](docs/d7/Testing_and_QA_Summary.md) ([PDF](docs/d7/pdf/Testing_and_QA_Summary.pdf))                                                                |
| Security, privacy, accessibility       | [Security_Privacy_and_Accessibility_UX_Notes.md](docs/d7/Security_Privacy_and_Accessibility_UX_Notes.md) ([PDF](docs/d7/pdf/Security_Privacy_and_Accessibility_UX_Notes.pdf)) |
| Backlog, known issues, roadmap         | [Backlog_Known_Issues_Roadmap.md](docs/d7/Backlog_Known_Issues_Roadmap.md) ([PDF](docs/d7/pdf/Backlog_Known_Issues_Roadmap.pdf))                                              |
| Changelog and version history          | [ChangeLog_and_Version_History.md](docs/d7/ChangeLog_and_Version_History.md)                                                                                                  |
| Handoff checklist and verification log | [Handoff_Checklist_and_Verification_Log.md](docs/d7/Handoff_Checklist_and_Verification_Log.md) ([PDF](docs/d7/pdf/Handoff_Checklist_and_Verification_Log.pdf))                |
| Demo walkthrough (live Lead run)       | [Demo_Walkthrough.md](docs/d7/Demo_Walkthrough.md)                                                                                                                            |

## Quickstart

**Prerequisites:** Node.js ≥ 22.19.0 and pnpm 11.7.0 (`corepack enable`
provides it).

```sh
corepack pnpm install
corepack pnpm build          # the lead:* scripts run from dist/ and refuse a stale build
corepack pnpm test           # ~2,500 tests; no API key or network needed
```

### Try it without spending anything

| Command                                                                                                    | What it shows                                                          |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `corepack pnpm fixture-run:example`                                                                        | The whole pipeline end to end on made-up fixture data                  |
| `corepack pnpm evaluation:run`                                                                             | The Sanger evaluation case, offline (dry run, no model calls)          |
| `corepack pnpm lead:run -- <root> --request examples/lead/sanger-site-no-documents/request.json --dry-run` | The Lead's plan and cost bounds for a real Sanger run; nothing is sent |
| `corepack pnpm observability:example`                                                                      | Diagnostics, checkpoints, failure and resume                           |

### A live research run

A live run calls the Claude API and costs money. It needs `ANTHROPIC_API_KEY`
in `.env` and an authorization file (ceiling ≤ $5, ≤ 240 requests, dated the
day of the run). The procedure, including refused fetches, `lead:supply`, and
`lead:follow-up`, is in [workspace-lead.md](docs/workspace-lead.md) and the
[operations runbook](docs/d7/Operations_Runbook.md); the
[demo walkthrough](docs/d7/Demo_Walkthrough.md) runs one end to end.

## Results

The team ran `lead:run` fourteen times on the Sanger site request (22
fields, no documents supplied), fixing one failure per run (PB-068). Scored
against the consultant-report reference with PB-075:

|                                               | Run 8 (before verified-only publishing) | Run 13 (final code) |
| --------------------------------------------- | --------------------------------------- | ------------------- |
| Fields answered (a value or an honest status) | 21 of 22                                | 15 of 22            |
| Values published                              | 14                                      | 9, all verified     |
| Published values agreeing with the reference  | 12 of 14                                | 8 of 8              |
| Wrong values published                        | 2                                       | 0                   |
| Measured cost                                 | $2.18                                   | $2.24               |

Every run, its cost, and what it showed are in the
[backlog](docs/d7/Backlog_Known_Issues_Roadmap.md) (§3a) and the
[QA summary](docs/d7/Testing_and_QA_Summary.md).

### Before you push

```sh
corepack pnpm typecheck && corepack pnpm lint && corepack pnpm format && corepack pnpm build && corepack pnpm test
```

All five run in CI on every pull request ([ci.md](docs/ci.md)).
`lint:fix` and `format:fix` autofix most issues.

## Environment variables

Copy `.env.example` to `.env`. **Never commit `.env`.** Nothing is needed
for tests or dry runs.

| Variable                                                          | Used for                                                                           |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`                                               | Live Claude calls: `lead:run`, live evaluation runs, support reviewer, audit judge |
| `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`                           | The original DeepSeek Harness route (`workspace:example -- --live`)                |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` | Optional trace export ([diagnostics.md](docs/diagnostics.md))                      |
| `LANGFUSE_CAPTURE_CONTENT`                                        | Optional: include prompt and response text in traces                               |
| `DSH_HOME`, `DSH_PERMISSION_MODE`                                 | DeepSeek Harness home and sandbox mode                                             |

## Repository layout

| Directory            | Contents                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `src/schemas/`       | Shared contracts: one zod schema and type per document                                                                                 |
| `src/orchestration/` | Workspace, Workspace Lead, lookup stages, ingestion, compile and release                                                               |
| `src/harness/`       | Model runtimes: Claude adapter and tool loop, DeepSeek Harness adapter, reviewers. **The only code that may import `@deepseek-ai/*`.** |
| `src/agents/`        | Specialist agent prompts and roles                                                                                                     |
| `src/tools/`         | Agent tools: guarded `web_fetch`, `web_search`, `read`                                                                                 |
| `src/documents/`     | Text extraction, PDF reading, OCR, HTML-to-text, encodings                                                                             |
| `src/evidence/`      | Evidence store and claim verification                                                                                                  |
| `src/calculations/`  | Pure calculators: units, acreage, density, max units                                                                                   |
| `src/evaluation/`    | Evaluation runs and scoring                                                                                                            |
| `scripts/`           | CLI entry points behind the `package.json` scripts                                                                                     |
| `examples/`          | Sample requests and the Sanger evaluation bundle                                                                                       |
| `tests/`             | Vitest suites, mirroring `src/`, plus fixtures                                                                                         |
| `docs/`              | Everything linked above                                                                                                                |

Contributor guides: [adding a tool](docs/adding-a-tool.md),
[adding an agent](docs/adding-an-agent.md).

## Current limitations

The full list, with workarounds, is in the
[backlog](docs/d7/Backlog_Known_Issues_Roadmap.md). The main ones:

- **Fewer answers, all of them right.** Publishing only verified values
  dropped the wrong answers to zero but leaves about a third of the fields
  open on the Sanger site request.
- **One real case.** Sanger (Fresno County, CA) is the only case with saved
  sources and a reference to score against.
- **Some fields have no source online** (vesting owner, some General Plan
  maps) and need a document supplied by hand.
- **A stopped `lead:run` cannot be resumed from the command line**; resume is
  available from code (`runLeadResearch`).
- **The D5 specialist agents are not yet called by `lead:run`**, which uses
  three general roles (zoning scout, document scout, analyst).
