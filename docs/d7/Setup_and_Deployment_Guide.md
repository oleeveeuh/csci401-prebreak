# Prebreak — Setup and Deployment Guide (Deliverable 7)

CSCI 401, Fall 2026, Team 2 "Prebreak" (Olivia Liau, Ian Gravallese, Jin Yang,
Kamal Nallandighal, Rishi Sujit).

Written for a developer who did not build this system. Every command below is
copy-pastable from a fresh clone of `main`. Companion documents live in
`docs/d7/`; the system map is `System_Overview_and_Architecture.pdf`.

## 1. Prerequisites

| Requirement | Version                             | Check            | Notes                                                                                                                                   |
| ----------- | ----------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| OS          | macOS or Linux                      | —                | Developed on macOS. Windows works through the harness's PowerShell stack, but three tests fail there for environment reasons only (§8). |
| Node.js     | ≥ 22.19.0 (CI pins exactly 22.19.0) | `node --version` | Older versions fail verification with a clear message.                                                                                  |
| pnpm        | 11.7.0                              | `pnpm --version` | Supplied by Corepack (next step); do not install a different version globally.                                                          |
| git         | any recent                          | `git --version`  |                                                                                                                                         |
| API keys    | none needed yet                     | —                | Install, verification, tests, and dry runs need **no key and no network** beyond package install.                                       |

```sh
node --version        # must be >= 22.19.0
corepack enable       # pnpm 11.7.0 comes from package.json's packageManager field
pnpm --version        # must print 11.7.0
```

## 2. Install

```sh
git clone git@github.com:oleeveeuh/csci401-prebreak.git
cd csci401-prebreak
git checkout v1.0.1-d7        # the tagged handoff release (or stay on main)
pnpm install --frozen-lockfile
```

The first install takes a minute and builds a few native addons the harness
needs (approved via `allowBuilds` in `pnpm-workspace.yaml`). The
`--frozen-lockfile` flag is not optional hygiene: the DeepSeek Harness pin is
enforced through the lockfile, and a floating install can break
`pnpm verify:harness`.

## 3. Configure the environment (every variable)

```sh
cp .env.example .env
```

`.env` is gitignored and loaded automatically by the scripts that need it.
**Never commit a real `.env`, and never send keys by email or chat** — hand
them over through a secrets manager or an in-person/keyed transfer (see
§3.2 for what the stakeholder actually needs). Tests never read a key; a
missing key is only an error when you explicitly run something live.

| Variable                   | Used for                                                                                                                      | Required for                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `DEEPSEEK_API_KEY`         | Model calls, harness-native web search and fetch on the default route                                                         | Live runs on the DeepSeek route only. Not the live research path. |
| `DEEPSEEK_BASE_URL`        | Optional endpoint override (proxy)                                                                                            | Never                                                             |
| `ANTHROPIC_API_KEY`        | Claude on either path: the harness `anthropic` route (`--provider anthropic …`) or the direct adapter that live Lead runs use | Live Lead runs and `--live` evaluation. Dry runs never use it.    |
| `CLAUDE_MODEL`             | Model for the direct Claude adapter (default Sonnet-class)                                                                    | Never (optional)                                                  |
| `CLAUDE_ROLE_MODELS`       | Per-role model overrides, JSON object, e.g. `{"document-scout":"claude-haiku-5-5"}`                                           | Never (optional)                                                  |
| `DSH_PERMISSION_MODE`      | Harness sandbox mode; the adapter pins `workspace-write` itself                                                               | Never (optional)                                                  |
| `DSH_HOME`                 | Persistent harness home; default is a disposable temp dir per launch                                                          | Never (optional)                                                  |
| `LANGFUSE_PUBLIC_KEY`      | Langfuse project public key — enables trace export                                                                            | Never (optional)                                                  |
| `LANGFUSE_SECRET_KEY`      | Langfuse project secret key — **never commit**; both keys together enable export                                              | Never (optional)                                                  |
| `LANGFUSE_BASE_URL`        | Cloud region or self-hosted base; default `https://cloud.langfuse.com` (EU)                                                   | Match your project's region                                       |
| `LANGFUSE_CAPTURE_CONTENT` | `true` = also export prompts/replies with trace spans. Off by default.                                                        | Never (optional)                                                  |

Only an allowlisted subset of these (`PATH`, `HOME`, locale/term variables,
the DeepSeek keys) reaches the harness child process
(`src/harness/profile-config.ts`). A key is never printed; enabling with
only one Langfuse key is refused by naming the missing variable.

### 3.1 Langfuse tracing — bring your own project

Langfuse is optional tracing (one trace per live run; nothing is exported
without keys, and dry runs export nothing). The team's shared project has a
limited seat count, so **the recommended handoff path is for the stakeholder
or new developer to create their own free Langfuse project** — it takes
about five minutes and needs nothing from the team:

1. Sign up at <https://cloud.langfuse.com> (free tier; pick the region
   closest to you — EU, US, or Japan).
2. Create an organization and a project (any names, e.g. `prebreak`).
3. In the project: **Settings → API Keys → Create new API keys**, and copy
   the **public** (`pk-lf-…`) and **secret** (`sk-lf-…`) keys when shown
   (the secret is shown once).
4. Put the pair and your region's base URL in `.env`:

   ```dotenv
   LANGFUSE_PUBLIC_KEY=pk-lf-...your public key...
   LANGFUSE_SECRET_KEY=sk-lf-...your secret key...
   LANGFUSE_BASE_URL=https://us.cloud.langfuse.com   # must match your region
   ```

   | Region | `LANGFUSE_BASE_URL`                                   |
   | ------ | ----------------------------------------------------- |
   | EU     | `https://cloud.langfuse.com` (the default if omitted) |
   | US     | `https://us.cloud.langfuse.com`                       |
   | Japan  | `https://jp.cloud.langfuse.com`                       |

5. (Opt-in) add `LANGFUSE_CAPTURE_CONTENT=true` if you want prompts and
   model replies in the trace, not just metadata.
6. Verify with the dry-run evaluation in §5.2 — it prints
   `langfuse: N events accepted, N sent, 0 rejected, 0 dropped` and your
   project's Traces page shows one trace tagged `evaluation`, `dry-run`.

A key from one region/project will not authenticate against another. Setting
only one of the two keys disables export entirely (the command tells you
which variable is missing). Full details, including per-developer key pairs
against a shared project and rotation steps:
`docs/team-observability-setup.md`.

### 3.2 What the stakeholder needs vs. what they must never receive

- **Stakeholders should never receive** `ANTHROPIC_API_KEY`,
  `LANGFUSE_SECRET_KEY`, or the team's `.env` (policy in
  `docs/team-observability-setup.md` §6). They run dry runs without any
  key, and live runs with their own key and their own authorization file.
- Hand real secrets through a secrets manager or a direct secure channel —
  not the repo, not normal email — and record rotation steps and expiry
  dates in the handoff checklist.

## 4. Verify the installation from scratch

No `.env` needed for any of this:

```sh
pnpm verify:harness   # 15 checks: Node version, exact harness pin, composed
                      # headless profile, nine required capabilities, the
                      # workspace-write sandbox row, a clean SDK boot
pnpm test             # the full suite — 2,414 tests across 140 files at the
                      # tag; 2,494 across 146 at main's head (QA summary) —
                      # on the credential-free mock runtime; no keys, no network
pnpm build            # production build to dist/
```

`pnpm verify:harness` must end with `DeepSeek Harness verification passed`
and every line starting with `PASS`. If launch checks fail with `EPERM` or
`EACCES`, your sandbox forbids restricted child processes — run the suite
where they are permitted (a normal macOS/Linux shell, or the GitHub runner);
do not bypass the sandbox.

The daily development loop (all five must pass before merging):

```sh
pnpm typecheck && pnpm lint && pnpm format && pnpm test && pnpm build
```

## 5. Run the system (smoke tests)

### 5.1 Credential-free example workspace

```sh
pnpm workspace:example
```

Creates `tmp/example-workspaces/example-project/`, seeds the development
catalog fixture, and runs the Workspace Lead skeleton end to end (inspect →
plan → one depth-1 subagent → run record). Expected tail:

```
inspection valid:  true
skeleton run:      completed (run-…)
packet status:     not-researched
run record:        …/tmp/example-workspaces/example-project/audit/audit-draft.json
```

Inspect what it produced:

```sh
cat tmp/example-workspaces/example-project/workspace.json
cat tmp/example-workspaces/example-project/plan/research-plan.json
```

### 5.2 Evaluation dry run — the Sanger case, no keys, no spend

```sh
pnpm build
pnpm evaluation:run
```

Runs every request in the committed Sanger case
(`examples/evaluation/sanger-run-01/`) through intake, the lookup stages
over saved sources, ingestion, the deterministic steps, and the fixed
finding rules, and writes a validated run record under
`tmp/evaluation/sanger-run-01/<runId>/`. Expected: the case completes in
`dry-run` mode, `modelRequests` is `0` (the Anthropic key is never read),
exit code 0 — and, if you configured Langfuse in §3.1, the summary line
`langfuse: N events accepted, …` plus one trace in your project.

**About the saved sources:** the case's bundle is committed, but four large
or licence-restricted files are kept out of git (see `.gitignore`). The dry
run works without them; the manifest `examples/evaluation/sanger-run-01/sources.manifest.json`
keeps each one's original URL and SHA-256 so you can re-fetch and check
them if you want the exact bytes.

### 5.3 Live Lead run — real research, paid, authorized

This is the real capability: the Lead plans the run and drives Claude agents
with live web tools. It spends real money, so it is gated three ways: a key
in `.env`, a **dated authorization file**, and the budget itself.

```sh
pnpm build
# 1) Rehearse: sends nothing, spends nothing, exports nothing.
pnpm lead:run -- tmp/lead-runs --request examples/lead/sanger-site-no-documents/request.json --dry-run
# 2) Write an authorization file (outside the repo; 'authorization*.json'
#    is gitignored). One file pays for exactly ONE run.
cat > authorization.my-run.json <<'EOF'
{ "ceilingUsd": 5, "maxRequests": 160, "authorizedBy": "your name", "date": "2026-12-06" }
EOF
# 3) The live run.
pnpm lead:run -- tmp/lead-runs --request examples/lead/sanger-site-no-documents/request.json \
  --authorization authorization.my-run.json
```

Expected: a workspace is created under `tmp/lead-runs/task-<hash>/`, the run
plans and launches per-field agents (visible as they go), and it writes a
typed run result, a spend receipt, and — with Langfuse configured — one
`lead-run` trace. With no authorization file the run exits with a clear
error; the date in the file must be today's date. Live runs to date: two
November 2026 runs at about $0.50 each; on December 6 the PB-068 exercise
made 14 paid runs — every one inside its $5 ceiling (best $2.18; the two
final-code runs, committed on the `results/sanger-lead-runs-2026-12-06`
branch, each published 9 verified values at $2.00 and $2.24). See the QA
summary §3.5. Full command reference: `docs/workspace-lead.md`; scoring:
`pnpm audit:run` and `docs/run-scoring.md`.

### 5.4 Run your own research task

The same command researches any property, not just the team's example. A
task is a PB-008 request file; the committed example doubles as a template:

```sh
cp examples/lead/sanger-site-no-documents/request.json tmp/my-task.json # then edit
pnpm build
mkdir -p tmp/my-runs
pnpm lead:run -- tmp/my-runs --request tmp/my-task.json --dry-run # free rehearsal
# live: repeat without --dry-run and with --authorization (§5.3, step 2)
```

What to edit in the file: `taskId` (any unique string), `subject` (APN plus
jurisdiction/county/state), `projectContext` notes, and `requestedFieldIds`
— field IDs come from the 139-field catalog
(`examples/sponsor/site-dossier-catalog.v1.json`). `documents` is optional;
if your task has its own PDFs or pages, keep the request file beside their
folder (the bundle defaults to the request's own directory) or pass
`--bundle <dir>` explicitly. Contract details: `docs/research-request.md`;
the full command reference (limits, refusals, tracing):
`docs/workspace-lead.md`. Every run — yours included — produces the same
durable workspace, evidence ledger, verification records, and dossier
output as the Sanger examples.

## 6. Continuous integration

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs one job,
**`CI / checks`**, on every push and pull request:

| Step                      | Command                                        | Fails the job |
| ------------------------- | ---------------------------------------------- | ------------- |
| Install                   | `pnpm install --frozen-lockfile`               | Yes           |
| Format / Lint / Typecheck | `pnpm format` / `pnpm lint` / `pnpm typecheck` | Yes           |
| Test                      | `pnpm test`                                    | Yes           |
| Build                     | `pnpm build`                                   | Yes           |
| Harness verification      | `pnpm verify:harness`                          | Yes           |

Pinned toolchain: Node exactly 22.19.0, pnpm 11.7.0 (Corepack), frozen
lockfile, harness exactly `0.1.5-rc.2`, runner `ubuntu-24.04`, actions
pinned to commit SHAs. Cost controls: one job (install once), a cached pnpm
store, superseded-run cancellation, a 15-minute cap. **CI references no
repository secrets**; `DEEPSEEK_API_KEY` is forced empty and tests use the
mock runtime, so the pipeline cannot leak credentials.

Docs-only PRs are merged once CI passes. Branch protection (making
`CI / checks` required on `main`) is a repository-settings task for the
owner: **Settings → Branches → Add rule** on `main` with required status
check `CI / checks`.

## 7. Deployment

There is no hosted deployment: Prebreak is a local CLI system, and its
runtime state lives entirely in gitignored directories (`tmp/`, harness
homes) that are recreated per run. A "release" is therefore:

1. `main` is green (all six CI checks) and contains the change;
2. the release is tagged and published on GitHub — the handoff release is
   [`v1.0.1-d7`](https://github.com/oleeveeuh/csci401-prebreak/releases/tag/v1.0.1-d7).

**Rollback** is `git checkout v1.0.0-d7` (or any earlier tag/commit) plus
`pnpm install --frozen-lockfile && pnpm build`. **Smoke-testing a release**
is §5 of this guide in order: install → verify:harness → tests → the
dry-run evaluation. That sequence is the deployment check.

## 8. Troubleshooting

| Symptom                                                                                   | Cause and fix                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm verify:harness` fails on Node version                                               | Install Node ≥ 22.19.0. The FAIL line names the requirement.                                                                                                                            |
| Launch checks fail with `EPERM`/`EACCES`                                                  | Your sandbox blocks restricted child processes. Run in a normal shell or the GitHub runner; do not disable the sandbox.                                                                 |
| Three test files fail on Windows (`verify-installation`, `typed-writers`, `lead-resume`)  | Known environment-only failures; the same tests pass on Linux CI.                                                                                                                       |
| `refuses a stale dist/` (or similar) from a script                                        | You edited source without rebuilding. Run `pnpm build` first.                                                                                                                           |
| Live run exits with an authorization error                                                | The file must be dated today, must not have been spent already (one file = one run, tracked by a ledger outside the output folder), and its path must be passed with `--authorization`. |
| Langfuse export silently absent                                                           | Both keys must be set and `LANGFUSE_BASE_URL` must match the project's region; one key alone disables export (the command names the missing variable).                                  |
| Timing-sensitive test `stops at the deadline while a tool call hangs` fails in a full run | Known flake under load (25 ms deadline vs. a 31 ms fake turn); rerun the file alone. Recorded in the QA summary.                                                                        |
| `pnpm install` rebuilds or drifts                                                         | Always `--frozen-lockfile`; the harness pin is enforced through `pnpm-workspace.yaml` overrides + lockfile.                                                                             |
