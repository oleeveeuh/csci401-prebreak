# PB-038: research-claim verification

PB-038 is the repository's explicit verification stage — the one the README
points at when it says every stored proposal "stays a proposal until an
explicit verification stage exists". Schema validity (PB-019), extraction
provenance (PB-020/PB-023), and storage (PB-021) never prove that a research
claim is TRUE. This service is the separate layer that decides whether a
proposed factual value is supported by the evidence it cites. It reads
proposals and artifacts; it never rewrites, deletes, or upgrades either.

It is a deterministic service, not another research agent, not an evidence
store, and not an export step.

## What it reads and what it writes

Reads (through the existing verified readers, never raw file access):

| Input                                                                       | Source                                        |
| --------------------------------------------------------------------------- | --------------------------------------------- |
| Saved workspace, request, manifest                                          | `readTaskContext` (PB-010/PB-009)             |
| Stored proposals: evidence, facts, sources, packets, conflicts, assignments | `readEvidenceStore` (PB-021)                  |
| Extraction snapshot (the only place `page:N`/`line:N` text can come from)   | `readDocumentExtractionsFromContext` (PB-020) |
| OCR snapshot, exactly when OCR ran (the only place `ocr-page:N` comes from) | `readDocumentOcrFromContext` (PB-023)         |
| Optional typed values to check                                              | caller-supplied `{ evidenceId, value }[]`     |
| Optional support reviewer                                                   | caller-injected `PassageSupportReviewer`      |
| Optional saved-record reader (PB-058)                                       | caller-injected `SavedRecordReader`           |

Writes exactly one thing: the record,
`verification/claim-<sha256>.json`, content-addressed and published once
(`publishArtifactOnce`), like every other derived artifact.

```ts
import { verifyTaskClaims } from '../src/evidence/verify-claims.js';

const run = verifyTaskClaims(workspacePath, {
  taskId,
  extractionPath, // published PB-020 snapshot (required)
  ocrPath, // published PB-023 snapshot; omit exactly when OCR did not run
  typedValueMappings, // optional explicit typed values to check
  reviewer, // optional injected support reviewer (see below)
  recordReader, // optional injected saved-record reader (PB-058, see below)
  verifiedOn: '2026-11-01', // REQUIRED — never defaulted to the wall clock
});
// run.record: ClaimVerificationRecord
// run.recordRelativePath / run.recordPath / run.repeated
// run.assessments: the advisory bridge (below)
```

Anything it reads is re-proven, not trusted: a wrong `taskId`, an artifact
that fails its hash-bound read, or an OCR snapshot not produced from the
named extraction throws, exactly like the PB-022/PB-023 stages.

## Verdicts

The service returns one **internal** verdict per claim. The repository's
existing advisory contract (`VerificationAssessment`,
`verified | rejected | needs-review`) cannot say WHY a claim failed, so the
internal vocabulary is finer-grained and bridges onto the advisory one at the
boundary; the stakeholder finding-status enum is deliberately untouched.

| Internal verdict | Meaning                                                                                                                                                                                                                                                                                                    | Advisory bridge |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `verified`       | Every required support is present: identities, hash-bound retrieval, verbatim quotation, typed rules, and an explicit support review asserting the passage supports the field; or, for a saved lookup record (PB-058), the value re-derived from the hash-checked record matches.                          | `verified`      |
| `unsupported`    | The evidence was retrieved but does not carry the claim: passage not verbatim at the locator, value not inside the passage, typed mapping disagrees, or the support review found the passage insufficient.                                                                                                 | `rejected`      |
| `contradicted`   | The evidence supports an incompatible value (per the support review). Always preserved, never resolved into a winner.                                                                                                                                                                                      | `rejected`      |
| `unverifiable`   | Support could not be established: the source/locator could not be retrieved reliably, the text is a low-confidence OCR page, the claim is outside the requested scope, no support reviewer is configured, the support review call failed or was not attempted, or the claim's derivation cannot be re-run. | `needs-review`  |

A claim is never verified merely because it has a source ID, because its
value appears somewhere in a document, because it passed a schema, because
it was stored, or because an agent called its work complete.

## The unit of the record

The record's subjects are **requested catalog fields**. Each
`SubjectVerification` carries:

- every stored evidence item proposed for the field, plus packet facts that
  were never stored as evidence (checked as proposed, noted as such) — each
  with its own `CandidateVerification` (verdict + itemized `checks`);
- every stored conflict on the field, with its own verdict;
- packet-level checks (task identity, status form, value anchoring) and
  notes.

Each candidate also records its **basis** (PB-058), the kind of evidence
its verdict rests on: `document-passage` (a quoted document passage, judged
by the reviewer), `saved-record` (a hash-checked lookup record, re-derived by
the record reader), or `request` (a value the request itself supplied).

Pre-PB-038 records — evidence items citing non-document sources, packets
from any stage — parse and verify unchanged; their claims are honestly
`unverifiable` here and their sources are listed in `unresolvedSourceIds`,
unless a saved-record reader resolves them (below). Records written before
PB-058 carry no `basis`.

## Per-candidate checks, in order

Each check is a `VerificationCheck` (the existing advisory schema) with a
deterministic `checkId` (`<factId>#<suffix>`), a `method`, `passed`, and a
stated `note`. The first failure decides the candidate's verdict; later
checks do not run.

1. **Scope** (`source-consistency`): the subject is a requested field of
   this task. Failure → `unverifiable`.
2. **Source identity** (`source-consistency`): the fact's source exists in
   the store AND is exactly the cited document — the locator's embedded
   `document:<id>;sha256:<hash>` must match a manifest-confirmed entry and
   the source's citation must equal that `documentRef`. Unknown source,
   unresolvable locator, or source/citation mismatch → `unverifiable`.
3. **Locator retrieval** (`source-consistency`): the cited `page:N`,
   `line:N`, or `ocr-page:N` resolves in the hash-bound PB-020/PB-023
   snapshots. Failure → `unverifiable`.
4. **OCR confidence** (`passage-support`): text from a page PB-023 flagged
   low-confidence cannot be retrieved reliably → `unverifiable`
   (`lowConfidenceOcr: true` is recorded). The flag decides, not the text.
5. **Verbatim quotation** (`passage-support`): the fact's
   `supportingPassage` must be a verbatim quote of the text stored at the
   locator (whitespace-normalized, the same `normalizeQuoted` rule PB-035
   uses). Failure → `unsupported`.
6. **Value containment** (`passage-support`): the proposed value must appear
   INSIDE the cited passage. Appearing elsewhere in the document does not
   support the claim → `unsupported`.
7. **Derivation** (`derivation-recomputed`): `arithmetic-from-cited-inputs`
   and `computed-by-tool` derivations are not re-runnable by this service →
   `unverifiable` (a named limitation; recomputation is future work).
8. **Typed value** (`catalog-rule`): when a mapping is supplied — see the
   rules below.
9. **Support review** (`passage-support`): the semantic question goes to the
   injected reviewer. `supports` → `verified`; `contradicts` →
   `contradicted`; `insufficient` → `unsupported`; no reviewer configured →
   `unverifiable`; a review call that failed or was not attempted →
   `unverifiable`, with the failure category in the note. **Containment
   alone never verifies.**

### Support reviewer (the injected semantic boundary)

Textual checks prove that the document SAYS the value at the cited place.
They cannot prove the passage answers the FIELD (a passage listing several
districts' setbacks "contains" a zoning value without asserting it for this
parcel). That judgment is the `PassageSupportReviewer`, an injected, bounded
interface in the PB-023 engine pattern:

```ts
interface PassageSupportReviewer {
  name: string;
  version: string;
  reviewSupport(request: PassageSupportRequest): PassageSupportReview;
}
```

### Saved lookup records (PB-058)

Many site values are not quoted from a document. They are read from a
lookup record saved before the run, such as a County parcel or zoning layer
export or a FEMA flood-zone export, whose bytes are checked against the
case's source manifest. A fact citing one has a locator such as
`OBJECTID 90979` or `FLD_AR_ID 06019C_1414`, which no document resolves.

When the caller injects a `SavedRecordReader`, a candidate whose locator
resolves to no document is offered to it:

```ts
interface SavedRecordReader {
  name: string;
  version: string;
  rederive(request: SavedRecordRequest): SavedRecordDerivation;
}
```

The reader re-reads the saved record (hash-checked on every read) and
re-derives the field's value by the same rule that produced the fact:

| Reader outcome   | Checks                                                       | Verdict        |
| ---------------- | ------------------------------------------------------------ | -------------- |
| `not-mine`       | none; the candidate continues as if no reader were present   | (unchanged)    |
| `unreadable`     | `record` failed: file missing, changed bytes, or bad shape   | `unverifiable` |
| `not-derivable`  | `record` failed: no such feature, wrong parcel, split zone   | `unsupported`  |
| `derived`, same  | `record` passed, `rederived` passed                          | `verified`     |
| `derived`, other | `record` passed, `rederived` failed, naming the record value | `contradicted` |

The `record` check names the manifest entry and its SHA-256. The
`rederived` check (`derivation-recomputed`) names the attributes the value
came from. No reviewer is asked, so the record's limitations say that a
`saved-record` verdict rests on the re-derivation, and on a saved copy that
is only as current as the day it was saved. The reader's `name`/`version`
are hashed into the verification identity when one is injected.

The Sanger case's reader is `sangerSavedRecordReader` in
`src/evaluation/sanger-resolvers.ts`; it shares its value rules with the
resolvers that propose those values. Sources fetched during a run are not
saved records and are out of scope here.

PB-059 uses the same path for a use-table cell. A `standards.allowed_uses`
item has a locator such as `TABLE 2-2, page 15, column AE, row "Single-Family
Dwelling"`, which no document resolves. The Sanger reader (version 2) takes
it when the fact's source cites the saved ordinance's SHA-256: it re-hashes
the PDF and re-reads that cell from the table read by text position this run.
Each list item is its own candidate, so the record names any item that fails.

### Values the request supplied (PB-058)

A fact whose source is the request itself (`inputs/research-request.json`)
gets basis `request`. Its `request` check confirms the value is the
request's own value at the cited `subject.<key>`; if it is not, the claim is
`unsupported`. If it is, a failing `request-only` check keeps it
`unverifiable`: a supplied value is not evidence of itself.

When another, non-request candidate for the same field verified the same
value, the request candidate is set aside: it keeps its own verdict, a note
says so, and it does not set the field's verdict. If the request and the
record disagree, nothing is set aside and the field stays `unverifiable`.
The request's source is not listed in `unresolvedSourceIds`.

### What the support reviewer receives

The reviewer receives the field metadata (id, label, value kind), the
packet's question and status, the cited passage, the proposed value, the
typed value, and the OCR flag — never a runtime, tools, the filesystem, or
the network. The core service is coupled to no model provider; tests and
demos inject deterministic reviewers, and a future model-backed adapter
implements the same interface. The reviewer's `name`/`version` are hashed
into the verification identity and every verdict cites its rationale. With
no reviewer, no document passage is ever `verified` — the run's limitations
say so.

#### When a review call fails

A model-backed reviewer makes a network call, and a call can fail. A failed
call is not a judgment of the passage, so it cannot produce `verified`,
`unsupported`, or `contradicted`. A reviewer reports one by throwing an error
that carries this property:

```ts
interface SupportReviewFailure {
  category: string; // the reviewer's fixed name for what went wrong, e.g. `rate-limited`
  skipped: boolean; // true when no call was made because an earlier failure stopped the reviewer
}
// thrown as: Object.assign(error, { supportReviewFailure: { category, skipped } })
```

The service then:

- leaves that one claim `unverifiable`, with a `review` check whose note
  names the category and says the passage was not judged (a failed call) or
  that the review was not attempted (a skipped one);
- goes on to the remaining claims and still publishes the record;
- adds one sentence to the record's `limitations` giving the number of
  failed calls and of skipped claims, by category;
- returns the same counts as `reviewFailures` on the run result.

Only the category is copied into the record, and only when it is a
lower-case slug of at most 64 characters; the error's message never is. Any
other error from a reviewer is not a review failure: it propagates and the
run fails, as before. Whether to stop calling after a failure is the
reviewer's decision, not the service's (the Claude reviewer stops after a
credential failure or a budget refusal; see `docs/pb-049.md`).

A record with failed reviews has the same `verificationId` as a fully
reviewed record over the same inputs, since the identity hashes inputs and
not outcomes. The two differ in content, so they are published under
different content-addressed names, and the `limitations` tell them apart.
With no reviewer, or when every review succeeds, the record bytes are what
they were before this was added.

## Typed-value comparison rules

`typedValueMappings` are the explicit typed values a caller asks the service
to confirm (the same shape `prepareEvidenceOutput` requires). Rules:

- The mapping must target evidence of the subject field.
- The `value.kind` must equal the catalog field's `valueKind`; a mismatch →
  failed check → `unsupported`.
- `text` must appear in the cited passage; `number` must appear as its plain
  decimal form (`25` matches `25 feet`); `date` must appear in ISO form.
  Anything else → `unsupported`.
- `boolean`, `list`, `range`, and `location` have no deterministic text
  form: the check passes only under an explicit support review, never on
  containment; without a reviewer → `unverifiable`.

There is no string-to-typed-value guessing anywhere; the sponsor's Q2
provisional value shapes are honored exactly.

## Packet-level checks

- **Task identity** (`source-consistency`): the packet must echo a
  registered assignment exactly (key-order-insensitive). Failure →
  `unverifiable`. The store enforces this on write; verification re-proves
  it on read.
- **Single proposal** (`source-consistency`): more than one packet proposing
  for one field is an ambiguity verification refuses to paper over →
  `unverifiable`.
- **Status form** (`catalog-rule`): each status must carry its required
  support, re-checked independently of packet validation — `not-found` names
  what was searched and admits the limit; `unavailable` names the holding
  source and the reason; `not-applicable` rests on sources or explained
  facts; `requires-document` says which document would answer. Missing form
  → `unsupported` (the record cannot stand as stated).
- **Negative substantive limit** (`passage-support`): `not-found`,
  `unavailable`, `not-applicable`, `requires-document`, and `not-researched`
  are NEVER verified as claims — supplied records cannot prove a negative
  about the world, and reading holding sources is PB-039's job. Their
  subjects stay `unverifiable` even when every form check passes.
- **Value anchor** (`catalog-rule`): an `evidenced`/`derived` packet's value
  must restate one of its own proposed facts (else `unsupported`); the
  subject's verdict then follows THAT fact's verification outcome — never
  ahead of it, never upgraded by anchoring alone.

The subject verdict is the **worst** outcome among its candidates, its
conflicts, and its packet's anchored facts (severity: `verified` <
`unverifiable` < `unsupported` < `contradicted`), so one bad claim on a
field can never be papered over by a verified sibling.

## Conflicts

Each conflict record is verified independently: it is `verified` only when
every cited candidate verified on its own AND their values genuinely differ
(then the record says "the conflict is preserved, not resolved"); candidates
that verify to the same value make the record `unsupported` (the recorded
disagreement is not real); otherwise it is `unverifiable`. Contradictions
are always preserved: one candidate's verdict never deletes, overwrites,
downgrades, or resolves another's.

## Provenance and hash checks

- Every locator's embedded document SHA-256 must match the saved manifest's
  confirmed bytes (`document:<id>;sha256:<hash>;page|line|ocr-page:<n>`, the
  PB-035 locator grammar).
- The extraction and OCR snapshots are re-read through their hash-bound
  readers, so any tamper, swap, or task mismatch fails the run loudly.
- The record carries `stateSha256` — the hash of the canonical PB-021 state
  it verified — so a record is bound to exactly the proposals it judged.

## Deterministic identity

`verificationId` is `claim-verify-<16 hex>` derived only from: task, store
state hash, extraction path, OCR path, sorted typed mappings, reviewer
identity, and `verifiedOn` (a required caller date — the PB-024 rule). The
artifact path is the SHA-256 of the record bytes themselves. Wall-clock
duration, token usage, and cost appear nowhere in a record. Consequences:

- Repeated verification of unchanged inputs reproduces the same bytes, the
  same ID, and the same path — the publication is a no-op (`repeated: true`),
  never a duplicate artifact.
- New evidence, a different reviewer, or a different run date produces a new
  record published beside the old one; history is never overwritten.
- Two runs that differ only in the reviewer still compare: same claims,
  different judgment, different identity.

## Boundaries

| Stage           | Boundary                                                                                                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PB-021          | Verification only READS the store. It never calls `appendEvidence`, never rewrites transactions, never upgrades evidence confidence, and leaves conflicts stored. `stateSha256` binds each record to the exact state it judged.                                                                        |
| PB-019          | Export stays an explicit `prepareEvidenceOutput` decision. Verification writes nothing under `output/` and consumes nothing from it. Preparation without verification is exactly what the PB-021 docs warned: "schema validation is not independent factual verification."                             |
| PB-035 / PB-037 | Valid PB-035 packets (and PB-037 scout sources, through the PB-021 handoff) enter the service as ordinary stored proposals. Scout-proposed sources carry no claims to verify; they are listed in `unresolvedSourceIds` for the next stage.                                                             |
| PB-039          | Source retrieval and authority validation OUTSIDE the saved manifest and the saved lookup records — live agency queries, commercial lookups, scout URLs — belong to PB-039. Claims citing such sources are `unverifiable` here, never invented into findings, and the sources are named in the record. |
| PB-048          | Verification records are verdicts, not adopted facts. Output compilation (PB-048) is a future consumer that should treat `verified` as the only claim worth carrying into a dossier patch, with the record as its provenance.                                                                          |

The advisory bridge (`assessmentForSubject`) also emits one existing-shape
`VerificationAssessment` per packet-backed subject, so the Workspace Lead can
consume PB-038 output through the contract it already reads.

## Known limitations

- **No support reviewer ships with the repository.** Until a reviewer is
  injected (a future model-backed adapter), every claim verifies to at most
  `unverifiable`: retrieval, quotation, typed, and form checks run, but
  support is never asserted.
- **Contradiction needs a reviewer.** The deterministic layer sees only
  containment; "the passage supports an incompatible value" is a reviewer
  judgment. A fact whose value appears in a passage that asserts something
  else comes back `unverifiable` without a reviewer and `contradicted` only
  under one.
- **Derivations are not recomputed.** `arithmetic-from-cited-inputs` and
  `computed-by-tool` claims are `unverifiable` with a named limitation;
  `derivation-recomputed` is reserved for that future work.
- **Absence is never verified.** Negative statuses keep their substantive
  `unverifiable` verdict even with perfect form: the pipeline cannot prove
  that the world lacks something the supplied records lack.
- **Per-field single packet.** Two packets proposing for one field make the
  whole subject `unverifiable` until the ambiguity is resolved; verification
  does not choose.
- **Number matching is textual.** A typed number matches only its plain
  decimal form in the passage ("twenty-five" or "25.0 ft" will not match
  `25`); without a match it is `unsupported`, conservatively.
- **Hashes detect corruption, not a hostile rewrite of the entire workspace**
  — the same boundary the evidence store documents; controlled workspace
  ownership and OS isolation remain required.

## Where things live

- Contracts: `src/schemas/verification.ts` (`ClaimVerdict`,
  `ClaimVerificationRecord`, validation, advisory bridge).
- Service: `src/evidence/verify-claims.ts` (pure verifier + `verifyTaskClaims`).
- Tests: `tests/evidence/verify-claims.test.ts` (service),
  `tests/schemas/verification-records.test.ts` (contracts).
- Demonstration: `pnpm claim-verification:example` (after `pnpm build`).
