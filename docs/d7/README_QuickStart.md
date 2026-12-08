# Prebreak — Quick Start (Deliverable 7)

CSCI 401, Fall 2026, Team 2 "Prebreak" (Olivia Liau, Ian Gravallese, Jin Yang,
Kamal Nallandighal, Rishi Sujit).

**Purpose.** Prebreak is an entitlement-research pipeline for real-estate
development: it takes a validated research request (a property plus a
selection of fields from a 139-field site-dossier catalog), gathers evidence
from public records, and produces a contract-valid, source-cited dossier
draft — every value backed by a cited passage or an explicit honest status,
with conflicts preserved. The audience is the stakeholder's team and the
developer maintaining this engine; the system map is in
[System_Overview_and_Architecture](System_Overview_and_Architecture.md), the
full setup in the
[Setup and Deployment Guide](Setup_and_Deployment_Guide.md).

**Live URL.** None — Prebreak is a local CLI system by design (no HTTP API,
no database, no hosting). A "release" is a git tag; the handoff release is
[`v1.0.1-d7`](https://github.com/oleeveeuh/csci401-prebreak/releases/tag/v1.0.1-d7)
(`v1.0.0-d7` is the originally verified checkpoint).

**Stack in one line.** TypeScript 5.9 on Node ≥ 22.19 (pnpm 11.7 monorepo),
Zod-validated contracts everywhere, DeepSeek Harness `0.1.5-rc.2` (pinned)
and the Anthropic API as the two agent runtimes behind one adapter
interface, Vitest + GitHub Actions CI, optional Langfuse tracing.

## Local run in 5 steps

Everything runs on macOS and Linux; no API key is needed until step 6 (live
runs), which is optional.

```sh
# 1. Prerequisites: Node >= 22.19.0 and pnpm 11.7.0 (via Corepack)
node --version && corepack enable && pnpm --version

# 2. Get the code and install (first install builds a few native addons)
git clone git@github.com:oleeveeuh/csci401-prebreak.git && cd csci401-prebreak
git checkout v1.0.1-d7   # the released handoff version — paid-run fixes and
                         # the current docs; v1.0.0-d7 is the originally
                         # verified checkpoint
pnpm install --frozen-lockfile

#    Already cloned earlier? Fetch first — your clone may predate the tag.
#    git fetch origin --tags && git checkout v1.0.1-d7

# 3. Verify the pinned harness installation — 15 PASS lines, no key, no network
pnpm verify:harness

# 4. Run the test suite (2,498 total: 2,494 passed / 4 skipped across 146
#    files — the tag is main's head) and build — still no keys
pnpm test && pnpm build

# 5. Run the system: the Sanger evaluation dry run (no keys, no spend)
pnpm evaluation:run
```

Expected at step 5: the case completes in `dry-run` mode with `modelRequests:
0`, a validated run record under `tmp/evaluation/`, and exit code 0. To go
further: a credential-free example workspace is `pnpm workspace:example`; a
real (paid, authorized) research run is the live Lead run in the setup
guide, §5.3 — it needs `ANTHROPIC_API_KEY` in a gitignored `.env` and a
dated authorization file.

## Deploy in 5 steps

There are no servers to deploy; shipping a change means a tagged release of
`main`.

1. Open a PR into `main` — CI runs format, lint, typecheck, tests, build,
   and harness verification on every push (docs-only PRs merge once CI
   passes).
2. Prove the merged state with the release smoke test: `pnpm install
--frozen-lockfile && pnpm build && pnpm evaluation:run` (setup guide,
   §5 and §7).
3. Record the change in `docs/d7/ChangeLog_and_Version_History.md`.
4. Tag it: `git tag -a vX.Y.Z-d7 -m "…" && git push origin vX.Y.Z-d7`.
5. Publish: `gh release create vX.Y.Z-d7 --title "…" --notes "…"`. Rollback
   is `git checkout <tag>` + reinstall — nothing else persists between runs.

## Where everything lives

| Document                                                                                    | File                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| System overview and architecture                                                            | [docs/d7/System_Overview_and_Architecture.md](System_Overview_and_Architecture.md) · [PDF](pdf/System_Overview_and_Architecture.pdf)                                  |
| Setup and deployment (every env var, Langfuse bring-your-own, smoke tests, troubleshooting) | [docs/d7/Setup_and_Deployment_Guide.md](Setup_and_Deployment_Guide.md) · [PDF](pdf/Setup_and_Deployment_Guide.pdf)                                                    |
| Testing and QA summary                                                                      | [docs/d7/Testing_and_QA_Summary.md](Testing_and_QA_Summary.md) · [PDF](pdf/Testing_and_QA_Summary.pdf)                                                                |
| Security, privacy, and accessibility/UX notes                                               | [docs/d7/Security_Privacy_and_Accessibility_UX_Notes.md](Security_Privacy_and_Accessibility_UX_Notes.md) · [PDF](pdf/Security_Privacy_and_Accessibility_UX_Notes.pdf) |
| Backlog, known issues, roadmap                                                              | [docs/d7/Backlog_Known_Issues_Roadmap.md](Backlog_Known_Issues_Roadmap.md) · [PDF](pdf/Backlog_Known_Issues_Roadmap.pdf)                                              |
| Changelog and version history                                                               | [docs/d7/ChangeLog_and_Version_History.md](ChangeLog_and_Version_History.md)                                                                                          |
| Submission index (who owns what)                                                            | [docs/deliverable-7.md](../deliverable-7.md)                                                                                                                          |
| Final demo video                                                                            | `docs/d7/Team2_Project_D7_Demo.mp4` — added at submission                                                                                                             |
| Operations runbook · API and data reference                                                 | `docs/d7/pdf/` — rows 3–4, in progress                                                                                                                                |

Deeper references, in the order a new developer usually needs them:
`docs/workspace-lead.md` (the Lead loop and `lead:run`), `docs/ci.md` (the
gate), `docs/claude-integration.md` (cost control and the two Claude paths),
`docs/tool-permissions.md` (who may call what), `docs/diagnostics.md`
(diagnostics, checkpoints, Langfuse traces), and the ADR
(`docs/adr/0001-output-contract.md`) for the output value encodings.

## Extending it

- Add a typed tool: `docs/adding-a-tool.md`. Add an agent role:
  `docs/adding-an-agent.md`. Coding standards: `docs/development-standards.md`.
- The one boundary rule: only `src/harness/` may import
  `@deepseek-ai/*` — everything else programs against the application-owned
  `HarnessRuntime` interface (`src/harness/types.ts`).
- Tests are credential-free by design; new code ships with tests that run
  on the mock runtime (`src/harness/mock-runtime.ts`), never a live model.
