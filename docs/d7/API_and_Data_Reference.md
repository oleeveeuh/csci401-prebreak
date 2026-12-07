# Prebreak — API and Data Reference (D7 Handoff, Doc 4 of 4)

Reflects main at a2e2342fa80f4841fa1ab0e9ab58682ec1c05121, 2026-12-06
20:47:24 -0800 (Pacific).

Purpose: give a new developer the interfaces they need to call, extend,
and debug the engine — CLI scripts, Zod-validated inputs, Zod-validated
outputs, on-disk record shapes, errors, extension points, and test
data.

## 1. Overview and conventions

Canonical names for every concept (Lead run, evaluation run, request,
receipt, evidence transaction, verification record, authorization) are
defined in the System Overview and Architecture document, Appendix A.
This document uses them without re-defining.

- Two execution paths: the **Lead run** (`pnpm lead:run`) and the
  **Evaluation run** (`pnpm evaluation:run`). The CLI reference in
  §2 covers both plus the other runnable scripts.
- Paths are workspace-relative unless prefixed with `<repo>`, which
  stands for the repository root on disk.
- Every number, file, flag, exit code, and error message cited here
  comes from code on the pinned commit.
- The repository does not commit a central rulebook; conventions
  about pnpm, the harness SDK boundary, and parallel types are
  observed in `package.json`, `README.md`, and in the code, not in
  a committed
  rulebook.
- A **"live"** run is one that calls the Claude Messages API via
  `<repo>/src/harness/claude-adapter.ts`, needs `ANTHROPIC_API_KEY`
  in the environment, and spends real dollars. **Dry run**, default
  for `evaluation:run` and gated by `--dry-run` for `lead:run`,
  needs no key and makes no network call.
- **`pnpm` is the only supported package manager.**
  `<repo>/package.json:7` sets `"packageManager": "pnpm@11.7.0"`, and
  `<repo>/README.md:117-128` tells a reader to install pnpm before
  anything else. The scripts work under `npm run` too, but the
  canonical form is `pnpm`.

## 2. CLI reference

Every `pnpm` script resolves to a file under `<repo>/scripts/`
through `<repo>/package.json`. The seven script-backed runners that
a developer would actually invoke are documented in full below;
the remaining 22 scripts are in the compact table at the end of §2.

### 2.1 `pnpm lead:run` — drive one Lead research run

Script: `<repo>/scripts/run-lead-research.mjs`.

Purpose: plan the Lead's work for one request, delegate each field
to the right specialist agent under the run authorization, write a
receipt. The only runner that spends real money (when `--live`
through `--authorization` without `--dry-run`).

Usage, from the runner's own `--help` output (file lines 123-126):

```
run-lead-research.mjs <workspace-path> --bundle <dir>
  (--dry-run [--authorization <file>] | --authorization <file>)
  [--decided-on YYYY-MM-DD] [--elapsed-minutes N]

run-lead-research.mjs <workspace-root> --request <file> [--bundle <dir>]
  (--dry-run [--authorization <file>] | --authorization <file>)
  [--decided-on YYYY-MM-DD] [--elapsed-minutes N]
```

Arguments:

| Name                                     | Required               | Default                             | Meaning                                                                                                     |
| ---------------------------------------- | ---------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `<workspace-path>` or `<workspace-root>` | yes                    | —                                   | Existing workspace, or a directory where a new `task-<sha>` workspace is created when `--request` is given. |
| `--bundle <dir>`                         | yes                    | —                                   | Directory with supplied documents, resolved relative to the request.                                        |
| `--request <file>`                       | optional               | —                                   | Create a new workspace from this request JSON. `ResearchRequest` schema.                                    |
| `--authorization <file>`                 | yes if not `--dry-run` | —                                   | Authorization JSON. `LeadAuthorization` schema.                                                             |
| `--dry-run`                              | optional               | off                                 | Plan and print, no model calls, no writes to the workspace.                                                 |
| `--decided-on YYYY-MM-DD`                | optional               | Pacific-local today                 | Run date; must match the authorization date. (Known loophole, see §4.)                                      |
| `--elapsed-minutes N`                    | optional               | 90 (`LEAD_DEFAULT_ELAPSED_MINUTES`) | Wall-clock budget for the run.                                                                              |
| `--git-head <hash>`                      | optional               | `git rev-parse HEAD`                | Recorded on the receipt for traceability.                                                                   |

Exit codes (from `fail()` and the `catch` in the live loop):

| Code | Condition                                                                                 |
| ---- | ----------------------------------------------------------------------------------------- |
| 0    | Success, receipt written.                                                                 |
| 1    | Run failed after the attempt marker was written; receipt records the failure.             |
| 2    | Usage error (missing or invalid flags, bad authorization file) before the attempt marker. |
| 130  | Second Ctrl+C after a between-steps interrupt.                                            |

Files read: the request file (if `--request`),
`workspace/inputs/research-request.json`,
`workspace/inputs/document-manifest.json` (if present), every file
under `--bundle`, the authorization file, `<repo>/.env` (for
`ANTHROPIC_API_KEY` and optional Langfuse keys).

Files written in a live run (every path is workspace-relative; writer
named):

- `plan/lead.lock` (acquired then released; `<repo>/src/orchestration/lead-lock.ts`).
- `plan/lead-plan.json` (writer `<repo>/src/schemas/workspace-lead.ts:146`).
- `coverage/field-coverage.json`.
- `research/lead-attempt.json` (exclusive create; `writeAttemptMarker` at `<repo>/src/orchestration/lead-run.ts:167`).
- `research/lead-receipt.json` (exclusive create; `writeReceipt` at `<repo>/src/orchestration/lead-run.ts:189`).
- `research/lead-run-ledger.json`.
- `research/packets/<sha256(fieldId)>-<attempt>.json` for each packet.
- `research/refused-fetches.json` when a fetch is refused (constant at `<repo>/src/schemas/refused-fetch.ts:66`).
- `evidence/store-1/transactions/<NNNNNNNN>-<sha256>.json` per ingestion batch (writer `<repo>/src/evidence/store.ts`).
- `research/verification/<claimId>.json` (content-addressed; path recorded on the receipt).
- `output/research-result-<sha256>.json` (writer `<repo>/src/output/research-result.ts:183`).

Money and network: **yes if live** — calls
`https://api.anthropic.com/v1/messages` and web search/fetch tools
during research. **No** under `--dry-run`.

Offline example, verified to exit 0 at the pinned commit:

```
node scripts/run-lead-research.mjs /tmp/d7-dryrun-ws \
  --request examples/lead/sanger-site-no-documents/request.json \
  --bundle examples/lead/sanger-site-no-documents \
  --authorization /tmp/d7-auth.json \
  --decided-on 2026-12-06 --dry-run
```

The command creates the workspace and prints the plan but writes
no results. Representative output appears in the Setup and
Deployment Guide §5.2.

### 2.2 `pnpm lead:supply` — hand-supply one document

Script: `<repo>/scripts/lead-supply-document.mjs`.

Purpose: add a document a human downloaded by hand to the captured-
source store so a later Lead launch can read it. Used after a refused
fetch.

Usage:

```
lead-supply-document.mjs <workspace-path> --file <path> --url <url>
  --supplied-by <who> [--display-name <name>] [--publisher <name>]
  [--as-of YYYY-MM-DD] [--licence <note>]
```

Arguments:

| Name                    | Required | Default   | Meaning                              |
| ----------------------- | -------- | --------- | ------------------------------------ |
| `<workspace-path>`      | yes      | —         | Existing Lead workspace.             |
| `--file <path>`         | yes      | —         | Local path to the supplied document. |
| `--url <url>`           | yes      | —         | The public URL the file came from.   |
| `--supplied-by <who>`   | yes      | —         | Supplier name (goes on the capture). |
| `--display-name <name>` | optional | file name | Human-readable name.                 |
| `--publisher <name>`    | optional | —         | Publisher of the source.             |
| `--as-of YYYY-MM-DD`    | optional | —         | Content date on the document.        |
| `--licence <note>`      | optional | —         | Licence note.                        |

Exit codes: 0 on success; 2 on usage error or missing workspace.

Files read: `workspace/inputs/research-request.json`, the supplied
file, the Lead lock.

Files written: a content-addressed capture under the workspace's
source-capture store; manifest entry updated.

Money and network: **no.** Pure local filesystem operation.

Offline example (file does not need to exist for `--help`; running
without args prints the usage above, exit 0):

```
node scripts/lead-supply-document.mjs /tmp/d7-dryrun-ws/task-xxx \
  --file /tmp/zoning.pdf --url https://example.invalid/zoning.pdf \
  --supplied-by "operator placeholder"
```

### 2.3 `pnpm lead:follow-up` — rerun fields that were waiting

Script: `<repo>/scripts/run-lead-follow-up.mjs`.

Purpose: a second authorized pass that only works on fields left
`requires-document` by the first run, now that `lead:supply` has
added the missing documents. Uses a separate attempt marker
(`research/lead-follow-up-attempt-<n>.json`).

Usage:

```
run-lead-follow-up.mjs <workspace-path> --bundle <dir>
  --authorization <file> [--decided-on YYYY-MM-DD]
  [--elapsed-minutes N]
```

Arguments: same meaning as `lead:run`; both `--bundle` and
`--authorization` are required (no dry-run mode).

Exit codes: 0 success, 1 failure after attempt marker, 2 usage error,
130 on second Ctrl+C.

Money and network: **yes** — this is a live follow-up pass. There is
no `--dry-run` mode on this script.

Offline example: running without the required flags prints the usage
line above and exits 0. A full invocation is live; do not run it
during handoff review without a budget-approved authorization.

### 2.10 Other scripts (compact table)

All 22 remaining scripts, grouped by family. "Offline?" is **yes**
when the script is credential-free and makes no network call under
its documented invocation.

| Script                              | Purpose                                                                                                   | Offline? |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------- | -------- |
| `build`                             | `tsc -p tsconfig.build.json` — compile the project.                                                       | yes      |
| `typecheck`                         | `tsc --noEmit` — strict typecheck.                                                                        | yes      |
| `lint`                              | `eslint .` — lint.                                                                                        | yes      |
| `lint:fix`                          | `eslint . --fix`.                                                                                         | yes      |
| `format`                            | `prettier --check .`.                                                                                     | yes      |
| `format:fix`                        | `prettier --write .`.                                                                                     | yes      |
| `test`                              | `vitest run`. On the pinned commit the suite reports 2,494 tests in 146 files, all passing in about 47 s. | yes      |
| `test:watch`                        | `vitest` watch mode.                                                                                      | yes      |
| `document-research:example`         | PB-035 documents and title agent demo.                                                                    | yes      |
| `case-scouts:example`               | PB-037 case scouts demo.                                                                                  | yes      |
| `planning-history-research:example` | PB-036 planning-history demo.                                                                             | yes      |
| `site-parcel:example`               | PB-022/023/024 site-parcel demo.                                                                          | yes      |
| `fixture-run:example`               | End-to-end fixture: request to ResearchOutput.                                                            | yes      |
| `land-use:example`                  | PB-032 land-use agent demo.                                                                               | yes      |
| `physical-services:example`         | PB-034 physical-services agent demo.                                                                      | yes      |
| `claim-verification:example`        | PB-038 claim verification demo.                                                                           | yes      |
| `output-contract:example`           | Finalized output contract demo.                                                                           | yes      |
| `verified-release:example`          | PB-042 verified-release demo.                                                                             | yes      |
| `observability:example`             | PB-048 diagnostics and checkpoints demo.                                                                  | yes      |

## 3. Input contract (`ResearchRequest`)

Schema at `<repo>/src/schemas/research-request.ts:70`. The envelope
is `z.object({...}).catchall(z.json())`, so unknown fields are
allowed through (preserved verbatim).

| Field               | Type                               | Required | Meaning                                                                                                      |
| ------------------- | ---------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `version`           | literal `1`                        | yes      | Schema version.                                                                                              |
| `taskId`            | `RequestId` (nonblank, ≤128 chars) | yes      | Unique run identifier.                                                                                       |
| `objective`         | nonblank string                    | yes      | One-line statement of the research goal.                                                                     |
| `subject`           | `ResearchSubject`                  | yes      | At least one of `apn`, `address`, `coordinates`; `jurisdiction`, `county`, `state` optional.                 |
| `projectContext`    | object                             | yes      | `{ developmentIntent?, notes?: string[] }` plus any extra JSON.                                              |
| `requestedFieldIds` | `string[]`, min 1                  | yes      | Catalog field IDs to answer. Must be unique; each must be in the catalog (enforced in `requestWithCatalog`). |
| `existingFindings`  | `Finding[]`                        | yes      | Findings supplied with the request; preserved verbatim. May be `[]`.                                         |
| `documents`         | `ResearchDocumentReference[]`      | yes      | References into the caller's input bundle (`id`, `name`, `path`). Must have unique `id`. May be `[]`.        |

`ResearchDocumentReference.path` is a strict relative path
(`InputBundleRelativePath` at `<repo>/src/schemas/research-request.ts:29`):
forward slashes only, no drive letters, no traversal segments,
no Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`,
`COM1..9`, `LPT1..9`), no trailing dots or spaces, no control
characters.

Valid example (verbatim from
`<repo>/examples/lead/sanger-site-no-documents/request.json`;
parses via `ResearchRequest.safeParse`):

```json
{
  "version": 1,
  "taskId": "6ddab93a-68a3-4571-b11e-c55026e447ee",
  "objective": "Research the requested fields for this ...",
  "subject": {
    "apn": "332-100-04",
    "jurisdiction": "Fresno County",
    "county": "Fresno County",
    "state": "CA"
  },
  "projectContext": {
    "developmentIntent": "Evaluate the four-parcel assemblage ...",
    "notes": ["The site is four parcels ...", "The City of Sanger ..."]
  },
  "requestedFieldIds": [
    "parcel.apn",
    "parcel.gross_acres",
    "parcel.county",
    "parcel.state",
    "parcel.boundary",
    "ownership.vesting_owner",
    "jurisdiction.controlling_entity",
    "jurisdiction.planning_agency",
    "jurisdiction.sphere_or_annexation",
    "land_use.base_zoning_code",
    "land_use.base_zoning_name",
    "land_use.general_plan_designation",
    "land_use.overlay_zones",
    "standards.allowed_uses",
    "standards.max_density",
    "standards.min_lot_area",
    "standards.front_setback",
    "standards.side_setback",
    "standards.rear_setback",
    "standards.max_height",
    "standards.max_lot_coverage",
    "physical.flood_zone"
  ],
  "existingFindings": [],
  "documents": []
}
```

## 4. Authorization file (`LeadAuthorization`)

Schema at `<repo>/src/orchestration/lead-run.ts:155`. The file is
not stored in the workspace; `scripts/run-lead-research.mjs` reads
it, validates it, hashes its bytes with SHA-256, and records the
hash into the attempt marker so future diffs are traceable.

| Field          | Type                    | Required | Default    | Meaning                        |
| -------------- | ----------------------- | -------- | ---------- | ------------------------------ |
| `ceilingUsd`   | positive number         | yes      | —          | Hard dollar cap on the run.    |
| `maxRequests`  | positive integer        | yes      | —          | Hard cap on model requests.    |
| `authorizedBy` | 1-128 char string       | yes      | —          | Who authorized this run.       |
| `date`         | ISO date (`YYYY-MM-DD`) | yes      | —          | Run date this file authorizes. |
| `model`        | `ClaudeModel` enum      | no       | Sonnet 5.5 | Model every launch uses.       |

The schema is `z.strictObject`: extra fields are rejected with a
`"Unrecognized key"` message.

### Validation rules (every error the gate can produce)

- `checkLeadAuthorization()` at
  `<repo>/src/orchestration/lead-command.ts:113`:
  - `maxRequests > 240` → thrown `LeadRunError('configuration')`
    with message naming the authorization's `maxRequests` and the
    `LEAD_RUN_CEILING.maxRequests` (240).
  - `ceilingUsd > 5` → thrown `LeadRunError('configuration')`
    naming the authorization's `ceilingUsd` and the ceiling (5).
- `scripts/run-lead-research.mjs` compares the run date to
  `authorization.date` (live mode only) and calls `fail()` with
  `"the authorization is dated <auth-date> but the run date is
<run-date>; an authorization approves one run on its own date.
Nothing was run"`.
- Writing `research/lead-attempt.json` is exclusive-create (`wx`).
  If the file already exists, the fs layer throws `EEXIST`; the
  CLI translates that into a failed run — the engine never silently
  reuses a prior attempt. Follow-up runs use
  `research/lead-follow-up-attempt-<n>.json` for retries (one per
  pass).

### Placeholder example

```json
{
  "ceilingUsd": 5,
  "maxRequests": 240,
  "authorizedBy": "placeholder",
  "date": "2026-12-06"
}
```

Verified: `LeadAuthorization.safeParse(...) → OK` against the
schema at the pinned commit.

## 5. Output contract

Top-level schema `ResearchOutput` at `<repo>/src/schemas/output.ts:84`
(`z.strictObject`; unknown fields rejected).

| Field               | Type             | Required | Meaning                                                          |
| ------------------- | ---------------- | -------- | ---------------------------------------------------------------- |
| `summary`           | nonblank string  | yes      | One-paragraph summary.                                           |
| `attemptedFieldIds` | `Id[]`           | yes      | Every field the engine tried.                                    |
| `remainingFieldIds` | `Id[]`           | yes      | Every field that is still open.                                  |
| `supportingPaths`   | `string[]`       | yes      | Workspace-relative paths the engine wants the reader to inspect. |
| `dossierPatches`    | `DossierPatch[]` | yes      | One or more patch collections.                                   |

### `DossierPatch` (`<repo>/src/schemas/output.ts:77`)

| Field               | Type                          | Required | Meaning                                            |
| ------------------- | ----------------------------- | -------- | -------------------------------------------------- |
| `id`                | `Id`                          | yes      | Patch identity.                                    |
| `sources`           | `OutputSource[]`              | yes      | Every source any fact in this patch cites.         |
| `facts`             | `Finding[]`                   | yes      | The findings in this patch.                        |
| `controls`          | `z.array(z.unknown()).max(0)` | yes      | Reserved by the sponsor; MUST be `[]`.             |
| `authoritySearches` | `AuthoritySearch[]`           | yes      | Every authority or database searched. May be `[]`. |

### `OutputSource` (`<repo>/src/schemas/output.ts:13`)

Fields: `id`, `sourceType` (open vocabulary; the sponsor example uses
`assessor`, `gis`, `permit-record`), `publisher`, `title`, `locator`,
`primary` (boolean). All required.

### `AuthoritySearch` (`<repo>/src/schemas/output.ts:34`)

Fields: `name`, `query`, `found` (boolean), optional `jurisdiction`,
optional `authority` (`AuthorityClassification` from
`<repo>/src/schemas/evidence.ts`), optional `authorityLevel`.

### `Finding` — the seven statuses

Union at `<repo>/src/schemas/finding.ts:226`, discriminated on
`status`. Every status variant shares: `fieldId`, `sourceIds`,
`inputFactIds`, `candidates`, `documentTypes`.

| Status              | When to emit it                                    | Required extras                                                   |
| ------------------- | -------------------------------------------------- | ----------------------------------------------------------------- |
| `evidenced`         | A single source states the value directly.         | `value`, `sourceIds` (≥1).                                        |
| `derived`           | Value is computed from other findings.             | `value`, `inputFactIds` (≥1), `method`.                           |
| `conflicting`       | Two or more incompatible values found.             | `candidates` (≥2); `sourceIds` is the union of candidate sources. |
| `not-found`         | No answer in the sources checked.                  | `sourceIds` OR `searchNotes`.                                     |
| `unavailable`       | Source exists but is unreadable (paywall, outage). | `sourceIds` (≥1), `reason`.                                       |
| `not-applicable`    | Field doesn't apply to this parcel.                | `reason`; `sourceIds` OR `inputFactIds`.                          |
| `requires-document` | Needs a hand-supplied document to answer.          | `documentTypes` (≥1), `reason`.                                   |

## 6. Run records on disk

Every record below is written by one of the scripts in §2 and has a
Zod schema in the repo. Field tables show the writer-facing shape.

### 6.1 Receipt (`research/lead-receipt.json`)

Shape at `<repo>/src/evaluation/score-lead-run.ts:79`
(`z.looseObject`; extra keys are allowed because the receipt also
carries spend figures the orchestration layer adds).

| Field                       | Type            | Required | Meaning                                                                                                                                        |
| --------------------------- | --------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `taskId`                    | nonblank string | yes      | Same as the request.                                                                                                                           |
| `outcome`                   | nonblank string | yes      | One of `finished`, `budget-exhausted`, `interrupted` (from `LeadResearchOutcome`), or `failed` (set when `driveLeadRun` catches an exception). |
| `stopReason`                | string          | no       | Why the run stopped (`budget-exhausted`, `coverage-complete`, ...).                                                                            |
| `error`                     | string          | no       | Set on a failed run.                                                                                                                           |
| `finalVerificationReviewed` | boolean         | no       | Whether the support reviewer ran.                                                                                                              |
| `compilationLimitations`    | string[]        | no       | Compile-time caveats.                                                                                                                          |
| `researchResultPath`        | string          | no       | Workspace-relative path to the result JSON.                                                                                                    |
| `verificationPath`          | string          | no       | Workspace-relative path to the verification record.                                                                                            |

Writer: `writeReceipt()` at
`<repo>/src/orchestration/lead-run.ts:189` (exclusive create plus
`fsync`). Cannot be overwritten; a second run against the same
workspace fails before writing.

Example (shape; the keys above plus adapter-added spend keys):

```json
{
  "taskId": "6ddab93a-68a3-4571-b11e-c55026e447ee",
  "outcome": "finished",
  "finalVerificationReviewed": true,
  "researchResultPath": "output/research-result-aaaa.json",
  "verificationPath": "research/verification/claim-bbbb.json"
}
```

### 6.4 Verification record

Schema `ClaimVerificationRecord` at
`<repo>/src/schemas/verification.ts:260`. Written by the claim-
verification pass at `<repo>/src/evidence/verify-claims.ts`. File
path is content-addressed under `research/verification/`.

Selected fields:

| Field                       | Type                                 | Meaning                                                             |
| --------------------------- | ------------------------------------ | ------------------------------------------------------------------- |
| `formatVersion`             | literal `'claim-verification-1'`     | —                                                                   |
| `verificationId`            | 64-hex (SHA-256 of canonical inputs) | Deterministic ID — never a wall-clock stamp.                        |
| `taskId`                    | `RequestId`                          | —                                                                   |
| `stateSha256`               | 64-hex                               | Evidence store content hash the verification is bound to.           |
| `extractionPath`, `ocrPath` | path                                 | Hash-bound PB-020/PB-023 artifacts.                                 |
| `subjects`                  | `SubjectVerification[]`              | Per-field verdicts.                                                 |
| `counts`                    | `ClaimVerificationCounts`            | Tally of `verified`, `unsupported`, `contradicted`, `unverifiable`. |
| `verifiedOn`                | ISO date                             | —                                                                   |

Each `SubjectVerification` names a `verdict` from
`verified | unsupported | contradicted | unverifiable`.

## 7. Errors and exit codes

The CLIs translate every thrown error into an exit code and a
message on stderr. The main error classes and what each means:

| Class                     | File:line                                              | When it throws                                                                                                                                                                       | What to do                                                                                              |
| ------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `LeadRunError`            | `<repo>/src/orchestration/lead-run.ts:104`             | `code: 'coverage-owner'` when another driver already advanced coverage; `'workspace'` on workspace structural problems; `'configuration'` on a bad authorization (over the ceiling). | Fix the workspace or the authorization; do not run against a workspace another driver is already using. |
| `BudgetError`             | `<repo>/src/orchestration/budget-controller.ts:18`     | `kind: 'validation-failed'                                                                                                                                                           | 'budget-exceeded'                                                                                       | 'delegation-depth'`. The limiting bound is on `.limitation`. | Raise the authorization, shrink the request, or wait for the current launch to finish. |
| `LeadConfigurationError`  | `<repo>/src/orchestration/lead-dispatch.ts:160`        | A specialist role is missing a required tool, prompt, or policy entry.                                                                                                               | Check `AGENT_TOOLS` and `AGENT_PROMPTS` in `lead-dispatch.ts`.                                          |
| `LeadPlanError`           | `<repo>/src/orchestration/lead-plan.ts:118`            | Plan on disk is malformed or inconsistent with coverage.                                                                                                                             | Delete `plan/lead-plan.json` (only after checking) and let the Lead rebuild.                            |
| `FieldCoverageError`      | `<repo>/src/orchestration/field-coverage.ts:53`        | Illegal transition (for example `completed → pending`).                                                                                                                              | Do not hand-edit `coverage/field-coverage.json`.                                                        |
| `DelegationRejectedError` | `<repo>/src/orchestration/delegation-guard.ts:19`      | A specialist asked for a tool its role does not permit, or exceeded max delegation depth.                                                                                            | Verify the role policy in `src/orchestration/lead-dispatch.ts`.                                         |
| `PacketValidationError`   | `<repo>/src/schemas/research-packet.ts:137`            | A packet violates its status-value invariants (for example `evidenced` with no value or no sources).                                                                                 | The specialist's reply was bad; the orchestrator retries.                                               |
| `OutputValidationError`   | `<repo>/src/schemas/output.ts:109`                     | The compiled output violates the finalized rules (see §5).                                                                                                                           | Fix whichever rule failed; the message's `issues` list names each.                                      |
| `CatalogError`            | `<repo>/src/schemas/catalog.ts:44`                     | The catalog file does not match the TS declarations.                                                                                                                                 | Do not edit the catalog without updating the TS lists in `field-catalog.ts`.                            |
| `WorkspaceError`          | `<repo>/src/orchestration/workspace-initializer.ts:37` | A workspace cannot be created or is malformed.                                                                                                                                       | Check path, permissions, and that the request validated.                                                |

CLI exit codes used across the runners (summary):

| Code | Meaning                                                                               |
| ---- | ------------------------------------------------------------------------------------- |
| 0    | Success.                                                                              |
| 1    | The run started, something went wrong, a receipt (if applicable) records the failure. |
| 2    | Usage error (bad flags, bad file, missing argument) before any state was written.     |
| 130  | Interrupted (second Ctrl+C after a between-steps pause).                              |

Specific CLI messages a reader will see:

- `"the authorization is dated <auth-date> but the run date is <run-date>; an authorization approves one run on its own date. Nothing was run"` — `scripts/run-lead-research.mjs:291`.
- `"a live run needs ANTHROPIC_API_KEY in the environment or .env; nothing was run"` — `scripts/run-lead-research.mjs:299`.
- `"interrupt received: the run stops between steps (a launch in flight finishes first); press Ctrl+C again to exit at once without a receipt"` — same file, SIGINT handler.
- `research/refused-fetches.json belongs to task <X>, not <Y>` — `<repo>/src/orchestration/fetch-refusals.ts:124` (when a stale workspace holds a refused-fetch file for a different taskId).
- `evidence transaction chain mismatch` — `<repo>/src/evidence/store.ts:193` (on corrupted store).

## 8. Data model and layout

### 8.1 ER diagram (`erDiagram`)

#### Diagram

```mermaid
erDiagram
  REQUEST ||--|| WORKSPACE : "initializes"
  REQUEST ||--o{ DOCUMENT_REFERENCE : "cites"
  WORKSPACE ||--|| LEAD_PLAN : "owns"
  WORKSPACE ||--|| FIELD_COVERAGE : "tracks"
  WORKSPACE ||--|| ATTEMPT_MARKER : "guards"
  WORKSPACE ||--o| RECEIPT : "ends in"
  LEAD_PLAN ||--o{ PACKET : "collects"
  PACKET ||--o{ PROPOSED_FACT : "proposes"
  PACKET ||--o{ CONFLICT_RECORD : "may report"
  PROPOSED_FACT }o--|| EVIDENCE_ITEM : "adopted as"
  EVIDENCE_ITEM ||--o{ FINDING : "becomes"
  FINDING }o--|| CATALOG_FIELD : "answers"
  WORKSPACE ||--o{ REFUSED_FETCH : "records"
  EVIDENCE_ITEM ||--|| VERIFICATION_RECORD : "checked by"
```

#### Diagram key

- Purpose: show the entities a reader meets on disk and in the
  schema, and the relationships they have. Reader should finish
  knowing every artifact under a workspace has one upstream and
  one downstream in the chain.
- One-line takeaway: a request becomes a workspace, the Lead's
  plan drives packets, packets become evidence and findings, and
  every fact is tied back to a catalog field.
- Entities (label — meaning — file or directory):
  1. `REQUEST` — one `ResearchRequest` JSON — supplied path or
     `workspace/inputs/research-request.json`.
  2. `DOCUMENT_REFERENCE` — entries of `ResearchRequest.documents`.
  3. `WORKSPACE` — the directory; one per task.
  4. `LEAD_PLAN` — `plan/lead-plan.json` (`LeadPlan` schema).
  5. `FIELD_COVERAGE` — `coverage/field-coverage.json`
     (`FieldCoverage` schema).
  6. `ATTEMPT_MARKER` — `research/lead-attempt.json`.
  7. `RECEIPT` — `research/lead-receipt.json`.
  8. `PACKET` — one `research/packets/<hash>-<n>.json` per attempt
     (`ResearchPacket` schema).
  9. `PROPOSED_FACT` — items of `ResearchPacket.proposedFacts`.
  10. `CONFLICT_RECORD` — items of `ResearchPacket.conflicts`.
  11. `EVIDENCE_ITEM` — rows in the evidence store transactions
      (`EvidenceBatch`).
  12. `FINDING` — one per attempted field in the output
      (`Finding` discriminated union).
  13. `CATALOG_FIELD` — entries of
      `examples/sponsor/site-dossier-catalog.v1.json`.
  14. `REFUSED_FETCH` — entries of `research/refused-fetches.json`.
  15. `VERIFICATION_RECORD` — content-addressed JSON under
      `research/verification/` (`ClaimVerificationRecord`).
- Relationships (from, to, label, cardinality):
  - REQUEST — WORKSPACE, `initializes`, 1:1.
  - REQUEST — DOCUMENT_REFERENCE, `cites`, 1:N (may be 0).
  - WORKSPACE — LEAD_PLAN, `owns`, 1:1.
  - WORKSPACE — FIELD_COVERAGE, `tracks`, 1:1.
  - WORKSPACE — ATTEMPT_MARKER, `guards`, 1:1.
  - WORKSPACE — RECEIPT, `ends in`, 1:0..1 (absent on interruption).
  - LEAD_PLAN — PACKET, `collects`, 1:N.
  - PACKET — PROPOSED_FACT, `proposes`, 1:N.
  - PACKET — CONFLICT_RECORD, `may report`, 1:N (often 0).
  - PROPOSED_FACT — EVIDENCE_ITEM, `adopted as`, N:1 (dedupe on
    canonical hash).
  - EVIDENCE_ITEM — FINDING, `becomes`, 1:N (may be 0 when the
    status is `requires-document`).
  - FINDING — CATALOG_FIELD, `answers`, N:1.
  - WORKSPACE — REFUSED_FETCH, `records`, 1:N.
  - EVIDENCE_ITEM — VERIFICATION_RECORD, `checked by`, 1:1.
- Groupings (visual bands): inputs on the left (REQUEST,
  DOCUMENT_REFERENCE, CATALOG_FIELD); workspace in the middle
  (WORKSPACE, LEAD_PLAN, FIELD_COVERAGE, ATTEMPT_MARKER); run
  artifacts to the right (PACKET, PROPOSED_FACT, CONFLICT_RECORD,
  EVIDENCE_ITEM, VERIFICATION_RECORD, REFUSED_FETCH); output on
  the far right (FINDING, RECEIPT).

### 8.2 Directory trees (Lead workspace and evaluation case)

#### Diagram (Lead workspace)

```mermaid
flowchart TD
  ws["workspace/"]
  inputs["inputs/"]
  plan["plan/"]
  coverage["coverage/"]
  research["research/"]
  packets["research/packets/"]
  verif["research/verification/"]
  evidence["evidence/store-1/transactions/"]
  output["output/"]
  req["research-request.json"]
  manifest["document-manifest.json"]
  leadplan["lead-plan.json"]
  lock["lead.lock"]
  cov["field-coverage.json"]
  attempt["lead-attempt.json"]
  receipt["lead-receipt.json"]
  ledger["lead-run-ledger.json"]
  refused["refused-fetches.json"]
  packetFile["hash-attempt.json"]
  verifFile["claim-hash.json"]
  txnFile["seq-hash.json"]
  result["research-result-hash.json"]

  ws --> inputs
  ws --> plan
  ws --> coverage
  ws --> research
  ws --> output
  ws --> evidence
  inputs --> req
  inputs --> manifest
  plan --> leadplan
  plan --> lock
  coverage --> cov
  research --> attempt
  research --> receipt
  research --> ledger
  research --> refused
  research --> packets
  research --> verif
  packets --> packetFile
  verif --> verifFile
  evidence --> txnFile
  output --> result

  classDef default fill:#E8EEF7,stroke:#2F5D8C,stroke-width:1.5px,color:#14213D
  classDef entry fill:#FFF3D6,stroke:#B8860B,stroke-width:1.5px,color:#14213D
  classDef lib fill:#E6F2E6,stroke:#3C7A3C,stroke-width:1.5px,color:#14213D
  classDef found fill:#EFE6F7,stroke:#7B4A9E,stroke-width:2px,color:#14213D
  classDef ext fill:#F2F2F2,stroke:#777777,stroke-dasharray:5 4,color:#333333
  classDef gate fill:#FDE8E8,stroke:#B3261E,stroke-width:2.5px,color:#14213D
  classDef store fill:#E3F1F6,stroke:#1B6E8C,stroke-width:2.5px,color:#14213D
```

#### Diagram key (Lead workspace tree)

- Purpose: show every file and directory a Lead run creates, who
  writes each, and which were seen on disk in the offline dry
  run versus derived from code only.
- One-line takeaway: inputs/plan/coverage are read-mostly state;
  research/, evidence/, and output/ are the three terminal stores.
- Boxes (label — writer file:line — observed in the offline dry
  run?):
  1. `inputs/research-request.json` — `scripts/run-lead-research.mjs`
     (initializer) — observed.
  2. `inputs/document-manifest.json` — `document-manifest.ts` —
     observed when request has documents.
  3. `plan/lead-plan.json` — `src/orchestration/lead-plan.ts` —
     observed in dry run.
  4. `plan/lead.lock` — `src/orchestration/lead-lock.ts` — observed
     then released.
  5. `coverage/field-coverage.json` — `src/orchestration/field-coverage.ts`
     — observed.
  6. `research/lead-attempt.json` — `src/orchestration/lead-run.ts:167`
     — not written in dry run; live only.
  7. `research/lead-receipt.json` — `src/orchestration/lead-run.ts:189`
     — not written in dry run; live only.
  8. `research/lead-run-ledger.json` — `src/orchestration/lead-run.ts`
     — live only.
  9. `research/refused-fetches.json` —
     `src/orchestration/fetch-refusals.ts:103` — live only.
  10. `research/packets/<hash>-<n>.json` — harness tool output —
      live only.
  11. `research/verification/<claimId>.json` —
      `src/evidence/verify-claims.ts` — live only.
  12. `evidence/store-1/transactions/<seq>-<hash>.json` —
      `src/evidence/store.ts` — live only.
  13. `output/research-result-<hash>.json` —
      `src/output/research-result.ts:183` — observed in the
      evaluation dry run; live-only for `lead:run`.
- Groupings: `inputs/` (immutable intake), `plan/` + `coverage/`
  (Lead state), `research/` (per-run artifacts), `evidence/` (the
  hash-chained store), `output/` (contracts).

#### Diagram (evaluation case directory)

```mermaid
flowchart TD
  case["examples/evaluation/sanger-run-01/"]
  reqs["requests/"]
  sources["sources/"]
  manifest["sources.manifest.json"]
  sourcemd["sources.md"]
  rsite["requests/request-site.json"]
  jur["sources/fresno-county/..."]

  case --> reqs
  case --> sources
  case --> manifest
  case --> sourcemd
  reqs --> rsite
  sources --> jur

  classDef default fill:#E8EEF7,stroke:#2F5D8C,stroke-width:1.5px,color:#14213D
  classDef entry fill:#FFF3D6,stroke:#B8860B,stroke-width:1.5px,color:#14213D
  classDef lib fill:#E6F2E6,stroke:#3C7A3C,stroke-width:1.5px,color:#14213D
  classDef found fill:#EFE6F7,stroke:#7B4A9E,stroke-width:2px,color:#14213D
  classDef ext fill:#F2F2F2,stroke:#777777,stroke-dasharray:5 4,color:#333333
  classDef gate fill:#FDE8E8,stroke:#B3261E,stroke-width:2.5px,color:#14213D
  classDef store fill:#E3F1F6,stroke:#1B6E8C,stroke-width:2.5px,color:#14213D
```

#### Diagram key (evaluation case tree)

- Purpose: show the shape an evaluation case takes on disk, and
  what the runner expects to find.
- One-line takeaway: a case is a `requests/` folder plus a
  `sources/` folder, both pinned by `sources.manifest.json`.
- Boxes:
  1. `requests/` — one JSON per stakeholder task; file name is
     free-form but conventionally `request-<something>.json`.
  2. `sources/` — the saved public records the case was built
     from, in sub-directories by authority (for example
     `fresno-county/`). The gitignored
     `sources/fresno-county/county-parcels.geojson` is restored
     by `node scripts/sanger-bundle.mjs fetch` (makes network
     requests; see §10).
  3. `sources.manifest.json` — the manifest of every source file
     with URL, retrieval time, SHA-256, publisher, as-of date,
     licence, and whether the file is in git.
  4. `sources.md` — a human-readable table over the same
     manifest.
- Groupings: `requests/` and `sources/` as peers; the two
  manifest files sit alongside both.

## 9. Extension points

### 9.1 Add a research tool

The canonical doc is `<repo>/docs/adding-a-tool.md`. Verified against
code on this commit:

1. Create `<repo>/src/tools/<name>.ts` exporting a `TypedTool`
   (schema in `<repo>/src/harness/types.ts`). Zod for the input
   and output; an `execute` function that is pure or deterministic.
2. Register the tool: add its instance to the registry used by
   `makeResearchTools()` in
   `<repo>/src/orchestration/lead-command.ts` (or to the
   evaluation runner's tool set).
3. Add the tool name to each role's allowlist in
   `<repo>/src/harness/tool-permissions.ts` (`defaultRoleToolPolicies`).
   An unlisted tool is denied by default.
4. Add a vitest in `<repo>/tests/tools/<name>.test.ts`; follow the
   pattern from `tests/tools/web-fetch.test.ts`.

The `docs/adding-a-tool.md` text is current; no corrections needed.

## 10. Seed and test data

### `examples/`

`<repo>/examples/` ships three families:

| Path                                      | What                                                                                                                                                             |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `examples/sponsor/`                       | Sponsor's own fixtures: `input.example.json`, `output.example.json`, `README.md`, and the 139-field catalog.                                                     |
| `examples/lead/sanger-site-no-documents/` | A `ResearchRequest` for the Sanger four-parcel assemblage with 22 requested fields and no supplied documents. The Lead-run example of record.                    |
| `examples/evaluation/sanger-run-01/`      | A full evaluation case: `requests/request-site.json`, `sources.manifest.json`, `sources/<authority>/*.json`, `sources.md`. The evaluation-run example of record. |

### The Sanger case and reference answer

`examples/evaluation/sanger-run-01/` is the only real-data case the
engine runs end to end. The run record goes to `tmp/evaluation/<timestamp>/`
(or wherever `--out` says). A reference answer file for `--reference`
is not committed; the stakeholder's consulting report is the
reference, kept off-repo. The runner writes the file's SHA-256 into
the run record so a reader can see which reference was used without
reading it.
