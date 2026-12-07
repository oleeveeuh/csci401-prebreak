# PB-041: entitlement audit, review, and correction loop

Turns a [PB-038 claim-verification](claim-verification.md) record into an
audit of what the evidence does and does not establish, then reviews that
audit. Each review returns a structured `pass`, `redo`, or `escalate`
verdict, with correction requests for anything to redo.

Phase 1 (the audit and both reviews) and the offline part of phase 2 (the
correction loop) are deterministic
and offline: no model, no network, no spending. A live model judge is the
part of phase 2 still waiting on an approved budget (see Limitations).

The sponsor's output contract has no slot for an audit, so audits and
reviews are internal artifacts under `audit/`.

## API

`src/orchestration/entitlement-audit.ts`:

- `buildEntitlementAudit(workspacePath, taskId, { verificationPath, auditedOn, proposedConclusions? })`
  publishes `audit/audit-<sha256>.json`.
- `reviewAuditEvidence(workspacePath, taskId, { auditPath, reviewedOn, relatedJurisdictions? })`
  is the read-only evidence verifier. It publishes `audit/review-<sha256>.json`.
- `reviewAuditWithJudge(workspacePath, taskId, { auditPath, reviewedOn, judge, maxConclusions? })`
  sends conclusions to an injected legal and calibration judge, and
  publishes its review.
- `readEntitlementAudit` and `readAuditReview` read artifacts back, checking
  the content hash and task.

Schemas are in `src/schemas/entitlement-audit.ts`. `scripts/fixture-audit-judge.mjs`
is an offline judge with fixed rules, for tests.

All three steps read the evidence store and refuse to run if it changed
after PB-038 verified it ("verify again before auditing"). None of them
writes to the store, the verification record, or the export. Every date is
supplied by the caller, so identical inputs give identical artifacts.

## The audit

**Sufficiency, for every requested field:**

| Level          | Meaning                                                                                |
| -------------- | -------------------------------------------------------------------------------------- |
| `sufficient`   | PB-038 verified the field, with at least one verified evidence item and no conflict    |
| `conflicting`  | A recorded conflict, a contradicted claim, or more than one verified value             |
| `insufficient` | Evidence is stored but not verified (for example a lookup source PB-039 must retrieve) |
| `no-evidence`  | Nothing was stored                                                                     |

**Conclusions.** Every conclusion names its section (`sufficiency`,
`limitation`, `approval-framing`, `path`, `question`, `warning`,
`recommendation`), the fields it is about, the evidence it relies on, and its
basis:

- `deterministic`: drawn by fixed rules. Approval framing, paths, and
  recommendations can never be deterministic.
- `observed`: states what verified evidence says. It must cite evidence.
- `flagged-judgment`: an inference. It must carry a `judgmentNote` saying
  what it infers, so it is never read as fact.

The audit itself draws only rule-based conclusions:

- a sufficiency statement for each verified field;
- a warning for each conflict (every value kept, none chosen);
- a limitation for unverified evidence;
- an open question for each unverified or missing field.

Statements fit the schema cap (`STATEMENT_MAX`, 2,048 characters). A
sufficiency statement shows each distinct stored value as the typed reading
PB-038 checked when every verified item carrying it agrees on that reading;
a conflict warning shows its sides as bounded heads of the stored values,
since the sides are the sources themselves — an adopted reading's evidence
is a PB-029 quotation, and a whole quoted page never fits (PB-056). The
conclusion's `evidenceIds` remain the citation for the full text, and
values with no room are counted, never dropped silently: "… (N more
value(s) not shown)".

Approval framing, paths, and recommendations are only ever proposed by a
caller (later, a model synthesis step). The schema checks their form: a
conclusion may cite only evidence stored for its own fields. Whether that
evidence supports it is left to the reviewers.

## Evidence verifier

Checks only conclusions that rely on evidence (`observed` and
`flagged-judgment`). Deterministic conclusions cite evidence as their
subject, not their support. A conflict warning, for example, cites both
sides.

| Finding                      | When                                                                             | Severity, correction |
| ---------------------------- | -------------------------------------------------------------------------------- | -------------------- |
| `unsupported-claim`          | Cited evidence that PB-038 found unsupported                                     | redo, research       |
| `contradicted-claim`         | Cited evidence that PB-038 found contradicted                                    | redo, research       |
| `unverified-evidence-cited`  | An `observed` conclusion cites evidence PB-038 did not verify                    | redo, synthesis      |
| `unsupported-recommendation` | Approval framing, a path, or a recommendation with no verified evidence          | redo, synthesis      |
| `picked-conflict-winner`     | A conclusion cites only one side of a conflicting field                          | redo, synthesis      |
| `parcel-identity-mismatch`   | `parcel.apn` evidence names a parcel other than the subject's                    | escalate             |
| `jurisdiction-mismatch`      | A source governs a jurisdiction that is not the subject's or a named related one | escalate             |
| `missing-evidence`           | Fields with no evidence, or with only unverified evidence                        | note                 |

Missing evidence is an honest outcome, so it is reported, not forced into a
retry. Related jurisdictions (for example, a sphere-of-influence city
for an annexation path) are passed in with a reason, the way PB-029 takes them.

Both identity checks use the shared rules in `src/schemas/place-identity.ts`
(code review fix): APNs ignore separators and case but keep leading zeros,
and jurisdiction names use `sameJurisdiction` (see
[zoning-planning.md](zoning-planning.md#jurisdiction-validation-per-source)),
so a source for "County of Fresno" is the subject's county "Fresno County"
and "City of Sanger" is "Sanger". The state is still a plain text match.

## Legal and calibration judge

The judge sees each non-deterministic conclusion with its cited evidence:
value, passage, PB-038 verdict, and the source's authority, publisher,
dates, and jurisdiction. It gets no tools, filesystem, or network. It
returns raw JSON, which is validated:

- `sound`;
- `redo`, with a code, rationale, and instruction;
- `escalate`, with a code and rationale.

Codes: `authority-level`, `effective-date`, `approval-reasoning`,
`environmental-reasoning`, `fact-inference-boundary`, `timeline-calibration`.

A judge that throws or returns an invalid answer produces a `judge-failed`
escalation, never a pass. At most `maxConclusions` (default 20) are judged.
Any beyond the limit are escalated unjudged.

## Reviews

An `audit-review-1` record holds the reviewer, findings, correction
requests, and the verdict. The verdict is derived from the findings: any
`escalate` finding makes it `escalate`; otherwise any `redo` finding makes
it `redo`; otherwise `pass`. The schema rejects a verdict that does not
match. It also rejects a `redo` finding without a correction, and a
correction that does not answer a `redo` finding.

A correction targets either `research` (re-research the field) or
`synthesis` (rewrite the conclusion), and names the field and conclusion.

## Phase 2: the correction loop

`src/orchestration/audit-correction-loop.ts`:

- `runCorrectionLoop(workspacePath, taskId, { verificationPath, decidedOn, judge, proposedConclusions?, reviser?, maxRounds?, continueFrom?, relatedJurisdictions?, maxConclusions?, retry? })`
  publishes `audit/correction-loop-<sha256>.json` (`correction-loop-1`,
  schema in `src/schemas/correction-loop.ts`).
- `readCorrectionLoop` reads one back, checking its content hash and task.

A round builds the audit, runs both reviews, and acts on their corrections:

| The round's reviews                | What the loop does                                                        | Stops as                 | Outcome                                    |
| ---------------------------------- | ------------------------------------------------------------------------- | ------------------------ | ------------------------------------------ |
| Both pass                          | Nothing to do                                                             | `all-passed`             | `not-required` in round 1, else `complete` |
| Either escalates                   | Nothing; a person decides                                                 | `escalated`              | `open`                                     |
| A `research` correction            | PB-018 reopens the field; synthesis corrections in the same round wait    | `awaiting-research`      | `open`                                     |
| Only `synthesis` corrections       | The injected rewriter proposes new conclusions, and the next round starts | (continues)              |                                            |
| ...with no rewriter                | Nothing                                                                   | `awaiting-synthesis`     | `open`                                     |
| ...and the rewrite changed nothing | Nothing                                                                   | `no-progress`            | `open`                                     |
| PB-018 refused a retry             | Records the refusal                                                       | `retry-refused`          | `open`                                     |
| ...for lack of budget              | Records the refusal                                                       | `retry-budget-exhausted` | `budget-limited`                           |
| Corrections in the last round      | Nothing: no round is left to check a fix in                               | `round-limit`            | `budget-limited`                           |

The outcomes are PB-042's `correctionLoop` vocabulary. The schema rejects
an outcome its stop reason cannot give, and rounds numbered out of order.

**Bounded.** `maxRounds` (default 3, at most 10) counts every round,
including those of continued loops. A research retry also runs on the
Lead's remaining budget; `retry.raiseLimits` raises it explicitly, and the
raise is recorded by PB-018 as with any retry.

**Research corrections.** New research needs a Lead run and a new PB-038
record, which happen outside the loop. So the loop reopens the field with
`retryField(..., { auditCorrection })`, records the retry, and stops. After
`runLeadStep` and `verifyTaskClaims`, call `runCorrectionLoop` again with
`continueFrom` and the new verification. Continuing with the same
verification is refused. When a rewriter is given, it first sees the
previous round's corrections, so the conclusions can cite the new evidence.

`auditCorrection` is the only way to reopen a field that completed with a
finding: an audit can find that finding's evidence unsupported. A field
still being worked on is never reopened. The retry's `requestedBy` names
the audit, review, and corrections.

**Continuing.** A continued record carries every earlier round unchanged
and names the record it continues (`continuesFrom`, path and hash). A loop
that passed or escalated cannot be continued; one out of rounds needs a
larger `maxRounds`, which is recorded as a limitation.

**The rewriter** (`ConclusionReviser`) is injected. Its output is validated
like any proposed conclusion. Phase 2 ships no model-backed rewriter; tests
use fixed rules.

## Releasing: PB-042's review reader

PB-042's release gate reads PB-041 records through
`EntitlementReviewBundleReader` (PB-049, `src/orchestration/review-bundle-reader.ts`).
When a correction loop ends on the release's verification, the reader uses
the loop's final round and carries its outcome; otherwise it reads the
single matching audit as before. See
[PB-049's discovery rules](pb-049.md#discovery-and-binding).

## The Claude judge, and auditing a PB-043 run

`ClaudeAuditJudge` (`src/harness/claude-audit-judge.ts`) is the model-backed
legal and calibration judge. It makes one call per conclusion through an
injected PB-045 runtime, with no tools and no retry beyond the runtime's
bounded retry of a 429/529/5xx (claude-integration.md). The reply must hold one
verdict object (a fenced or prefixed reply is accepted, as PB-049's support
reviewer accepts one); PB-041 validates it again. Any failure throws with
fixed text, so it becomes a `judge-failed` escalation and no provider text
reaches the review. After a credential failure or a budget refusal it sends
nothing further. Its name and version are the legal reviewer's identity in
every review it produces. Its requests use the runtime role `audit`, which the
runtime's permission table registers; an unregistered role would be refused
before anything is sent.

`scripts/audit-evaluation-run.mjs` runs the correction loop over every task
of a saved PB-043 run (run `pnpm build` first):

```sh
node scripts/audit-evaluation-run.mjs tmp/evaluation/sanger-run-01/<runId>            # offline fixture judge
node scripts/audit-evaluation-run.mjs tmp/evaluation/sanger-run-01/<runId> \
  --live --authorization /private/pb041-authorization.json                          # Claude judge
```

`--live` is gated like the PB-043 runner: an authorization file
`{ caseId, ceilingUsd, maxRequests, model, authorizedBy, date }` for the
run's case, and `ANTHROPIC_API_KEY` from the environment or `.env`. The
ceiling bounds a PB-014 run budget and the runtime's own caps.
`pb041-live-attempt.json` is created exclusively in the run directory before
the first call, so a run is audited live at most once, and
`pb041-live-receipt.json` records the judge's calls and the budget totals.

**The judge needs verified claims.** On a dry run, or a live run without
PB-049's support reviewer, no claim is verified, every field audits as
`insufficient` or `no-evidence`, and the judge has nothing to review (the
Sanger dry run gives 0 judged conclusions on all four tasks). Audit a
PB-043 live run made with `--support-reviewer`.

## Limitations

- PB-038 can verify only claims backed by saved documents, so lookup-stage
  evidence that PB-039 has not saved as a document is `unverifiable`, and
  such fields audit as `insufficient`.
- No model-backed conclusion rewriter ships, so the CLI runs the loop
  without one: a synthesis correction stops it `awaiting-synthesis`. With no
  proposed conclusions, the judge reviews only rule-made sufficiency
  statements, which a rewriter could not change anyway.
- Live use spends shared credits: confirm the run budget with the credit
  administrator and record the Console balance before and after.
- Reviews carry no review budget, so `budgetLimited` is always false. A
  judge over `maxConclusions` escalates the rest instead.
- The loop's tests run the Lead with a scripted runtime and PB-038 with a
  stub support reviewer; no real research has gone through a loop yet.
- Parcel identity is checked only on `parcel.apn` evidence, against the
  request's APN.
