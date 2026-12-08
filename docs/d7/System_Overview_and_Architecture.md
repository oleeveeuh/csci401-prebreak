# Prebreak — System Overview and Architecture (Deliverable 7)

CSCI 401, Fall 2026, Team 2 "Prebreak" (Olivia Liau, Ian Gravallese, Jin Yang,
Kamal Nallandighal, Rishi Sujit).

This page is the map. Every section links the deeper document that owns the
detail; a new developer should read this page first, then follow the links for
the part they are working on. Companion documents live in the same folder
(`docs/d7/`); setup instructions are in
`Setup_and_Deployment_Guide.pdf` in `docs/d7/pdf/`.

## 1. Problem and audience

**The problem.** Before a real-estate development project can be entitled,
someone must answer a large, defined set of questions about the site: zoning
and land-use controls, physical conditions and utility services, planning
history, parcel and ownership facts, and title/document matters. Today that
research is done by hand from county GIS portals, assessor records, general
plans, zoning ordinances, and municipal codes. The work is slow, easy to get
subtly wrong, and hard to audit: the answer is only as trustworthy as the
analyst's notes about where it came from.

**What Prebreak does.** Prebreak is a research pipeline that produces a
source-cited draft of that dossier. It takes a validated research request
(a property plus a selection of fields from the stakeholder's 139-field
site-dossier catalog), gathers evidence from public records, and emits a
contract-valid finding set in the stakeholder's own output format — every
value backed by a cited passage or an explicit, honest status
(`not-found`, `unavailable`, `requires-document`), with conflicts preserved
rather than silently resolved.

**The audience.**

- _The stakeholder_ (an entitlements consultant) receives a dossier draft,
  its evidence, and a verification record, and keeps final assembly and
  publication in their own application. Prebreak is deliberately the engine
  behind that boundary, not the product.
- _The onboarding developer_ (you) maintains and extends the engine. This
  document, the setup guide, and the documents linked below are the intended
  path to your first contribution.

**What Prebreak is not.** There is no HTTP API, no database, and no hosted
deployment. It is a TypeScript CLI monorepo you run locally; the filesystem
is the store, and every artifact is a schema-validated, hash-addressed JSON
record. "Deploying" a change means: green CI, merged to `main`, tagged
(see the setup guide, §7).

## 2. What was delivered

Versions follow the course deliverables; the full change list is in
`docs/d7/ChangeLog_and_Version_History.md`.

| Version | Deliverable | What it added                                                                                                                                                                                                                                  | Write-up                            |
| ------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| 0.3.0   | D3          | Contracts and intake: the request format, the 139-field catalog, finding/output schemas, fixtures, the harness-independent foundation, CI                                                                                                      | `docs/deliverable-3-integration.md` |
| 0.4.0   | D4          | The engine's working foundation: stakeholder workspaces, per-field coverage tracking, execution budgets, the Workspace Lead, one-level delegation, retry and resume, the harness adapter, role tool permissions                                | `docs/deliverable-4.md`             |
| 0.5.0   | D5          | The research layer: lookup stages (parcel/assessor, GIS, physical/services, zoning, municipal code, planning history) and the first specialist agents, tested end to end on team-written fixture resolvers                                     | `docs/deliverable-5.md`             |
| 0.6.0   | D6          | A real run: the Sanger (Fresno County) case over saved public sources — evaluation runner, packet ingestion, field completion, verified release, entitlement audit, Claude support reviewer, scoring against the consultant's reference report | `docs/deliverable-6.md`             |
| 1.0.0   | D7          | Live research: the Workspace Lead drives the run itself on Claude with real fetch/search/read tools, source capture, run budgeting and authorizations, Langfuse tracing, Lead-run scoring, and the code-review hardening pass (#114–#136)      | `docs/d7/`                          |

The flagship capability at handoff: `pnpm lead:run` starts from a research
request file, plans the run, launches one bounded Claude agent per field
group with web tools, captures what it fetches, verifies every value against
its captured source, and writes a scored, traced, contract-valid result —
stopped honestly wherever it could not finish.

## 3. Architecture

### 3.1 Three layers

The system has exactly three layers, and the boundaries between them are
the most important thing in the codebase:

```
┌────────────────────────────────────────────────────────────┐
│  application-owned (must not import the harness)           │
│                                                            │
│  schemas/        contracts: ProjectInput … RunRecord       │
│  orchestration/  workspace init, budget, Workspace Lead    │
│  agents/         specialist roles (prompts, policies)      │
│  tools/          typed deterministic tools                 │
│  evidence/       ledger + verification services            │
│  output/         candidate/final compilation               │
└──────────────┬─────────────────────────────────────────────┘
               │ HarnessRuntime interface (src/harness/types.ts)
┌──────────────┴─────────────────────────────────────────────┐
│  src/harness/  (the only harness-dependent module)         │
│    deepseek-adapter.ts   DeepSeekHarnessRuntime            │
│    claude-adapter.ts     ClaudeHarnessRuntime (live runs)  │
│    profile-config.ts     sandbox pin, child env, versions  │
│    tool-permissions.ts   per-role allowlists               │
│    mock-runtime.ts       credential-free test double       │
└──────────────┬─────────────────────────────────────────────┘
               │ pinned runtime clients
┌──────────────┴─────────────────────────────────────────────┐
│  DeepSeek Harness (`dsh --profile sdk`, JSON-RPC/stdio,    │
│  exactly 0.1.5-rc.2) · Anthropic Messages API (direct)     │
│  agent loop · sessions · tools · sandbox                   │
└────────────────────────────────────────────────────────────┘
```

Two runtimes implement the one `HarnessRuntime` interface: the DeepSeek
Harness adapter (the original route, and the only path with harness-native
web tools) and the direct Claude adapter that live research runs on since
PB-065/PB-069. Both are confined to `src/harness/`.

### 3.2 Module map

| Directory            | What lives there                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/schemas/`       | One Zod schema + exported type per document: requests, packets, findings, coverage, evidence, verification records, diagnostics, output. The contracts are the specification.                                                        |
| `src/orchestration/` | Workspace initialization, field coverage, `BudgetController`, the Workspace Lead and its loop (`lead-run.ts`, `lead-dispatch.ts`, `lead-launch-limits.ts`, `lead-run-budget.ts`), the evaluation runner, the audit, verified release |
| `src/harness/`       | The only directory that may import `@deepseek-ai/*`; both runtime adapters, sandbox/profile config, role allowlists, installation checks, the mock runtime                                                                           |
| `src/agents/`        | Specialist role prompts and per-role notes                                                                                                                                                                                           |
| `src/tools/`         | Application-owned typed tools: guarded fetch, search, paged read, text windows                                                                                                                                                       |
| `src/evidence/`      | The immutable evidence ledger, packet ingestion, deterministic claim verification, value matching                                                                                                                                    |
| `src/output/`        | Compilation of verified evidence into the PB-019 response; versioned snapshot readers                                                                                                                                                |
| `scripts/`           | CLI entry points (`lead:run`, `evaluation:run`, `audit:run`, the demo scripts)                                                                                                                                                       |
| `tests/`             | 140 test files at the tag; 146 at main's head; fixtures and helpers hold no tests                                                                                                                                                    |

### 3.3 Permission enforcement

Every agent role has an explicit tool allowlist
(`src/harness/tool-permissions.ts`); anything unlisted is denied, recorded
(structured `who/what/why` records, never contents), and never executed.
Enforcement sits at the real execution boundary — a role with no policy
never starts a session, a child's allowlist may narrow but never exceed its
role's, and `callTool` re-checks permission immediately before a tool's
`execute` runs. Raw filesystem and shell tools are in no default role
policy, and the canonical-write tools that promote facts into `evidence/`
and `output/` are ungrantable to every role. Both runtimes share the same
controller, so the credential-free mock enforces exactly what the live
adapter does. Details: `docs/tool-permissions.md`.

### 3.4 Harness embedding and pinning

The DeepSeek adapter embeds the harness through its supported SDK surface
(`dsh --profile sdk`, JSON-RPC 2.0 over stdio), spawning the child **inside
the workspace directory** so the harness's `workspace-write` sandbox
confines agent file writes to that workspace. The adapter pins the
permission mode itself, passes the child only an allowlisted subset of the
environment, and patches out every delegation-starting tool so only the
application's orchestration layer can launch subagents, at exactly one
level of depth. The harness is pinned to exactly `0.1.5-rc.2` across its
whole package family via pnpm overrides; Node ≥ 22.19.0 and pnpm 11.7.0 are
pinned in `package.json`; CI pins the runner OS and action SHAs. Details:
`docs/architecture.md`, `docs/delegation-depth.md`, `docs/ci.md`.

## 4. How data flows through a run

A run is a directory tree under `tmp/` (gitignored); every artifact in it
is a schema-validated JSON record, most of them content-addressed.

```
 research request (PB-008)          document bundle (optional)
        │  validated intake                │  files + sources.manifest.json
        ▼                                  ▼
 stakeholder workspace (PB-010) ◄── document manifest (PB-009, hash-stamped)
        │
        ▼
 field coverage (PB-011) ── one record per requested field: pending → assigned
        │                    → attempted → completed (transitions are enforced)
        ▼
 Workspace Lead (PB-016/PB-066)
        │  writes the plan, then loops: pick field → launch one agent →
        │  validate its packet → save state (resumable; budget-checked)
        ▼
 specialist agent launch (PB-065, on the Claude runtime)
        │  tools behind the permission gate (PB-063): guarded web fetch,
        │  web search, paged file/PDF read; every fetch captured as a
        │  first-class source document (PB-064); refusals recorded (PB-076)
        ▼
 Research Packets (PB-004) ── proposed facts, each with exact supporting
        │                       passages, source records, method, conflicts
        ▼
 packet ingestion (PB-039/PB-040) ──► evidence store (PB-021, immutable,
        │                              append-only `evidence/*.jsonl`)
        ▼
 claim verification (PB-038) ── re-proves every stored proposal against the
        │                         artifacts it cites → verdict records under
        │                         `verification/` (verified / unsupported /
        │                         contradicted / unverifiable)
        ▼
 verified release (PB-042) ── assembles the PB-019 dossier output ONLY after
        │                        contract, invariant, completion, verification,
        │                        and audited-review gates pass; otherwise it
        │                        fails closed and preserves the candidate
        ▼
 entitlement audit (PB-041) ──► scoring against a reference (PB-044/PB-075)

 sidecar at every boundary: diagnostics + checkpoints (PB-048) →
 `diagnostics/events.jsonl`, and — with Langfuse keys configured — one
 redacted trace per run in a shared trace UI (content capture opt-in).
```

Two ways to drive this pipeline:

- **The evaluation path** (`pnpm evaluation:run`) replays a prepared case —
  the Sanger four-parcel assemblage — over _saved_ public sources, offline
  and credential-free in dry-run mode. This is the reproducible regression
  path and the one CI-adjacent demonstration that needs no keys.
- **The live Lead path** (`pnpm lead:run`) is real research: the Lead
  launches Claude agents that fetch and read live sources under a run
  budget and a dated, single-use authorization file
  (`{ ceilingUsd, maxRequests, authorizedBy, date }`). Dry runs send
  nothing. Both paths land in the same workspace layout and the same
  verification and release machinery.

## 5. Key design choices

1. **The harness can be replaced.** All harness-specific code lives in
   `src/harness/`; everything else programs against the application-owned
   `HarnessRuntime` interface. The harness is developer-preview software
   with breaking changes between releases, so it is pinned to exactly
   `0.1.5-rc.2` — and if it is upgraded or swapped, only that directory
   changes.
2. **Agents propose; deterministic services own the ledger.** A model can
   only return a _proposal_ (a `ResearchPacket` with sources and exact
   support). Adoption into `evidence/*.jsonl` is a deterministic step no
   agent can bypass, and the canonical-write tools are ungrantable.
3. **Verification and release fail closed.** Nothing is `verified` unless a
   re-proof succeeds, and the semantic "does this passage support this
   value" judgment requires an explicitly injected reviewer — with none,
   release stops at a structured `review-unavailable` result and preserves
   the candidate. A missing, mismatched, tampered, or non-passing record
   set never releases.
4. **Cost is controlled before the request, not after.** Every live call
   reserves cost and tokens synchronously before HTTP; in-flight
   reservations count against one run budget (within one runtime — the
   shared-budget caveat is in the security notes, A.7); live runs require a
   dated authorization file that pays for exactly one run. Unknown usage is
   never counted as zero. Decided ceiling: $5 and 240 requests per run (160 before PB-068); the
   December 6 PB-068 exercise made 14 paid runs — every one inside its $5
   ceiling, the best at $2.18, with the two final-code runs each publishing
   9 verified values (8 agreeing with the reference, none wrong) at $2.00
   and $2.24 (QA summary §3.5). These are the team's own enforcement
   limits, not a provider-side cap.
5. **Honesty is a schema requirement.** Unresolved information is expressed
   as statuses (`not-found`, `unavailable`, `requires-document`) and
   `remainingFieldIds` — never as nulls or placeholders. Text is preserved
   byte-verbatim because findings quote sources; empty collections are
   always emitted, never omitted. Internal bookkeeping (coverage states,
   authority levels) never leaks into the stakeholder output.
6. **Everything is a validated, immutable record.** Zod schemas are the
   contracts; snapshots are content-addressed and never rewritten;
   deterministic exports from identical state are byte-identical; format
   versions dispatch explicitly and unknown versions fail closed. The value
   encodings behind this are finalized in ADR 0001
   (`docs/adr/0001-output-contract.md`).
7. **Tests are credential-free by design.** The whole suite runs on a mock
   runtime and fixtures; no test ever calls a model or needs a key, so the
   gate that protects `main` costs nothing and cannot leak secrets.
   CI enforces format, lint, typecheck, tests, build, and harness
   verification on every push and PR.

## 6. Known limits

Stated plainly; the prioritized list with next steps is in
`docs/d7/Backlog_Known_Issues_Roadmap.md`.

- **Saved vs. discovered sources.** The scored Sanger evaluation reads
  sources a person collected and saved beforehand; it proves reading,
  citing, and assembling over real data, not independent discovery. The
  live Lead path is the discovery path, and it is young: bounded windows,
  a conservative budget arithmetic, and a small number of real runs so far —
  the December 6 exercise (14 paid runs, QA summary §3.5) had its two
  final-code runs each verify 9 of the site's 22 requested fields at $2.00
  and $2.24, with field-level results varying between runs on the same
  code, so one run is not yet a stable measure.
- **Permission enforcement has a documented residual risk.** Harness-native
  tools inside a live model session cannot be intercepted per-call on the
  pinned harness version; the exposure is bounded because no default policy
  grants any mutating harness-native tool.
- **Delegation confinement** rests on the pinned loader's documented
  `disabled` behavior for agent-starting tools; the composed configuration
  is verified structurally, not yet with a live model run.
- **Usage reporting is best-effort.** The pinned harness SDK does not
  guarantee per-run usage on the wire; cost estimates are conservative
  reservations (never refunded), and elapsed time/tool counts are always
  recorded.
- **Platform:** the full suite needs a sandbox that permits restricted
  child processes. On Windows three environment-only tests fail
  (`verify-installation`, `typed-writers`, `lead-resume`); all pass on the
  GitHub runner. One timing-sensitive tool-loop test can fail under
  full-suite load and passes alone.
- **The DeepSeek web-tool route** (harness-native `web_search`/`web_fetch`)
  remains available on the DeepSeek route only; live research runs on
  Claude use the application-owned guarded tools instead.
- **Number matching in verification is textual** (backlog #11): a value
  must be written in the cited passage the same way it is output ("25
  feet" matches, "twenty-five" or a unit conversion does not). Calculated
  fields are re-derived and verified deterministically instead; review
  `unsupported` verdicts by hand.
- **A stopped Lead run cannot be resumed from the CLI** (backlog #12): one
  authorization pays for one run, and only fields waiting on a document
  can continue (`lead:supply` + `lead:follow-up`); full resume is
  reachable only from code, and a CLI `lead:resume` is roadmap work.
- **No HTTP API, no database, no hosting** — by design for this scope.
  Research planning/routing sophistication and calculators are the main
  capability gaps recorded in the backlog.
