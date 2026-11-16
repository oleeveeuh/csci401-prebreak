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
provisional boundary — the future PB-041 audit verdicts. It never performs
canonical dossier assembly, publication, project storage, or task-queue
management; those stay outside the research engine.

## Status: the release gate is honest, and PB-041 is not integrated

**The production path stops at the PB-041 review gate whenever no review
reader is injected — and that is still the default.** PB-041 phase 1 (the
audited review records) has landed, and PB-049 part B adds the real reader
over its published records
(`src/orchestration/review-bundle-reader.ts`; see
[docs/pb-049.md](pb-049.md) for the adapter, its phase-1 policy gaps, and
the integration fixtures). With the adapter explicitly injected at the call
site, release succeeds only on a bundle built from real, hash-bound
records whose verdicts pass. Without an injected reader, every release
assembles and validates as far as safely possible, preserves the candidate
snapshot immutably, and returns a structured `review-unavailable`
rejection.

Nothing is simulated: the repository ships no default review reader, no
seeded verdicts, and no fixture provider in `src/`. Review bundles exist
only through the explicitly injected adapter, in tests, and in the
demonstration.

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

### After PB-041 lands — the exact follow-up

**Status: done, as of PB-049 part B.** The adapter is
`EntitlementReviewBundleReader`
(`src/orchestration/review-bundle-reader.ts`); it is injected at call sites
that build release options, never shipped as a default; and the
integration fixtures over real PB-041 records live in
`tests/fixtures/pb-041/` (byte-compared against the same pipeline in
`tests/orchestration/review-bundle-reader.test.ts`). The original steps
are kept below as the record of the contract.

The integration marker in `verified-release.ts` documents this; it is
small by design:

1. Implement `ReviewBundleReader` as a real adapter over PB-041's published
   artifacts (audit, evidence-verifier review, legal-judge review,
   correction-loop state), reading them through their hash-bound readers and
   mapping them into `ReleaseReviewBundle`. If PB-041's final schema renamed
   anything, only this mapping changes.
2. Inject the adapter at the call site(s) that build release options. No
   default reader ships here, and none may.
3. Add integration fixtures over real PB-041 records and rerun the complete
   release-gate suite (`tests/orchestration/verified-release.test.ts`,
   `tests/schemas/release-review.test.ts`) and `pnpm verified-release:example`.

Everything else — gates, ordering, preservation, determinism — is already
final and needs no change.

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

- The production release path stops at gate 7 until PB-041 lands (see the
  status note above).
- `derived` findings cannot release until PB-038 recomputes derivations;
  until then they fail the claim gate by design.
- `bundleId` binds the verdicts and references, not the underlying audit
  findings' content — that binding is the real adapter's job over PB-041's
  hash-bound records, and the referenced artifacts' bytes are re-checked at
  release time.
- The leak scan covers the workspace path in both caller and real-path
  spellings; it cannot catch a paraphrased location reference in prose.
- Hashes detect corruption, not a hostile rewrite of the entire workspace —
  the same boundary every stage documents.
