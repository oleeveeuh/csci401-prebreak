# Prebreak — Setup and Deployment Guide (D7 Handoff, Doc 2 of 4)

Reflects main at a2e2342fa80f4841fa1ab0e9ab58682ec1c05121, 2026-12-06
20:47:24 -0800 (Pacific).

Purpose: get a new developer from a fresh checkout to a verified
install, offline smoke tests, and a safe first paid Lead run. No
web app, no server, no database. "Deploy" here means running the
engine safely.

## 1. Purpose, audience, and five-minute orientation

### What you will have at the end

- A clean checkout of the engine at `<repo>`.
- Dependencies installed, type-checked, linted, formatted, and
  tested. On the pinned commit the suite reports 2,494 tests in
  146 files, all passing in about 47 s. Four tests skip
  conditionally on this platform; see "What the four skipped tests
  need" below.
- The ability to run two paths:
  - **Lead run** — `pnpm lead:run`, the agent-driven research
    engine. Reads a `ResearchRequest`, delegates each requested
    field to a specialist agent under a dollar/request ceiling,
    publishes a verified `ResearchOutput`. Writes files under
    `<workspace>/`.
  - **Evaluation run** — `pnpm evaluation:run`, the saved-source
    evaluation harness. Reads a case directory (saved public
    records plus a request), runs deterministic lookup stages and
    specialists against the saved files, writes a run record
    scorable by `pnpm audit:run`.

### What costs money, what does not

| Action                                                                         | Cost                                                                                   | Network                                                         |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                                               | $0                                                                                     | npm registry only                                               |
| `pnpm build`, `typecheck`, `lint`, `format`, `test`                            | $0                                                                                     | none                                                            |
| `pnpm verify:harness`                                                          | $0                                                                                     | none (writes to a temp directory)                               |
| `pnpm workspace:research-example`                                              | $0                                                                                     | none                                                            |
| `pnpm evaluation:run` (default dry)                                            | $0                                                                                     | none                                                            |
| `pnpm lead:run ... --dry-run`                                                  | $0                                                                                     | none                                                            |
| `pnpm claude:smoke --dry-run`                                                  | $0                                                                                     | none                                                            |
| `pnpm claude:smoke --live`                                                     | small, exact figure not stated in the repo; costs money                                | api.anthropic.com                                               |
| `pnpm lead:run ... --authorization <file>` (live)                              | up to the authorization's `ceilingUsd` (hard-capped at $5 by `checkLeadAuthorization`) | api.anthropic.com and whatever `web_fetch` / `web_search` reach |
| `pnpm lead:follow-up --authorization <file>`                                   | up to its own authorization's ceiling                                                  | same as `lead:run` live                                         |
| `pnpm evaluation:run --live --authorization <file>`                            | up to that authorization's ceiling                                                     | same                                                            |
| `pnpm audit:run --live --authorization <file>`                                 | small (audit-judge calls); its own authorization                                       | api.anthropic.com                                               |
| Restoring the county-parcels export via `node scripts/sanger-bundle.mjs fetch` | $0                                                                                     | Fresno County ArcGIS endpoints (public)                         |

A **dry run** writes a workspace and prints a plan but makes no
model call. Only commands with `--live` or an `--authorization`
flag (and `pnpm claude:smoke --live`) ever call a model.

## 2. Prerequisites

### Required

- **Node.js** — `>=22.19.0` per `<repo>/package.json` `engines`.
  Verified on `v26.10.0` in a fresh clone. Check with
  `node --version`.
- **pnpm** — `pnpm@11.7.0` per `<repo>/package.json`
  `packageManager`. Verified on `11.7.0`. The simplest way to
  install is Corepack:

  ```
  corepack enable
  corepack prepare pnpm@11.7.0 --activate
  ```

  (Documented at `<repo>/README.md:117-128`.)

- **git** — any recent version.

### OS

Verified on **macOS, Darwin 24.6.0** (Apple Silicon) in a fresh
clone. Other OSes:

- **Linux** — the CI job runs on `ubuntu-24.04` (see
  `<repo>/.github/workflows/ci.yml`). Treat as verified for the
  pnpm-run checks; a live Lead run has not been performed on
  any OS.
- **Windows** — several vitest files use
  `it.skipIf(process.platform === 'win32')`, so some filesystem
  tests are known to skip. Live runs have never been attempted
  on Windows.

## 3. Environment variables and secrets

A `.env.example` exists at `<repo>/.env.example` (48 lines) and is
the canonical reference. Copy it to `.env` and fill only the
variables you actually need.

### Variables the code reads

| Name                       | Required for                                                                                                                                                     | Placeholder                             | Notes                                                                                                                                                                                                                                                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`        | `pnpm lead:run` live, `pnpm lead:follow-up`, `pnpm evaluation:run --live`, `pnpm claude:smoke --live`, `pnpm audit:run --live`                                   | `sk-ant-REPLACE-ME`                     | Read by `scripts/run-lead-research.mjs:217`, `scripts/run-lead-follow-up.mjs:107`, `scripts/run-evaluation-case.mjs:214`, `scripts/claude-smoke.ts:17`. The Claude adapter at `<repo>/src/harness/claude-adapter.ts:356` calls `https://api.anthropic.com/v1/messages` directly (no `@anthropic-ai/sdk` package). |
| `DEEPSEEK_API_KEY`         | Only the `workspace:example --live` demo and any DeepSeek-route workflow. **Not** required by `lead:run`, `lead:follow-up`, `evaluation:run`, or `claude:smoke`. | `sk-ds-REPLACE-ME`                      | `.env.example` lists it as "Required for live agent runs on the default model route," but `lead:run` uses the Claude adapter (PB-045); set it only if running the DeepSeek-route demo. Confirm your intended path before adding this.                                                                             |
| `DEEPSEEK_BASE_URL`        | Optional DeepSeek endpoint override                                                                                                                              | `https://api.deepseek.example`          | —                                                                                                                                                                                                                                                                                                                 |
| `CLAUDE_MODEL`             | Optional override for the direct Claude adapter                                                                                                                  | `claude-sonnet-5-5`                     | Default pinned in `<repo>/src/harness/claude-config.ts:15` to `claude-sonnet-5-5`.                                                                                                                                                                                                                                |
| `CLAUDE_ROLE_MODELS`       | Optional role-to-model JSON record for the direct adapter                                                                                                        | `{"document-scout":"claude-haiku-5-5"}` | Ignored by the smoke test (pinned to Sonnet).                                                                                                                                                                                                                                                                     |
| `DSH_PERMISSION_MODE`      | Optional harness sandbox                                                                                                                                         | `workspace-write`                       | Defaults to `workspace-write`. Others: `read-only`, `danger-full-access`.                                                                                                                                                                                                                                         |
| `DSH_HOME`                 | Optional per-launch harness home                                                                                                                                 | `/tmp/dsh-home`                         | When unset, the adapter creates a disposable home in the OS temp directory.                                                                                                                                                                                                                                       |
| `LANGFUSE_PUBLIC_KEY`      | Optional tracing                                                                                                                                                 | `pk-lf-REPLACE-ME`                      | Both Langfuse keys are required to enable tracing.                                                                                                                                                                                                                                                                |
| `LANGFUSE_SECRET_KEY`      | Optional tracing                                                                                                                                                 | `sk-lf-REPLACE-ME`                      | Same.                                                                                                                                                                                                                                                                                                             |
| `LANGFUSE_BASE_URL`        | Optional (region or self-hosted)                                                                                                                                 | `https://cloud.langfuse.com`            | Default.                                                                                                                                                                                                                                                                                                          |
| `LANGFUSE_CAPTURE_CONTENT` | Optional opt-in to export prompts and replies                                                                                                                    | `true`                                  | Off by default.                                                                                                                                                                                                                                                                                                   |

### Proposed `.env` to copy from `.env.example`

```
# Live Lead and evaluation runs
ANTHROPIC_API_KEY=sk-ant-REPLACE-ME

# Only if you run workspace:example --live on the DeepSeek route
# DEEPSEEK_API_KEY=sk-ds-REPLACE-ME

# Optional tracing (set both to enable)
# LANGFUSE_PUBLIC_KEY=pk-lf-REPLACE-ME
# LANGFUSE_SECRET_KEY=sk-lf-REPLACE-ME
# LANGFUSE_CAPTURE_CONTENT=true
```

## 4. Install and verify

All commands are run from the repo root after cloning.

```
git clone https://github.com/oleeveeuh/csci401-prebreak.git <repo>
cd <repo>
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
pnpm format
pnpm test
```

Expected results from a fresh clone on the pinned commit:

| Command                          | Exit   | Key output                                                                                                                                                                                                                                                                                                                               |
| -------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile` | 0      | `Done in 3.6s using pnpm v11.7.0`                                                                                                                                                                                                                                                                                                        |
| `pnpm build`                     | 0      | (no output)                                                                                                                                                                                                                                                                                                                              |
| `pnpm typecheck`                 | 0      | (no output)                                                                                                                                                                                                                                                                                                                              |
| `pnpm lint`                      | 0      | (no output)                                                                                                                                                                                                                                                                                                                              |
| `pnpm format`                    | 0      | `All matched files use Prettier code style!`                                                                                                                                                                                                                                                                                             |
| `pnpm test`                      | 0 or 1 | On a reproduction at the pinned commit: 146 files, 2,494 tests (2,494 passed, 4 skipped, 0 failed, about 47 s). The Testing and QA Summary §5.1 records an earlier run on a feature branch (`docs/d7-handoff` at `0257390`) with one timing-sensitive failure under full-suite load; that failure did not reproduce on the final commit. |

## 5. First offline runs

### 5.1 Create a placeholder authorization (needed only for the dry run flag)

Dry mode still validates the authorization JSON shape (not the
ceilings). Create a placeholder file outside the repo:

```
cat > /tmp/d7-auth.json <<JSON
{
  "ceilingUsd": 5,
  "maxRequests": 240,
  "authorizedBy": "placeholder",
  "date": "YYYY-MM-DD"
}
JSON
```

Fill `date` with today's Pacific-local date (for example
`2026-12-06`). `authorizedBy` is a free 1-128 char string.
`ceilingUsd` must be positive and `<= 5`. `maxRequests` must be a
positive integer `<= 240`. See `<repo>/src/orchestration/lead-run.ts:155`.

### 5.2 Dry Lead run on the Sanger case

Set up a workspace root and run:

```
mkdir -p /tmp/d7-dryrun
node scripts/run-lead-research.mjs /tmp/d7-dryrun \
  --request examples/lead/sanger-site-no-documents/request.json \
  --bundle examples/lead/sanger-site-no-documents \
  --authorization /tmp/d7-auth.json \
  --dry-run
```

What you should see (first lines reproduced verbatim from the dry
run on the pinned commit; path and date vary):

```
workspace /tmp/d7-dryrun/task-a665...e72603d26db257 \
  (task 6ddab93a-68a3-4571-b11e-c55026e447ee)
PB-069 Lead dry run: task 6ddab93a-..., 22 field(s), \
  model claude-sonnet-5-5
Nothing was sent, no key was read, and the workspace was not changed.
Per launch: 7 requests, 12 tool calls, 4096 output tokens per turn, \
  210000 tokens, $0.5 measured, 300 s; every turn under 49152 \
  input bytes.
Reservations: one turn at most $0.2417, one launch at most $1.6916, \
  one review at most $0.1556.
```

Then the per-field plan (22 lines), then:

```
Under the per-launch bounds: 44 launch(es) and 22 review(s) could \
  reserve at most $77.8568.
Under the authorization ($5, 240 requests; 22 request(s), $1.6220, \
  and 330 s kept for the final review): the run can reserve at \
  most $5.0000. The request cap pays for at least 31 full launch(es) \
  and the ceiling for at least 1, against 44 the plan could make.
The ceiling counts measured cost (PB-072): a launch is sent while its \
  reservation (at most $1.6916) fits what is left. At the estimated \
  $0.0500 and 3 requests per launch (an estimate; no paid run has \
  measured it), the ceiling pays for 34 launch(es) and the request \
  cap for 72: 34 of the 44 planned launches fit.
```

How to read each line:

- "Per launch: ... 300 s": hard upper bounds per launch (7 model
  requests, 12 tool calls, 4,096 output tokens per turn, 210,000
  total tokens, $0.50 measured spend, 300 s wall clock; every turn
  under 49,152 input bytes).
- "Reservations: ...": worst-case dollars held back per turn, per
  launch (7 × $0.2417), and per review.
- "could reserve at most $77.8568": pure sum of per-launch and
  per-review reservations (44 × $1.6916 + 22 × $0.1556); well
  above the $5 ceiling, which is why the Lead must plan under the
  ceiling.
- "22 request(s), $1.6220, and 330 s kept for the final review":
  reservations held back for the final support reviewer. The 330 s
  is `REVIEW_HOLDBACK_ELAPSED_MS` (15,000 ms) × 22 reviews.
- "the request cap pays for at least 31 full launch(es) and the
  ceiling for at least 1": conservative counts at the worst-case
  reservation. The ceiling is the tighter constraint.
- "At the estimated $0.0500 ... 34 of the 44 planned launches
  fit": the `ESTIMATED_LAUNCH` figure ($0.05, 3 turns) is the
  optimistic planning prior the dry run uses to count launches.
  The paid PB-068 Sanger runs measured costs far below the
  worst-case reservation — about $0.07–$0.08 per launch on runs
  12 and 13 ($2.00–$2.24 total over 29–30 launches) — so in
  practice the ceiling pays for a full Sanger run twice over. The
  dry-run message calls the $0.05 prior unmeasured; the published
  per-run measurements are in the Testing and QA Summary.

## 6. State and data instead of a database

### Where state lives

- **Per-run workspace directory** — everything one run produces.
  Layout under `<workspace>/` (see `API_and_Data_Reference.md` §8.2).
- **Evidence store** — one JSON file per ingestion batch at
  `<workspace>/evidence/store-1/transactions/<sequence>-<sha256>.json`.
  Chain validated on load; see `<repo>/src/evidence/store.ts:169`.
- **Captured sources** — pages the research tools fetched during
  a live run, stored hashed under the workspace's source-capture
  store (and manifest).
- **Receipt** — `<workspace>/research/lead-receipt.json`, written
  exclusive-create by `writeReceipt` at
  `<repo>/src/orchestration/lead-run.ts:189`.

### Resetting a workspace safely

The attempt marker `research/lead-attempt.json` is deliberately
exclusive-create: once a run writes it, the same workspace cannot
be driven again. Supported recovery paths:

- To continue the same task when something is still unresolved
  (for example a refused fetch that needed a hand-supplied
  document), use `pnpm lead:supply` to add the document, then
  `pnpm lead:follow-up` to run only the still-waiting fields. The
  follow-up uses `research/lead-follow-up-attempt-<n>.json` as its
  own marker.
- To start the same task from scratch, create a new workspace
  (for example `/tmp/newws`) with `--request` and run `lead:run`
  there. Do not delete `research/lead-attempt.json` in the
  original — that marker is the record that a paid attempt
  happened.

What is intentionally NOT resettable:

- The attempt marker. It is the record that an authorized run
  began. Deleting it hides the fact that the ceiling was already
  committed to.
- Any transaction file under `evidence/store-1/transactions/`.
  The chain is validated on load; rewriting one breaks every
  later one.

The receipt file is exclusive-create as well; if the Lead needs
to write a second receipt (for example on a follow-up), the
follow-up path uses its own filenames.

## 7. Third-party services

### Anthropic (Claude API)

- **How a key gets created.** Sign in at the Anthropic Console
  and create an API key. The exact menu path is not reproduced
  here; check the Console's current documentation for the steps.
  The key belongs to whoever holds the Anthropic account.
- **Set a spending limit first.** Use the Anthropic Console's
  usage-limit setting to set a per-month hard cap below the
  authorization's `ceilingUsd` with margin for mistakes. Check the
  Console's current documentation for the exact steps. The code's
  $5 ceiling is enforced at
  `<repo>/src/orchestration/lead-command.ts:113`, but the Console's
  hard cap is the last line of defence if a bug bypasses the
  schema (see the known issues in §9 below).
- **Model the code calls.** Default `claude-sonnet-5-5`, pinned at
  `<repo>/src/harness/claude-config.ts:15`. Overridable through
  `CLAUDE_MODEL` or `CLAUDE_ROLE_MODELS` in `.env`. The authorization
  file also carries an optional `model` field.
- **HTTP endpoint used.** `https://api.anthropic.com/v1/messages`
  (`<repo>/src/harness/claude-adapter.ts:356` sets `apiKey` from
  env; the URL is constructed in the same file). No
  `@anthropic-ai/sdk` package is declared or imported.
- **Where the key goes.** Put `ANTHROPIC_API_KEY=sk-ant-...` in
  `<repo>/.env` (gitignored) or in the operator's shell. Never
  commit.

### Langfuse (optional observability)

- **What it traces.** One trace per Lead or evaluation run. Spans
  for each launch and each tool call. With
  `LANGFUSE_CAPTURE_CONTENT=true`, prompts and replies are
  attached to generation spans.
- **Keys.** Both `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`
  must be set to enable export (either both or neither).
- **Endpoint.** Defaults to `https://cloud.langfuse.com`. For a
  self-hosted deployment set `LANGFUSE_BASE_URL`.
- **Content-capture flag.** Off by default. Setting
  `LANGFUSE_CAPTURE_CONTENT=true` exports prompts and replies. Do
  not set this if request content is sensitive.

### GitHub

- **Repo.** `https://github.com/oleeveeuh/csci401-prebreak`. Admin:
  `oleeveeuh`.
- **Actions.** See §8. The CI workflow does not reference any
  secret and does not call a paid model.

## 8. CI/CD

### `.github/workflows/ci.yml`

One workflow, one job (`checks`), running on `ubuntu-24.04` with a
15-minute timeout. Triggers:

- Every push, all branches (`branches: ['**']`).
- Every pull request.
- `concurrency` cancels superseded runs on the same ref.

Env (visible to every step):

- `DEEPSEEK_API_KEY: ''` — explicitly set to empty so no step
  accidentally spends money.
- `COREPACK_ENABLE_DOWNLOAD_PROMPT: '0'`.

Permissions: `contents: read`. No secrets are referenced.

Steps, in order (file lines 31-120):

1. `actions/checkout@v7.0.1` with `persist-credentials: false`.
2. `actions/setup-node@v7.0.0` pinned to Node `22.19.0`.
3. `corepack enable` so `pnpm@11.7.0` is available via Corepack.
4. Print `node --version` and `pnpm --version` into the log.
5. Resolve pnpm store path.
6. Cache the pnpm store.
7. `pnpm install --frozen-lockfile`.
8. `pnpm format` (Prettier check).
9. `pnpm lint`.
10. `pnpm typecheck`.
11. `pnpm test`.
12. `pnpm build`.
13. `pnpm verify:harness`.

### What must be green to merge

The workflow is set up so the `checks` job reports success.
Branch protection is a GitHub setting outside the repo and is
managed by the repo admin.

## 9. The safe paid run (the "deployment")

### What a paid run is

One invocation of `pnpm lead:run` (or `pnpm lead:follow-up`) with
`--authorization <file>` and no `--dry-run`. The command calls
Claude on each planned launch until the plan is done or the
ceiling is exhausted, then writes a receipt.

### The authorization file

Schema `LeadAuthorization` at
`<repo>/src/orchestration/lead-run.ts:155`. Every field and every
rule:

| Field          | Required | Rule                                                                                                                                                                 |
| -------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ceilingUsd`   | yes      | Positive number; must be `<= 5` or `checkLeadAuthorization` throws.                                                                                                  |
| `maxRequests`  | yes      | Positive integer; must be `<= 240` or `checkLeadAuthorization` throws.                                                                                               |
| `authorizedBy` | yes      | 1-128 chars.                                                                                                                                                         |
| `date`         | yes      | ISO `YYYY-MM-DD`. Must match the run date; `--decided-on` replaces the run date, so a stale authorization can be reused with that flag (known issue, see end of §9). |
| `model`        | no       | Optional `ClaudeModel` enum (`claude-sonnet-5-5`, `claude-haiku-5-5`). Sonnet 5.5 is pinned when omitted.                                                            |

Nothing in the schema binds the authorization to a workspace or a
taskId (known issue; see end of §9). Treat one authorization as
"approves one run on one workspace," then delete it.

Placeholder example:

```
{
  "ceilingUsd": 5,
  "maxRequests": 240,
  "authorizedBy": "placeholder",
  "date": "2026-12-06"
}
```

### Paid-run procedure as validated by PB-068

The PB-068 Sanger runs validate running all 22 site fields under
one `$5 / 240-request` authorization in a single pass. That is the
procedure to use for a 22-field Sanger-sized run; earlier drafts
had proposed a staged `$1.00 → $4.00 → $5.00` plan with Stage 1 on
a single field, which the paid runs supersede. The staged plan
below is kept for operators who want to do a small canary run
before committing the full ceiling.

**Default — one authorization for the whole Sanger request.**
Authorization: `ceilingUsd: 5.0`, `maxRequests: 240`. Expected
measured spend: $2.00 – $2.24 on the final code (runs 12 and 13);
range $1.39 – $3.11 across the 14 PB-068 runs. The $5 ceiling held
on every paid run and the 240-request cap was never reached.

**Optional canary — one field, one attempt.** Authorization:
`ceilingUsd: 1.0`, `maxRequests: 10`. Default field:
`land_use.general_plan_designation`. Expected worst-case spend
$0.9543 (one worst-case launch at $1.6916 is above this ceiling;
the launch starts but will stop when the remaining budget cannot
pay for another turn — it is a short dry trial of the key and
network path, not a full field). Use this only to confirm the key
works on the account; the full-ceiling authorization is cheaper
per field than running Stage 1 alone three times.

Earlier drafts of this guide recommended a four-field Stage 2 for
`jurisdiction.sphere_or_annexation`, `land_use.overlay_zones`,
`ownership.vesting_owner`, and `land_use.general_plan_designation`.
That plan is superseded: the PB-068 runs showed that some of
these fields hold under the verification gate even at the $5
ceiling (for example, planning agency named at the division level
in run 8, and the allowed-uses list against the report's single
use), so no intermediate ceiling solves them. Supply the needed
documents by hand (`pnpm lead:supply`) and run `lead:follow-up`,
or accept the held-with-reason status.

Example one-field request JSON (verified to parse as
`ResearchRequest`):

```
{
  "version": 1,
  "taskId": "6ddab93a-68a3-4571-b11e-c55026e447ee",
  "objective": "Research the requested field for this parcel.",
  "subject": {
    "apn": "332-100-04",
    "jurisdiction": "Fresno County",
    "county": "Fresno County",
    "state": "CA"
  },
  "projectContext": {
    "developmentIntent": "Early feasibility check of a small residential project.",
    "notes": [
      "Owner-occupied single parcel; no acquisition timeline set."
    ]
  },
  "requestedFieldIds": ["land_use.general_plan_designation"],
  "existingFindings": [],
  "documents": []
}
```

Example canary authorization:

```
{
  "ceilingUsd": 1.0,
  "maxRequests": 10,
  "authorizedBy": "placeholder",
  "date": "2026-12-06"
}
```

Rules for every stage:

- One operator per stage.
- Run once; never rerun a failed stage against the same
  workspace. Create a fresh workspace instead.
- Delete the authorization file after the stage finishes.
- Set the Anthropic Console spending limit BEFORE the stage.
- Keep the authorization's `ceilingUsd` and `maxRequests` to
  the stage's actual need.

### Pre-flight checklist

Do each item in order. Do not skip:

1. The repo is at the intended commit:
   `git rev-parse HEAD` matches the team's release pin.
2. Environment is healthy: `pnpm install --frozen-lockfile`
   exit 0; `pnpm build`, `pnpm typecheck`, `pnpm lint`,
   `pnpm format`, `pnpm test` all exit 0.
3. `ANTHROPIC_API_KEY` is set and belongs to the account with the
   Console spending limit. Verify in another terminal:
   `node -e 'console.log(process.env.ANTHROPIC_API_KEY ? "set" : "missing")'`.
4. The Anthropic Console shows a usage limit at or below the
   stage's `ceilingUsd` plus margin.
5. The authorization file matches the stage: `ceilingUsd <= 5`,
   `maxRequests <= 240`, `date` = today's Pacific-local date,
   `authorizedBy` = the human authorizing this stage.
6. The workspace directory is new and empty.
7. The request's `requestedFieldIds` matches the stage's field
   list.
8. Run `pnpm lead:run ... --dry-run` against the same workspace
   root and authorization; check the "could reserve at most",
   "the ceiling for at least", and "every planned launch fits"
   lines.
9. Only then run without `--dry-run`.

### Safe paid run — flow diagram

#### Diagram

```mermaid
flowchart TD
  start["Decide on stage N"]
  verify["Pre-flight: install, build, test, dry run"]
  console["Set Anthropic Console spending limit"]
  auth["Write authorization file dated today"]
  checkd{"Dry run matches expectation?"}
  live["Run pnpm lead:run without --dry-run"]
  outcome{"Read lead-receipt.json: which outcome?"}
  compare["Compare spend with Anthropic Console"]
  readresult{"Read research-result file: all fields done?"}
  supply["Hand-supply any waiting documents"]
  followup["Run pnpm lead:follow-up (new authorization)"]
  failed["Stage failed"]
  freshws["Create fresh workspace for next attempt"]
  record["Record spend, requests, duration"]
  cleanup["Delete authorization file"]
  done["Stage complete"]

  start --> verify
  verify --> console
  console --> auth
  auth --> checkd
  checkd -- no --> start
  checkd -- yes --> live
  live --> outcome
  outcome -- outcome finished --> compare
  outcome -- outcome budget-exhausted --> compare
  outcome -- outcome interrupted --> compare
  outcome -- outcome failed, or no receipt --> failed
  compare --> readresult
  readresult -- all fields done --> record
  readresult -- some fields waiting --> supply
  supply --> followup
  followup --> outcome
  record --> cleanup
  cleanup --> done
  failed --> freshws
  freshws --> start

  classDef default fill:#E8EEF7,stroke:#2F5D8C,stroke-width:1.5px,color:#14213D
  classDef entry fill:#FFF3D6,stroke:#B8860B,stroke-width:1.5px,color:#14213D
  classDef lib fill:#E6F2E6,stroke:#3C7A3C,stroke-width:1.5px,color:#14213D
  classDef found fill:#EFE6F7,stroke:#7B4A9E,stroke-width:2px,color:#14213D
  classDef ext fill:#F2F2F2,stroke:#777777,stroke-dasharray:5 4,color:#333333
  classDef gate fill:#FDE8E8,stroke:#B3261E,stroke-width:2.5px,color:#14213D
  classDef store fill:#E3F1F6,stroke:#1B6E8C,stroke-width:2.5px,color:#14213D
  class failed,freshws gate
  class done,cleanup store
```

#### Diagram key

- **Purpose.** Give an operator one path from "we want to run
  Stage N" to a complete record on disk, with every stop
  condition visible. A reader should be able to follow this
  without reading the rest of the document.
- **One-line takeaway.** Dry run before every paid run; if
  anything fails, create a new workspace instead of rerunning.
- **Boxes.**
  1. `Decide on stage N` — the operator picks Stage 1, 2, or 3
     from the staged plan.
  2. `Pre-flight: install, build, test, dry run` — the 9-step
     checklist above.
  3. `Set Anthropic Console spending limit` — a limit at or below
     the stage's `ceilingUsd` with margin.
  4. `Write authorization file dated today` — the file at
     `/tmp/d7-auth.json` or similar; see §4.
  5. `Dry run matches expectation?` — decision diamond. The
     dry-run output's "the ceiling for at least" line is the
     authoritative read.
  6. `Run pnpm lead:run without --dry-run` — the live command.
  7. `Read lead-receipt.json` — the first thing to do after the
     command returns.
  8. `Compare spend with Anthropic Console` — a cross-check.
  9. `Read research-result file` — inspect
     `output/research-result-<hash>.json`.
  10. `Hand-supply any waiting documents` — `pnpm lead:supply`
      for each `requires-document` field.
  11. `Run pnpm lead:follow-up (new authorization)` — a separate
      authorization file; its own attempt marker.
  12. `Stage failed` — reached when the receipt's `outcome` is
      `failed` (`driveLeadRun` catches an exception and writes a
      receipt with `outcome: "failed"`, `error: <message>`, and an
      optional `errorCode`; see
      `<repo>/src/orchestration/lead-command.ts:522-529`), OR when
      no receipt was written (an exception before `writeReceipt`,
      for example a fatal CLI validation error that exits 2
      before the attempt marker is created). `outcome: "finished"`
      and `outcome: "budget-exhausted"` both save a research
      result; `outcome: "interrupted"` (Ctrl+C) saves a partial
      result and should go through the compare/inspect branch,
      not the fail branch. The four `outcome` values in the code
      are `finished`, `budget-exhausted`, `interrupted`, and
      `failed`
      (`<repo>/src/orchestration/lead-run.ts:267` for the first
      three and `lead-command.ts:474` for `failed`).
  13. `Create fresh workspace for next attempt` — the "never
      rerun a failed stage" rule.
  14. `Record spend, requests, duration` — team's records.
  15. `Cleanup: delete authorization file` — remove `/tmp/d7-auth.json`.
  16. `Stage complete` — done.
- **Arrows.** Solid arrows carry the happy path (`Start` to
  `Done`). Each decision diamond (boxes 5 and the outcome branch
  after box 7) has labelled branches: "yes/no" for the dry-run
  gate, "finished / failed / interrupted" for the receipt
  outcome. The "some fields waiting" branch out of box 9 goes
  through boxes 10-11 and loops back to box 7; the "all fields
  done" branch goes straight to 14.
- **Groupings** (visual bands, top to bottom):
  - "Prepare" (boxes 1-4)
  - "Gate" (box 5)
  - "Run" (box 6)
  - "Inspect" (boxes 7-9)
  - "Follow-up loop" (boxes 10-11, returning to 7)
  - "Close out" (boxes 14-16)
  - "Failure" (boxes 12-13, returning to 1)
- **Layout.** Top-down. The failure branch sits on the right so
  the happy path stays on the main line.
- **Emphasis.** Thick border on boxes 5 ("Dry run matches
  expectation?") and 13 ("Create fresh workspace for next
  attempt"); the first is the stop-before-spending gate, and the
  second is the "never rerun" rule, together the two decisions
  that keep this safe.
- **Legend.** Rectangle = step; diamond = decision; solid arrow =
  next step; labelled branch = decision outcome; shaded box =
  stop or close-out.

## 10. Smoke tests

### Offline smoke (every setup must pass this)

Each step should exit 0 in a fresh clone:

```
pnpm install --frozen-lockfile
pnpm build
pnpm test
node scripts/run-lead-research.mjs /tmp/d7-dryrun \
  --request examples/lead/sanger-site-no-documents/request.json \
  --bundle examples/lead/sanger-site-no-documents \
  --authorization /tmp/d7-auth.json \
  --dry-run
pnpm evaluation:run
```

Expected on the pinned commit:

- `pnpm test` → the suite reports 2,494 tests in 146 files;
  2,494 passed, 4 skipped, 0 failed (at the pinned commit).
- `node scripts/run-lead-research.mjs ... --dry-run` prints the
  22-field plan and the budget summary; writes
  `plan/lead-plan.json` and `coverage/field-coverage.json`.
- `pnpm evaluation:run` prints an end-of-run "Metrics:" block
  with `modelRequests: 0` and
  `estimatedCostUsd: unavailable (dry run: no request was sent ...)`.
