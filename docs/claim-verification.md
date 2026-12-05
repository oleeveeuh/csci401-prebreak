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
| Optional derivation re-deriver (PB-057)                                     | caller-injected `DerivationRederiver`         |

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
  rederiver, // optional injected derivation re-deriver (PB-057, see below)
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

| Internal verdict | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                  | Advisory bridge |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `verified`       | Every required support is present: identities, hash-bound retrieval, verbatim quotation, typed rules, and an explicit support review asserting the passage supports the field; or, for a saved lookup record (PB-058), the value re-derived from the hash-checked record matches; or, for a value computed in code (PB-057), its rule re-run from confirmed inputs gives the same value.                                                 | `verified`      |
| `unsupported`    | The evidence was retrieved but does not carry the claim: passage not verbatim at the locator, value not inside the passage, typed mapping disagrees, or the support review found the passage insufficient.                                                                                                                                                                                                                               | `rejected`      |
| `contradicted`   | The evidence supports an incompatible value (per the support review), or a re-run derivation gives a different value. Always preserved, never resolved into a winner.                                                                                                                                                                                                                                                                    | `rejected`      |
| `unverifiable`   | Support could not be established: the source/locator could not be retrieved reliably, the text is a low-confidence OCR page, the claim is outside the requested scope, no support reviewer is configured, the support review call failed or was not attempted, the claim's derivation cannot be re-run or its inputs confirmed, or (PB-057) the candidate is a quotation that claims no value, or the field has no claimed value at all. | `needs-review`  |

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
the record reader), `request` (a value the request itself supplied), or
`derivation` (PB-057: a value computed in code, judged by re-running its
rule).

### Three kinds of document candidate (PB-057)

Evidence that cites a document comes in three kinds, told apart by the
fact's `derivation`:

| Kind      | `derivation`                                         | Its `value`                                                        | How it is judged                                            |
| --------- | ---------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------- |
| Quotation | `direct-source-quotation`                            | the whole quoted passage (`value` equals `supportingPassage`)      | a claim only when a typed value is mapped to it (see below) |
| Value     | `source-extracted-value`                             | a short value read from the passage, e.g. `Exclusive Agricultural` | deterministic checks, then the support review               |
| Computed  | `arithmetic-from-cited-inputs` or `computed-by-tool` | a value code computed, e.g. `0.05 du/acre`                         | as a derivation, by an injected re-deriver; never verbatim  |

**A quotation that claims no value is not a claim.** A quotation whose
`value` is its whole passage, with no typed value mapped to it, states no
value for the field. (A fact with the quotation derivation whose value is a
shorter span of its passage, as a document researcher may propose, claims
that span: it is a value claim and is reviewed as before.) It still runs the
scope, source, locator, OCR, verbatim, and containment checks, and they are
recorded. If they all pass, it gets a failing `claim` check that says so,
the verdict `unverifiable`, and `claimsValue: false`; it is **not sent to the
reviewer**, and it does not set the field's verdict (a subject note names
it). If a deterministic check fails, for example the passage is not a
verbatim quote, the quotation keeps that check's verdict and counts as
before: nothing gets a better verdict by being broken. A quotation that does
have a typed value mapped to it, such as an adopted synthesis reading
(PB-032/PB-033), is a claim and is checked and reviewed with that typed
value, unchanged.

**A field with no claim.** When every candidate for a field is such a
quotation (whole passage, no typed value), and no packet carries a value for it (`evidenced` or
`derived` with a `value`), the subject gets a failing `no-claim` check
(`catalog-rule`) and the verdict `unverifiable`: "no value is claimed for
`<field>`: N quotations were checked for source and wording only". No review
call is made for it.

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
5. **Derivation** (`derivation-recomputed`, PB-057): an
   `arithmetic-from-cited-inputs` or `computed-by-tool` value is judged here
   and goes no further: its passage states the arithmetic and is not a
   quotation, so the verbatim check does not apply. See
   [Computed values](#computed-values-pb-057).
6. **Verbatim quotation** (`passage-support`): the fact's
   `supportingPassage` must be a verbatim quote of the text stored at the
   locator (whitespace-normalized, the same `normalizeQuoted` rule PB-035
   uses). Failure → `unsupported`.
7. **Value containment** (`passage-support`): the proposed value must appear
   INSIDE the cited passage. Appearing elsewhere in the document does not
   support the claim → `unsupported`.
8. **Claim** (`catalog-rule`, PB-057): a whole-passage quotation with no typed value stops
   here, `unverifiable`, marked `claimsValue: false`, and is set aside from
   the field's verdict (see above). It is never reviewed.
9. **Typed value** (`catalog-rule`): when a mapping is supplied — see the
   rules below.
10. **Support review** (`passage-support`): the semantic question goes to the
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

### Computed values (PB-057)

A value computed in code, such as the `standards.max_density` that PB-033's
`ingestDeterministicDensity` writes ("0.05 du/acre", from Table 2-3's
"1 DU/based on zone designation number" and zone AE20), is judged as a
derivation. When the caller injects a `DerivationRederiver`, the candidate
is offered to it:

```ts
interface DerivationRederiver {
  name: string;
  version: string;
  recompute(request: DerivationRequest): DerivationRecomputation;
}
// DerivationRequest: { fieldId, fact, evidence } — the task's stored evidence, read-only
```

| Re-deriver outcome   | `derivation` check                                                  | Verdict        |
| -------------------- | ------------------------------------------------------------------- | -------------- |
| none, or `not-mine`  | failed: "not re-runnable by this service"                           | `unverifiable` |
| `inputs-unconfirmed` | failed: names the input that stored evidence does not confirm       | `unverifiable` |
| `recomputed`, same   | passed: names the rule and the stored evidence its inputs came from | `verified`     |
| `recomputed`, other  | failed: names the value the rule gives                              | `contradicted` |

A computed candidate has basis `derivation`. Its source and locator are
still checked; the verbatim and containment checks are not run, so it is
never `unsupported` for not being a quotation. No reviewer is asked; the
record's limitations name the re-deriver, and its `name`/`version` are
hashed into the verification identity when one is injected. This module
imports nothing about any rule: the re-deriver is injected.

The evaluation runner injects `deterministicDensityRederiver()` from
`src/orchestration/standards-stage.ts`. It runs `densityFromQuotation`, the
same function `ingestDeterministicDensity` uses, and confirms both inputs
from stored evidence: the one stored `standards.max_density` quotation, which
the computed fact must name and cite (same source and page), and the one
stored `land_use.base_zoning_code` value. No stored zone code, two different
ones, or no single quotation → `inputs-unconfirmed`. It never falls back to
a case's configured zoning district.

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
packet's question and status, the cited passage, the proposed value, and
the typed value when one is mapped — never a runtime, tools, the filesystem,
or the network. A `typedValue` of `null` means `proposedValue` itself is the
claim; a quotation that claims no value never reaches the reviewer
(PB-057). The Claude reviewer states the claim explicitly as `claimedValue`
(see `docs/pb-049.md`). The core service is coupled to no model provider; tests and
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
- `text` must appear in the cited passage as a whole token; `number` must
  appear as one of the passage's own numbers, read with thousands
  separators (`25` matches `25 feet`, `10000` matches `10,000`, and `1`
  does not match `10`, `1.5`, or `R-1`); `date` must appear in ISO form, as
  a whole token. Anything else → `unsupported`.
- `boolean`, `list`, `range`, and `location` have no deterministic text
  form: the check passes only under an explicit support review, never on
  containment; without a reviewer → `unverifiable`.

**Whole-token matching** (`src/evidence/value-match.ts`). Every
containment test the verifier makes — a fact's value inside its passage, a
typed value inside a passage or re-derived record, a packet value or list
item inside a fact's value — requires the value to stand as its own token:
the characters on either side may not continue it (a letter or digit, or a
`-`, `.`, `,`, or `/` joining it to one). A plain substring test let `1`
verify against a record reading `10`, `R-1` against `R-10`, and a list item
`R` against `PR overlay`.

There is no string-to-typed-value guessing anywhere; the sponsor's Q2
provisional value shapes are honored exactly.

## Packet-level checks

- **Task identity** (`source-consistency`): the packet must echo a
  registered assignment exactly (key-order-insensitive). Failure →
  `unverifiable`. The store enforces this on write; verification re-proves
  it on read.
- **Single proposal** (`source-consistency`): more than one packet proposing
  for one field is an ambiguity verification refuses to paper over →
  `unverifiable`. The one exception is a packet the caller names in
  `supersededPacketIds`: one a later attempt at the same field replaced (a
  Lead retry or audit correction). It is set aside with the evidence for
  its facts, a subject note says so, and the record lists it; a field's
  last remaining packet is never set aside. The list is part of the
  verification identity.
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
  must restate one of its own proposed facts, as a whole token (else
  `unsupported`); for a `list` field whose JSON value no one fact carries,
  each item must be carried by its own counted fact instead; the
  subject's verdict then follows THAT fact's verification outcome — never
  ahead of it, never upgraded by anchoring alone. Quotations set aside as
  claiming no value are not anchors (PB-057): when a packet value is carried
  only by them, the check fails with `unverifiable`, so such a value is never
  `verified`.

The subject verdict is the **worst** outcome among its counted candidates,
its conflicts, and its packet's anchored facts (severity: `verified` <
`unverifiable` < `unsupported` < `contradicted`), so one bad claim on a
field can never be papered over by a verified sibling. Two kinds of
candidate are not counted and keep their own verdicts: a request value that
another candidate verified (PB-058), and a quotation that claims no value
(PB-057). The record validator applies the same rule (`setAsideCandidates`).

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
identity, the saved-record reader and re-deriver identities when injected,
and `verifiedOn` (a required caller date — the PB-024 rule). The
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
- **Derivations are recomputed only by an injected re-deriver.** Without
  one, or for a rule it does not know, `arithmetic-from-cited-inputs` and
  `computed-by-tool` claims are `unverifiable` with a named limitation. The
  only re-deriver in the repository is PB-033's density rule. It confirms
  that its inputs are stored; it does not wait on their own verdicts (the
  zone code and the quotation are verified as their own candidates).
- **An untyped quotation is not reviewed.** A field answered only by
  quotations, with no typed reading, stays `unverifiable` however clearly a
  quotation states the answer; a typed reading (PB-032/PB-033) is what makes
  it a claim.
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
  `tests/evidence/review-verdicts.test.ts` (PB-057 rules and the density
  re-deriver), `tests/evaluation/review-verdicts.test.ts` (the Sanger site
  task under a counting reviewer), `tests/schemas/verification-records.test.ts`
  (contracts).
- Demonstration: `pnpm claim-verification:example` (after `pnpm build`).
