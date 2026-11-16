# PB-042: assemble, validate, and release the verified response

PB-042 is the engine's final release boundary. One entry point turns an
eligible [PB-021 evidence state](evidence-store.md) into a
comparison-ready [PB-019 response](research-result-export.md), and returns
that response **only after every release gate passes**. Anything else
returns a structured rejection that names the failed gate and preserves
every record.

It is an orchestration stage, not a new verification framework: it re-uses
PB-019's deterministic assembly, PB-021's hash-bound store reads, PB-040's
completion rules, PB-038's verification verdicts, and — through one
provisional boundary — the PB-041 audit verdicts. It never performs
canonical dossier assembly, publication, project storage, or task-queue
management; those stay outside the research engine.

## Status: the release gate is honest, and PB-041 is integrated by injection

PB-041 phase 2 provides the real reader, `createReviewBundleReader`
(`src/orchestration/review-bundle-reader.ts`). It maps a published PB-041
correction-loop record, with its audit and two reviews, into a
`release-review-bundle-1` ([mapping](entitlement-audit.md#phase-2-the-reader-for-pb-042s-release-gate)).
A caller that runs the loop and injects that reader releases from real
review records:

```ts
const loop = await runCorrectionLoop(workspacePath, taskId, { verificationPath, decidedOn, judge });
releaseVerifiedResponse(workspacePath, {
  taskId,
  prepared,
  verificationPath,
  reviewReader: createReviewBundleReader(workspacePath, { loopPath: loop.relativePath }),
});
```

The default is still no reader: a release without one assembles and
validates as far as safely possible, preserves the candidate snapshot
immutably, and returns a structured `review-unavailable` rejection.
Nothing is simulated: the repository ships no default reader and no seeded
verdicts in `src/`. Hand-built review bundles exist only in tests and the
demonstration, injected explicitly.

The judge is still the offline fixture, so no release has yet been judged
by a model (PB-041's model-backed judge needs an approved budget).

## API

`src/orchestration/verified-release.ts`:

```ts
releaseVerifiedResponse(workspacePath, {
  taskId,            // must match the saved request
  prepared,          // the caller's explicit findings (PreparedResults shape)
  verificationPath,  // the published PB-038 record, verification/claim-<sha256>.json
  reviewReader,      // optional injected PB-041 boundary (see below)
}) -> VerifiedReleaseOutcome
```

The outcome is a discriminated union:

- `{ status: 'released', taskId, response, snapshot, responseSha256, verification,
 reviewBundle, evidenceStateSha256, repeated }` — `response` is PB-019's
  public output (exactly `summary`, `dossierPatches`, `attemptedFieldIds`,
  `remainingFieldIds`, `supportingPaths`); `snapshot` names the immutable
  `research-result-2` artifact; the remaining members name the records each
  gate checked.
- `{ status: 'rejected', gate, code, message, issues, candidate,
 reviewOutcome }` — `gate` names the one failed gate (see the sequence
  below), `code` is stable (`review-unavailable`, `coverage-incomplete`,
  `claims-not-verified`, …), `issues` lists affected fields or references,
  `candidate` is the preserved snapshot when one was published, and
  `reviewOutcome` carries the review details when the review gate rejected.

Expected gate failures are returned, never thrown. The caller decides what
a rejection means; PB-042 has already preserved everything.

Schemas: `src/schemas/release-review.ts` (the provisional review-bundle
contract and its validation), re-exported from `src/schemas/index.ts`.

## The release-gate sequence

Each gate is distinguishable, and a rejection names exactly one:

| #   | Gate                    | What it checks                                                                                                                                                                                                                                                                        |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `workspace-context`     | Re-reads the PB-010 workspace, saved request, manifest, PB-011 coverage, and the PB-021 transaction chain through the verified readers. Missing, mismatched, changed, or internally inconsistent artifacts fail here. Caller-supplied summaries of persisted state are never trusted. |
| 2   | `release-eligibility`   | PB-040's `checkFieldCoverage`: every requested field is honestly completed or remaining; attempted/remaining are disjoint subsets of the original request; no unrequested finding enters through a patch.                                                                             |
| 3   | `contract-validation`   | Assembly through PB-019's `buildResearchResult`: task/catalog/coverage identity, finding/coverage agreement, the finalized output rules (ADR 0001), citations, duplicates, value kinds.                                                                                               |
| 4   | `response-invariants`   | PB-042's own checks: every cited source resolves to the store's export registry; value findings rest on stored evidence; list coverage is exact; supporting paths are safe, task-scoped, and never internal state; no workspace path leaks into any exported string.                  |
| 5   | `claim-verification`    | The PB-038 record is read hash-bound, bound to this task and evidence state (a stale record — evidence changed after verification — fails closed), and its verdicts support the candidate (policy below).                                                                             |
| 6   | `candidate-publication` | PB-019's `saveResearchResult` publishes the immutable candidate snapshot. Identical inputs reproduce identical bytes at the same path; earlier exports are never overwritten.                                                                                                         |
| 7   | `review-gate`           | The PB-041 boundary: an injected `ReviewBundleReader` supplies the audit verdicts, or the release stops with `review-unavailable`.                                                                                                                                                    |

Only after gate 7 passes is the response released.

### The claim-eligibility policy (gate 5, in detail)

PB-038's documented export rule is applied, not re-invented — `verified` is
the only claim worth carrying into a dossier patch:

- `evidenced`, `derived`, and `conflicting` findings (value claims) require
  their PB-038 subject verdict to be `verified`, and may not cite sources in
  the record's `unresolvedSourceIds` (retrieval is PB-039's job).
- Honest limitation statuses (`not-found`, `unavailable`, `not-applicable`,
  `requires-document`) are **never verifiable by design** — supplied records
  cannot prove a negative. They release only when their recorded support
  form held (never `unsupported` or `contradicted`); whether the limitation
  is honest is the review gate's question.
- Two documented consequences of PB-038's own limitations follow from this
  policy, deliberately and fail-closed: a `derived` finding cannot release
  until PB-038 can re-run derivations, and a conflict releases only as a
  preserved conflict whose every side verified.

## Candidate assembly vs verified release

- **Candidate assembly** (gates 1–6) proves the response is contract-valid,
  in-scope, path-safe, and consistent with the verification record, and
  stores it immutably. A candidate is _not_ a verified response.
- **Verified release** (gate 7) additionally requires the audit boundary's
  verdicts. The returned `status: 'released'` is the only signal that a
  response cleared every gate, and the release never marks coverage,
  advances state, or alters evidence — those belong to other stages.

## Failure and resume behavior

On rejection, PB-042 deletes, rewrites, and replaces nothing:

- the PB-010 workspace and PB-011 coverage are untouched (completion stays
  final; PB-040's `finalizeFieldCoverage` is the caller's run-end step);
- PB-021 evidence and its transaction chain are untouched;
- the PB-038 verification record and every prior PB-019 export remain
  readable;
- a published candidate snapshot stays in `output/` and re-reads through
  `readResearchResult`; a repeat run republishes identical bytes at the
  same path instead of a duplicate;
- the rejection carries the failed gate, a stable code, per-field issues,
  and (for the review gate) the exact review outcome — enough for PB-041's
  correction loop or another focused stage to resume without rerunning
  unrelated research.

## The provisional PB-041 integration contract

PB-041 is consumed through one injected interface, `ReviewBundleReader`
(`src/orchestration/verified-release.ts`), returning a
`ReleaseReviewBundle` (`src/schemas/release-review.ts`,
`release-review-bundle-1`). The bundle carries: task and request identity
(`requestSha256`), evidence-snapshot identity (`evidenceStateSha256`), the
PB-038 verification identity and hash, the candidate's output hash (when
the audit judged a prepared response), the evidence-verifier and
legal/calibration-judge verdicts (`pass` / `redo` / `escalate`, plus
`budgetLimited`), the correction-loop outcome (`complete` / `open` /
`budget-limited` / `not-required`), remaining limitations, escalation
status, and immutable artifact references (path + sha256) for everything
the verdicts rest on. The vocabulary deliberately mirrors PB-041 phase 1's
established records.

Fail-closed properties the contract enforces:

- every identity field is required and hash-bound; path-embedded hashes must
  equal recorded content hashes, and the release re-checks the referenced
  files' bytes before trusting the verdicts;
- a bundle for another task, request, evidence state, verification record,
  or candidate is a `review-mismatched` rejection;
- `escalation.pending` must be exactly the reviewers' escalate verdicts;
- a budget-limited review or correction loop is never a pass and is reported
  as its own outcome;
- the bundle identity (`bundleId`) is a deterministic function of every
  decision input — a producer cannot assert an unrelated id;
- release requires both reviewers `pass` (not budget-limited) and the
  correction loop `complete` or `not-required`.

The release stage re-validates the bundle contract itself on every run, so
even a faulty reader cannot wave an invalid bundle through; malformed
bundles are `review-malformed` rejections.

### The PB-041 integration

The follow-up this section used to list is done:

1. The adapter is `createReviewBundleReader`, over the audit, both reviews,
   and the `correction-loop-1` record, each read through its hash-bound
   reader. No PB-041 name needed renaming; the bundle schema is unchanged.
2. The only call site that builds release options is the demonstration,
   which now releases through the real reader (step 8). No default reader
   ships in `verified-release.ts`.
3. Integration tests over real PB-041 records are in
   `tests/orchestration/review-bundle-reader.test.ts`; the release-gate
   suites and `pnpm verified-release:example` pass unchanged.

The gates, ordering, preservation, and determinism did not change.

## Security and trust boundaries

Research content, citations, documents, model output, and review records
are untrusted data. Every persisted artifact is validated at the parent
boundary through the verified readers; source content never changes tools,
permissions, scope, requested fields, or release rules (scope always comes
from the saved request); supporting paths cannot leave the workspace;
nothing an agent, specialist, scout, verifier, or judge says can mutate
PB-021 or PB-019 state through PB-042 (its only write is PB-019's own
snapshot publication); and schema validity is kept separate from truth —
gate 3 never implies gate 5, and neither implies gate 7.

## Demonstration and tests

```sh
pnpm build
pnpm verified-release:example   # credential-free end-to-end demonstration
pnpm test                       # includes the release-gate suites
```

The demonstration runs the full chain on fictional fixture documents, stops
honestly at the unavailable review gate with the candidate preserved,
releases only with an explicitly injected fixture bundle, shows repeat-safe
identical runs, and proves a rejected release preserves every record.

Tests: `tests/schemas/release-review.test.ts` (the bundle contract) and
`tests/orchestration/verified-release.test.ts` (context/eligibility,
contract/invariant, claim-verification, review-gate, and
preservation/determinism suites, kept distinct on purpose).

## Scope and non-goals

PB-042 does **not**: decide findings (the caller prepares them explicitly,
through the established decideFindings → prepareEvidenceOutput path);
verify claims (PB-038); audit or judge them (PB-041); retrieve external
sources (PB-039); assemble Prebreak's canonical dossier, publish, store
projects, or manage task queues. The response is the engine's product; the
dossier remains Prebreak's.

## Known limitations

- Without an injected reader, release stops at gate 7 (see the status note
  above).
- `derived` findings cannot release until PB-038 recomputes derivations;
  until then they fail the claim gate by design.
- `bundleId` binds the verdicts and references, not the underlying audit
  findings' content — that binding is the reader's job
  (`createReviewBundleReader` reads PB-041's hash-bound records), and the referenced artifacts' bytes are re-checked at
  release time.
- The leak scan covers the workspace path in both caller and real-path
  spellings; it cannot catch a paraphrased location reference in prose.
- Hashes detect corruption, not a hostile rewrite of the entire workspace —
  the same boundary every stage documents.
