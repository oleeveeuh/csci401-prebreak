# Prebreak — Operations Runbook (D7 Handoff, Doc 3 of 4)

Reflects main at a2e2342fa80f4841fa1ab0e9ab58682ec1c05121, 2026-12-06
20:47:24 -0800 (Pacific).

Purpose: give the next engineer or operator the procedures they need to
run a live Lead run, read what happened, handle stops and refusals,
protect the evidence store, manage keys and cost, and hand off the
project without us.

## 1. Purpose, audience, and how to use this runbook

- For who-what-why and architecture, read the System Overview and
  Architecture document. Canonical names and verified facts are in
  its Appendix A.
- For CLI flags, schemas, errors, and extension points, read the API
  and Data Reference document.
- For first-time setup and the safe-paid-run checklist, read the
  Setup and Deployment Guide.

This Runbook is the "day two" document: what to do when a run has
already happened and now someone needs to read the artefacts, fix a
stop, or carry the project forward.

Canonical names used throughout:

- **Lead run** — `pnpm lead:run`.
- **Follow-up pass** — `pnpm lead:follow-up`.
- **Supply** — `pnpm lead:supply`.
- **Evaluation run** — `pnpm evaluation:run`.
- **Attempt marker** — `research/lead-attempt.json`.
- **Receipt** — `research/lead-receipt.json`.
- **Evidence transaction** — `evidence/store-1/transactions/<N>-<sha>.json`.
- **Ledger** — `research/lead-run-ledger.json`
  (`LEAD_RUN_LEDGER_FILE` at
  `<repo>/src/orchestration/lead-run-budget.ts:42`; only one
  file).

## 2. What a run leaves behind

Every file below is workspace-relative. "`wx`" means exclusive
create (fails if the file already exists). "overwrite" means the
file may be rewritten within one run.

### 2.1 Files a Lead run writes

| Path                                                     | Writer (file:line)                                                 | When                                      | Mode                       |
| -------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------- | -------------------------- |
| `plan/lead.lock`                                         | `<repo>/src/orchestration/lead-lock.ts`                            | Begin run and between steps               | exclusive, released at end |
| `plan/lead-plan.json`                                    | `<repo>/src/orchestration/lead-plan.ts`                            | First plan write, rewritten each revision | write-then-rename          |
| `coverage/field-coverage.json`                           | `<repo>/src/orchestration/field-coverage.ts`                       | Each coverage transition                  | write-then-rename          |
| `plan/open-questions.json`                               | Workspace initializer                                              | Request intake                            | append-then-rename         |
| `research/lead-attempt.json`                             | `writeAttemptMarker` at `<repo>/src/orchestration/lead-run.ts:167` | Before first launch                       | `wx` + `fsync`             |
| `research/lead-run-ledger.json`                          | `saveLedger` at `<repo>/src/orchestration/lead-run-budget.ts:199`  | After each step                           | write-then-rename          |
| `research/refused-fetches.json`                          | `<repo>/src/orchestration/fetch-refusals.ts:103`                   | On a refused fetch                        | write-then-rename          |
| `research/packets/<sha256(fieldId)>-<attempt>.json`      | Specialist-launch harness tool                                     | After each successful launch              | `wx` per attempt           |
| `evidence/store-1/transactions/<NNNNNNNN>-<sha256>.json` | `<repo>/src/evidence/store.ts`                                     | After each ingestion batch                | `wx` per transaction       |
| `research/verification/<claim-sha>.json`                 | `<repo>/src/evidence/verify-claims.ts`                             | At end of run                             | content-addressed, `wx`    |
| `output/research-result-<sha256>.json`                   | `<repo>/src/output/research-result.ts:183`                         | At end of run                             | content-addressed, `wx`    |
| `research/lead-receipt.json`                             | `writeReceipt` at `<repo>/src/orchestration/lead-run.ts:189`       | At end of run (after result)              | `wx` + `fsync`             |

Diagnostics: if Langfuse is enabled,
`diagnostics/events.jsonl` (`DIAGNOSTIC_EVENTS_FILE` at
`<repo>/src/orchestration/diagnostics.ts:50`) is also written.

### 2.5 How to read a receipt

Schema at `<repo>/src/evaluation/score-lead-run.ts:79`
(`z.looseObject`, so the orchestration layer adds spend keys). The
fields that matter to an operator:

| Field                       | Meaning                                                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `taskId`                    | Must match the request's `taskId`.                                                                                           |
| `outcome`                   | `finished`, `budget-exhausted`, `interrupted`, or `failed`. See below.                                                       |
| `stopReason`                | Short reason the run stopped. See the table.                                                                                 |
| `error`                     | Set when `outcome === "failed"` (an exception escaped the run). Absent on any other outcome.                                 |
| `errorCode`                 | Set alongside `error` when the exception was a `LeadRunError`; one of `coverage-owner`, `workspace`, `configuration`.        |
| `finalVerificationReviewed` | `true` if the support reviewer ran.                                                                                          |
| `compilationLimitations`    | Short strings naming anything that prevented fields from being published.                                                    |
| `researchResultPath`        | Workspace-relative path to `output/research-result-<sha>.json`. Absent when `outcome === "failed"` (no result was compiled). |
| `verificationPath`          | Workspace-relative path to the verification record. Absent when `outcome === "failed"`.                                      |

Outcome values — three come from `LeadResearchOutcome`
(`<repo>/src/orchestration/lead-run.ts:267`), one comes from
`driveLeadRun` catching an exception
(`<repo>/src/orchestration/lead-command.ts:472-474`):

- `finished` — every assigned field reached a terminal coverage
  state (`completed` or `remaining`). A result file is written.
- `budget-exhausted` — the Lead stopped before every field was
  completed because a cost or request cap was reached. A result
  file is written for the fields that compiled.
- `interrupted` — the run was aborted by SIGINT (Ctrl+C). A result
  file is written for the fields that compiled.
- `failed` — an exception escaped the run (schema violation,
  evidence-chain mismatch, unrecoverable harness error). The
  receipt carries `error` and optionally `errorCode`; no
  `researchResultPath`, no `verificationPath`. The workspace's
  attempt marker is in place.

There are two additional ways a live command can end that do NOT
leave a receipt on disk:

- **Refusal before the attempt marker.** CLI validation fails
  (unparseable authorization, over-ceiling, date mismatch, missing
  key, missing `--request`, stale or missing `dist/`). The runner
  prints a message and exits with a non-zero code before any file
  is created. See §3.2 for the specific messages and exit codes.
- **Process killed before `writeReceipt`.** A hard crash, SIGKILL,
  or power loss between the first launch and the receipt write.
  The attempt marker is present but no receipt is. Treat as
  interrupted and start a new workspace.

Stop reasons on a clean stop (strings in
`<repo>/src/orchestration/lead-run.ts`):

- `"interrupted between steps"` — AbortSignal received.
- `"the run budget cannot pay for another launch"` — the Lead ran
  the reservation check and the remaining budget cannot fund
  another worst-case launch.
- `"the request cap of <N> launches was reached"` — the Lead has
  launched `N` times; stop regardless of money.
- `"the authorization's <N> model requests are spent"` — the
  authorization's `maxRequests` budget is used.
- A dynamic configuration error message when `launchLimits()`
  refuses to produce bounds.

## 3. Common incidents and fixes

Each table uses the same four columns: symptom, cause, fix,
verified. "Verified" cites the file/line the behaviour was read
from, or "reproduced" when a scratch run showed the exact
message.

### 3.1 Workspace, attempt marker, receipt

| Symptom                                                                                                                          | Cause                                                                                                                     | Fix                                                                                                                                                                    | Verified                            |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| CLI prints `<path>/research/lead-attempt.json already exists: this workspace was already driven once; a second drive is refused` | A prior live run wrote the attempt marker (`writeAttemptMarker` at `<repo>/src/orchestration/lead-run.ts:167`)            | Create a new workspace and run `lead:run` there. Or, if fields are waiting on a document, use `pnpm lead:supply` plus `pnpm lead:follow-up`. Do NOT delete the marker. | Code read; message quoted verbatim. |
| CLI prints `<path>/research/lead-receipt.json already exists: this workspace was already driven once; a second drive is refused` | Same, but the file involved is the receipt (`writeReceipt` at `<repo>/src/orchestration/lead-run.ts:189`; same `wx` mode) | Same as above. Do NOT delete the receipt.                                                                                                                              | Code read.                          |
| CLI prints `no inputs/research-request.json in <path>; nothing was run`                                                          | Wrong path, or `--request` was used in a mode that created the workspace under a sub-directory                            | Point `lead:run` at the created `task-<sha>/`, not the root                                                                                                            | Reproduced in a scratch run.        |

### 3.2 Budget and wall-clock stops

| Symptom                                                                                                                                 | Cause                                                                                                                                       | Fix                                                                                                                                                                                                                                                                                                                                                                                | Verified                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Receipt `outcome: "budget-exhausted"`, `stopReason: "the run budget cannot pay for another launch"`                                     | `launchLimits()` in `<repo>/src/orchestration/lead-launch-limits.ts` returned `undefined` (remaining cost below the first-turn reservation) | Continue the same workspace: supply any needed documents (`pnpm lead:supply`), then run `pnpm lead:follow-up` with a NEW authorization. The follow-up targets the fields still waiting and does NOT re-spend on fields that already compiled. If a fresh workspace is used instead, it will re-spend on every field; this is supported (same code path as a new run) but wasteful. | Code read; receipt behaviour confirmed by the PB-068 runs.                                                                                                                                                                                   |
| Receipt `outcome: "budget-exhausted"`, `stopReason: "the authorization's <N> model requests are spent"`                                 | `maxRequests` cap reached                                                                                                                   | Supply + follow-up with a NEW authorization. `maxRequests` at most 240.                                                                                                                                                                                                                                                                                                            | Code read.                                                                                                                                                                                                                                   |
| Receipt `outcome: "budget-exhausted"`, `stopReason: "the request cap of <N> launches was reached"`                                      | A launch-count cap was reached                                                                                                              | Same remedy as above.                                                                                                                                                                                                                                                                                                                                                              | Code read.                                                                                                                                                                                                                                   |
| CLI prints `the authorization's ceiling $<X> is above the runtime's maximum of $5; nothing was run`                                     | `checkLeadAuthorization` at `<repo>/src/orchestration/lead-command.ts:113` rejected `ceilingUsd > 5`                                        | Lower the ceiling to `<= 5`                                                                                                                                                                                                                                                                                                                                                        | Reproduced: `ceilingUsd: 10` dry-run prints `configuration: the authorization's ceiling $10 is above the runtime's maximum of $5; nothing was run`. CLI exits via `fail()` (`scripts/run-lead-research.mjs:118-122`) with `process.exit(2)`. |
| CLI prints `the authorization's requests <N> is above the runtime's maximum of 240; nothing was run`                                    | `checkLeadAuthorization` rejected `maxRequests > 240`                                                                                       | Lower to `<= 240`                                                                                                                                                                                                                                                                                                                                                                  | Exit 2 via `fail()` (same code path).                                                                                                                                                                                                        |
| CLI prints `a live run needs ANTHROPIC_API_KEY in the environment or .env; nothing was run`                                             | Live mode and the key is unset                                                                                                              | Set `ANTHROPIC_API_KEY`; re-run                                                                                                                                                                                                                                                                                                                                                    | Exit 2 via `fail()` (`scripts/run-lead-research.mjs:219`).                                                                                                                                                                                   |
| CLI prints `the authorization does not parse: <reason>`                                                                                 | Malformed JSON or schema violation in the authorization file                                                                                | Fix the JSON; re-run                                                                                                                                                                                                                                                                                                                                                               | Exit 2 via `fail()`.                                                                                                                                                                                                                         |
| CLI prints `the authorization is dated <A> but the run date is <B>; an authorization approves one run on its own date. Nothing was run` | Live mode and `authorization.date` ≠ run date                                                                                               | Rewrite the authorization for today                                                                                                                                                                                                                                                                                                                                                | Exit 2 via `fail()` (`scripts/run-lead-research.mjs:207`).                                                                                                                                                                                   |
| CLI prints `authorization file <X> does not exist; nothing was run`                                                                     | Path wrong                                                                                                                                  | Fix the path                                                                                                                                                                                                                                                                                                                                                                       | Exit 2 via `fail()` (`scripts/run-lead-research.mjs:157`).                                                                                                                                                                                   |
| CLI prints `--request is required when a workspace is created` or similar usage error                                                   | CLI arguments do not satisfy the parser                                                                                                     | Follow the usage printed                                                                                                                                                                                                                                                                                                                                                           | Exit 2 via `fail()` (`scripts/run-lead-research.mjs:145-149`).                                                                                                                                                                               |
| CLI prints `dist/orchestration/<X>.js is missing: run \`corepack pnpm build\` first; nothing was run`                                   | `dist/` was never built                                                                                                                     | `pnpm build`                                                                                                                                                                                                                                                                                                                                                                       | Exit 2 via `fail()`.                                                                                                                                                                                                                         |
| CLI prints `the build is out of date: src/<X> is newer than dist/<Y>; run \`corepack pnpm build\` first; nothing was run`               | Source files changed after the last build                                                                                                   | `pnpm build`                                                                                                                                                                                                                                                                                                                                                                       | Exit 2 via `fail()`.                                                                                                                                                                                                                         |

After the CLI has passed all pre-flight gates, the final exit code
is `process.exitCode = end.outcome === 'finished' ? 0 : 1`
(`scripts/run-lead-research.mjs:421`). So:

- Clean finished run → exit 0.
- `outcome: "budget-exhausted"`, `"interrupted"`, or `"failed"` →
  exit 1.
- SIGINT received before `driveLeadRun` returns → exit 130
  (`scripts/run-lead-research.mjs:339`).

### 3.3 Interrupts and refusals

| Symptom                                                                                                   | Cause                                                                                                                                         | Fix                                                                                                                                                  | Verified                                                                           |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| CLI prints `interrupt received: the run stops between steps ...` then exits                               | SIGINT (Ctrl+C) received; the Lead finishes the current launch, writes the receipt with `outcome: interrupted`, and exits                     | The workspace is a valid, interrupted run. Supported recovery: start a NEW workspace. The current one cannot be re-driven (attempt marker in place). | Code read.                                                                         |
| Second Ctrl+C before the launch finishes, exit code `130`                                                 | Same, second signal                                                                                                                           | The current launch may have been cut; do not drive the same workspace again                                                                          | Code read (`scripts/run-lead-research.mjs:339`).                                   |
| Receipt lists `waitingOnDocument` entries, `remainingFieldIds` contains those fields                      | Research tools refused fetches (URL not allowed or publisher refused automated download). Refusal records at `research/refused-fetches.json`. | Run `pnpm lead:supply` for the refused document, then `pnpm lead:follow-up`.                                                                         | Reproduced on PB-068 runs with the `lead:supply` + `lead:follow-up` recovery path. |
| Fields in `remainingFieldIds` with `"unsupported"` or `"unverifiable"` reasons in the verification record | `gateOnVerification` dropped the finding because its verification failed                                                                      | See §3.6 below                                                                                                                                       | Code read.                                                                         |

### 3.4 API-key and HTTP errors on live launches

Pre-flight authorization errors (bad `ceilingUsd`, bad date, missing
key, unparseable JSON, missing file) are handled in §3.2 above. The
table below covers errors that occur AFTER the attempt marker is
written, on a live launch.

| Symptom                                                             | Cause                                                                                                | Fix                                                                                                                                          | Verified   |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `Claude rejected the API key (HTTP 401)` surfaces in a launch error | Anthropic rejected the key (`<repo>/src/harness/claude-adapter.ts`)                                  | Check the key value and the account's status; rotate if compromised. 401 is NOT retried inside the request (unlike 429/529/5xx; §3.1 below). | Code read. |
| HTTP 429, 529, or 5xx on a request                                  | Claude retries inside the request within the launch deadline (`<repo>/src/harness/claude-retry.ts`). | None — the retry is automatic. If the retry exhausts the deadline, the launch ends and the Lead moves on.                                    | Code read. |

### 3.6 `gateOnVerification`: what a "remaining" with no error means

After PR #135, compiled findings go through a verification gate:
only findings the final verification verified reach
`output/research-result-<sha>.json`. A finding that fails the gate
moves to `remainingFieldIds`; the reason is the first failed
check.

An operator cannot fix this from the CLI: the finding is not in
the published result. What the operator CAN do:

- Open the verification record (`research/verification/<claim>.json`).
  Find the subject for the field. Read the checks.
- If the failure is `unverifiable` (no matching passage in the
  cited source), supply a better document via `lead:supply` and
  run the follow-up.
- If the failure is `contradicted`, the source actually contradicts
  the claim; the field needs fresh research — new workspace.

## 4. Known issues an operator must work around

All four are reachable from `pnpm lead:run` and remain unfixed on
the pinned commit. See the System Overview, section 6, for the
same list with its code citations.

### 4.1 Authorization not bound to workspace or taskId

- **Where.** `LeadAuthorization` schema at
  `<repo>/src/orchestration/lead-run.ts:155` has no `taskId` and
  no `workspacePath` field. The gate
  `checkLeadAuthorization()` at
  `<repo>/src/orchestration/lead-command.ts:113` only enforces
  the `ceilingUsd` and `maxRequests` maxima.
- **Symptom.** An operator with two workspaces open can run
  either against the same authorization file by accident. The
  attempt marker prevents a second drive against ONE workspace,
  not reuse across workspaces.
- **How to check by hand.** Before running, confirm in a comment
  on the authorization file (or in your notes) which workspace it
  is for. Delete the file immediately after the stage finishes.
- **Fields affected.** None in the output schema. The risk is
  spending $5 against the wrong parcel.

### 4.2 `--decided-on` overrides the authorization-date check

- **Where.** `<repo>/scripts/run-lead-research.mjs` computes
  `runDate` from `--decided-on` or today's Pacific-local date; the
  authorization-date check compares the two. Passing
  `--decided-on <auth.date>` always matches.
- **Symptom.** A stale authorization dated last month can be
  re-used by supplying its own date through the flag.
- **How to check by hand.** Pre-flight (Setup and Deployment Guide
  §9) says run the dry run WITHOUT `--decided-on`; the natural
  check then applies. Live, omit `--decided-on` unless you have a
  recorded reason.
- **Fields affected.** None directly. The risk is spending twice.

### 4.3 `containsValue` is negation-agnostic

- **Where.** `<repo>/src/evidence/value-match.ts:39` accepts a
  value when it appears as a whole token in a passage, with no
  regard for a preceding `not`. Callers: `containsValue` and
  `carriesValue` in the same file; verification uses them via
  `<repo>/src/evidence/verify-claims.ts`.
- **Symptom.** A bare-word `evidenced` finding (value like
  `permitted`, `required`, `allowed`) can verify against a
  negated source phrase (`not permitted`).
- **How to check by hand.** For every `status: "evidenced"`
  finding whose `value.kind === "text"` is a bare word, open the
  packet's `supportingPassages[].passage` and confirm the
  passage actually asserts the value (not its negation).
- **Fields affected.** `standards.allowed_uses` and any other
  boolean-flavoured text field where the source might say "not X."

### 4.4 `parseFeet` discards leading minus, ignores inches, rejects `35'`

- **Where.** `<repo>/src/calculations/standards-normalize.ts:87`.
- **Symptom.** `-35 ft` normalizes to `35` (sign lost);
  `35 feet 6 inches` normalizes to `35` (inches dropped);
  `35'` is rejected with `missing-unit`. Reachable from
  `pnpm lead:run` via `readFieldReading` on Table 2-3 standards
  fields (`front_setback`, `side_setback`, `rear_setback`,
  `min_lot_area`, `max_density`, `max_height`, `max_lot_coverage`;
  see `standards-normalize.ts:113`).
- **How to check by hand.** For every `standards.*_setback`,
  `standards.max_height`, and `standards.max_lot_coverage` finding,
  open the packet's supporting passage. If the source uses
  feet-inches notation (`6'-0"`, `35 feet 6 inches`), `35'`, or a
  negative number, the normalized value is wrong.
- **Fields affected.** The seven Table 2-3 standards fields
  (`<repo>/src/calculations/standards-normalize.ts:113`):
  `front_setback`, `side_setback`, `rear_setback`, `min_lot_area`,
  `max_density`, `max_height`, `max_lot_coverage`.

## 5. Backups and restore

### What to back up

- **Whole workspace directories** — `inputs/`, `plan/`,
  `coverage/`, `research/`, `evidence/`, `output/`. Treat the
  workspace as the unit of backup; a half-workspace is not
  meaningful.
- **Authorization file metadata.** Not the file itself (delete
  the file after the run), but a record that an authorization
  with `{ceilingUsd, maxRequests, authorizedBy, date, model}`
  was created and used. The receipt's `authorizationSha256`
  (on the attempt marker, not the receipt) is the forensic
  reference.
- **Receipts** — `research/lead-receipt.json` and any
  follow-up receipts. These are the ground truth of what
  happened.

### Archiving a finished run

Compress the whole workspace into a tarball named by the
receipt's `taskId` plus the run date:

```
tar czf prebreak-run-<taskId>-<date>.tgz <workspace>/
```

Keep the tarball with the sponsor's records. The content-addressed
files inside are self-verifying.

## 6. Keys, secrets, and rotation

### Where keys live

- `<repo>/.env` (gitignored). The checked-in template is
  `<repo>/.env.example`. The runner also accepts keys set
  directly in the shell environment; `.env` is not loaded if the
  variable is already set.
- `<repo>/.env.example` lists every variable with a comment.
  Copy it to `.env` before the first live run and set only the
  keys you need (for a Lead run: just `ANTHROPIC_API_KEY`).

### What breaks if one is revoked

- `ANTHROPIC_API_KEY` revoked → every live run fails with HTTP
  401 at `<repo>/src/harness/claude-adapter.ts:248`; the message
  is `Claude rejected the API key (HTTP 401); check
ANTHROPIC_API_KEY; ...`. Dry runs and tests keep working.
- `LANGFUSE_PUBLIC_KEY` or `LANGFUSE_SECRET_KEY` revoked →
  `scripts/run-lead-research.mjs` logs
  `langfuse: disabled; configure both LANGFUSE_PUBLIC_KEY and
LANGFUSE_SECRET_KEY (missing ...)` and the run proceeds
  without tracing.

### Rotation steps (in order)

1. **Create the new key** in the Anthropic Console.
2. **Update** `.env` (or the shell variable) with the new key.
3. **Verify the new key.** `pnpm claude:smoke --dry-run` and
   `pnpm lead:run ... --dry-run` BOTH read no key — they will
   succeed regardless of whether `ANTHROPIC_API_KEY` is valid
   (search `scripts/claude-smoke.ts` and
   `scripts/run-lead-research.mjs` for `ANTHROPIC_API_KEY`;
   the key is read only on live paths). The only verification
   of the new key is a live model call. Two cheap options:
   `pnpm claude:smoke --live` (sends one Sonnet call; costs a
   fraction of a cent) or the first live stage of a paid run
   with a small canary authorization (see the Setup and
   Deployment Guide §9). Either exercises
   `api.anthropic.com/v1/messages`; a bad key returns HTTP 401
   and the message `Claude rejected the API key (HTTP 401)` from
   `<repo>/src/harness/claude-adapter.ts`.
4. **Revoke the old key** in the Console.
5. Record the rotation date and operator in the team's handoff
   log.

### Rules

- Never commit or email a key. The repo has `.env` in
  `.gitignore` and `.env.example` is the only committed variant.
- If a key leaks, revoke first, then check the Anthropic Console
  "Usage" view and the last-known receipts to see whether any
  unauthorized call happened.

### Owners

- GitHub repo admin: `oleeveeuh`.
- Trello board: "CSCI-401 Team 2".
- Sponsor contacts: Doug and Aaron at Prebreak.
- Course TA: Srujan.

## 7. Cost control and scaling

### Ceilings and reserved vs measured cost (PB-072)

- Hard ceiling: `LEAD_RUN_CEILING = { ceilingUsd: 5, maxRequests:
240 }` at `<repo>/src/orchestration/lead-launch-limits.ts:54`.
- "Reservations" are worst-case bounds the Lead holds back from
  the ceiling BEFORE launching (`$1.6916` per launch on seven
  Sonnet 5.5 turns, `$0.1556` per review worst case,
  `$0.073728` dollar holdback per expected review). The ceiling
  is enforced against the MEASURED cost the adapter reports
  after each turn — not the reservations — per the module
  header at
  `<repo>/src/orchestration/lead-launch-limits.ts:1-28`.
- Measured cost from the PB-068 Sanger runs (14 paid runs,
  2026-12-06): $1.39 – $3.11 per run; $2.00 and $2.24 on the
  final-code runs (runs 12 and 13); 28 – 30 launches, 122 – 133
  model requests, and 11 – 18 support reviews per run. The $5
  ceiling was not reached on any run, and the 240-request cap
  was not reached on any run. The Testing and QA Summary
  (section 3.5) has the per-run scorecard.
- Launch bounds (`LEAD_LAUNCH` at line 117): 7 requests, 12 tool
  calls, 4,096 output tokens per turn, 210,000 total tokens,
  $0.50 per launch, 300,000 ms per launch, 49,152 input bytes
  per turn.

### Sequential launches, the exclusive lock

Launches are strictly sequential. `plan/lead.lock` is acquired
between steps so a second driver cannot write the same workspace.

## 9. Post-handoff ownership and expiry

Owners of the accounts and artifacts the engine depends on:

| Item                | What                                         | Owner                               |
| ------------------- | -------------------------------------------- | ----------------------------------- |
| GitHub repo admin   | `oleeveeuh/csci401-prebreak` admin role      | `oleeveeuh`                         |
| `ANTHROPIC_API_KEY` | The live-run secret                          | Whoever holds the Anthropic account |
| Langfuse keys       | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | Whoever holds the Langfuse account  |
| Trello board        | PB-xxx card history                          | "CSCI-401 Team 2" board             |
| CI (GitHub Actions) | `ci.yml` runs on each push and PR            | GitHub (the repo owner above)       |
| Sponsor contacts    | Prebreak company                             | Doug and Aaron at Prebreak          |
| Course TA           | USC CSCI 401                                 | Srujan                              |

### Handoff-risk list: what stops working if course accounts close

- GitHub organization/account closed → the public repo may be
  archived or disappear; the sponsor's checkout and tarballs
  survive.
- Anthropic account closed → every live Lead run fails with 401.
  Dry runs and tests keep working.
- Langfuse account closed → traces stop exporting; no other
  effect on runs.
- Trello board closed → the PB-xxx numbering survives in code
  comments and PR titles; the board's card descriptions are
  lost.

## 10. Triage flowchart

### Diagram

```mermaid
flowchart TD
  start["A run stopped or an inspection raised a flag"]
  receipt["Open research/lead-receipt.json"]
  check_receipt{"Is the receipt present?"}
  check_error{"Is receipt.error set, or outcome 'failed'?"}
  outcome{"Read outcome"}
  result["Open output/research-result-#lt;sha#gt;.json"]
  remaining{"Any fields in remainingFieldIds?"}
  verify["Open research/verification/<claim>.json for each remaining field"]
  why{"First failed check reason?"}

  stop_chain["STOP. Archive workspace. Open a new one."]
  supply_fetch["pnpm lead:supply the missing document, then lead:follow-up with a new authorization"]
  supply_unverifiable["Supply a better document (one the verifier can read), then lead:follow-up"]
  fresh_research["Fresh workspace, new research. Cost: another paid run. Supply a corrected document if the source was mistaken."]
  followup_only["lead:follow-up with a new authorization on the SAME workspace (restricted to remainingFieldIds); does NOT re-spend on fields that compiled"]
  interrupted_inspect["Partial result is saved. Inspect it. New workspace if you need the full run."]
  no_receipt["Process died before writeReceipt, or CLI exited before the attempt marker. Attempt marker tells you which. Start a new workspace."]
  evidence_fault["Evidence chain mismatch: stop, archive the workspace for forensics, start a new workspace."]
  done["Done. tar the workspace per section 5."]

  start --> receipt
  receipt --> check_receipt
  check_receipt -- "no receipt" --> no_receipt
  check_receipt -- "yes" --> check_error
  check_error -- "yes" --> stop_chain
  check_error -- "no" --> outcome

  outcome -- "finished" --> result
  outcome -- "budget-exhausted" --> result
  outcome -- "interrupted" --> interrupted_inspect
  interrupted_inspect --> result

  result --> remaining
  remaining -- "no" --> done
  remaining -- "yes" --> verify
  verify --> why
  why -- "refused-fetch / waitingOnDocument" --> supply_fetch
  why -- "unverifiable" --> supply_unverifiable
  why -- "unsupported" --> supply_unverifiable
  why -- "contradicted" --> fresh_research
  why -- "budget-exhausted with no further reason" --> followup_only
  why -- "evidence chain mismatch at load" --> evidence_fault

  supply_fetch --> followup_only
  supply_unverifiable --> followup_only
  followup_only --> receipt
  fresh_research --> receipt

  classDef default fill:#E8EEF7,stroke:#2F5D8C,stroke-width:1.5px,color:#14213D
  classDef entry fill:#FFF3D6,stroke:#B8860B,stroke-width:1.5px,color:#14213D
  classDef lib fill:#E6F2E6,stroke:#3C7A3C,stroke-width:1.5px,color:#14213D
  classDef found fill:#EFE6F7,stroke:#7B4A9E,stroke-width:2px,color:#14213D
  classDef ext fill:#F2F2F2,stroke:#777777,stroke-dasharray:5 4,color:#333333
  classDef gate fill:#FDE8E8,stroke:#B3261E,stroke-width:2.5px,color:#14213D
  classDef store fill:#E3F1F6,stroke:#1B6E8C,stroke-width:2.5px,color:#14213D
```

### Diagram key

- **Purpose.** One page the operator reads after a run stops.
  Every path ends at exactly one of: `done` (archive), supply +
  follow-up on the SAME workspace, fresh workspace with fresh
  research, or `STOP` (evidence fault or receipt error that
  needs to be escalated).
- **One-line takeaway.** Open the receipt first; a
  budget-exhausted or interrupted run saves a partial result and
  you should continue the SAME workspace with
  `lead:follow-up` (which only re-runs the still-waiting
  fields); only a receipt with `outcome: failed` or a missing
  receipt means stop and start over.
- **Boxes (every one leads somewhere different).**
  1. `A run stopped or an inspection raised a flag` — the entry
     point.
  2. `Open research/lead-receipt.json` — the first thing to do.
  3. `Is the receipt present?` — decision. If no, go to
     `no_receipt`.
  4. `Is receipt.error set, or outcome 'failed'?` — decision.
     If yes, go to `stop_chain` (the two surface the same
     condition from different angles; code path is the catch in
     `driveLeadRun`).
  5. `Read outcome` — decision with four edges:
     - `finished` → inspect the result.
     - `budget-exhausted` → inspect the result (a result was
       saved for the fields that compiled).
     - `interrupted` → inspect the (partial) result.
     - `failed` is handled by step 4 above.
  6. `Open output/research-result-<sha>.json` — inspection step.
  7. `Any fields in remainingFieldIds?` — decision.
     If no, `done`.
  8. `Open research/verification/<claim>.json for each remaining
field` — read the first failed check.
  9. `First failed check reason?` — decision with six edges:
     - `refused-fetch / waitingOnDocument` →
       `supply_fetch` (`lead:supply` then `lead:follow-up`).
     - `unverifiable` → `supply_unverifiable` (supply a better
       document — one the verifier can read — then `lead:follow-up`).
     - `unsupported` → `supply_unverifiable` (same remedy).
     - `contradicted` → `fresh_research` (the source contradicts
       the claim; new workspace, with the cost warning: this
       re-spends on every field including the fields that
       compiled last time).
     - `budget-exhausted with no further reason` →
       `followup_only` (the launch simply ran out of money;
       `lead:follow-up` on the SAME workspace with a new
       authorization resumes against the remaining fields and
       does NOT re-spend on the completed ones, per the
       followUp code path).
     - `evidence chain mismatch at load` → `evidence_fault`
       (never attempt to continue; archive and start over).
  10. `STOP. Archive workspace. Open a new one.` — terminal
      failure path for receipts with `error` or `outcome: failed`.
  11. `pnpm lead:supply ..., then lead:follow-up` — supply path
      for a refused fetch.
  12. `Supply a better document, then lead:follow-up` — supply
      path when verification cannot find the claimed passage.
  13. `Fresh workspace, new research` — contradicted finding
      only.
  14. `lead:follow-up with a new authorization on the SAME
workspace` — the cheapest supported way to finish only the
      remaining fields.
  15. `Partial result is saved` — the interrupted-outcome
      inspection step.
  16. `Process died before writeReceipt, or CLI exited before the
attempt marker` — the no-receipt case. If the attempt
      marker is present, the run began; if not, the CLI refused
      the run.
  17. `Evidence chain mismatch` — terminal failure path when the
      store itself is broken.
  18. `Done. tar the workspace per section 5` — the archive path.
- **Arrows.** Solid for the inspection chain (`start → receipt →
check_receipt → check_error → outcome → result → remaining →
verify → why`). Branches at each decision diamond are labelled
  with the exact value they match. The two supply paths loop back
  to `followup_only` and from there back to `receipt` (the
  follow-up produces its own receipt and the operator inspects
  that).
- **Groupings.** Visual bands, top to bottom:
  - "Inspect" (receipt, present?, error?, outcome, result,
    remaining?).
  - "Diagnose" (verify, why?).
  - "Remedy" (supply_fetch, supply_unverifiable,
    fresh_research, followup_only).
  - "Terminal" (done on one side, stop_chain and evidence_fault
    on the other).
- **Layout.** Top-down. Happy path runs down the centre. Terminal
  failures sit on the right.
- **Emphasis.** Thick border on `stop_chain`, `evidence_fault`,
  and `fresh_research` — these three have a cost or data-loss
  warning the operator must not miss.
- **Legend.** Rectangle = step or inspection; diamond = decision;
  solid arrow = next step; labelled branch = decision outcome;
  double border or warning icon = terminal stop condition.
