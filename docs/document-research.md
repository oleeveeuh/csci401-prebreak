# PB-035: the Documents and Title Research Agent

PB-035 is the first real specialist inside the Workspace Lead's delegation
model: a bounded agent that **interprets supported customer documents** —
title records, plans, studies, [PB-020 extraction](document-extraction.md)
segments, and [PB-023 OCR](document-ocr.md) pages — for specific requested
field IDs and returns typed, validated Research Packets as **proposals**.

It adds no extractor, no OCR engine, no evidence store, no workspace format,
and no agent framework. Everything reuses what is already merged:

| Dependency | What PB-035 reuses                                                                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| PB-009/010 | The saved manifest and `stakeholder-research-1` workspace, revalidated on entry by `readTaskContext`.                                                |
| PB-015     | A new concrete role `document-researcher` (category `specialist`) whose allowlist is exactly `['read']`; the same fail-closed gate on both runtimes. |
| PB-016/017 | Delegation through `launchSpecialist` as the Workspace Lead role, depth exactly 1, child-role gates, refused child-spawned agents.                   |
| PB-022     | The published dispatch receipt, re-verified by `readDocumentDispatch`; **the agent is not launched without a `dispatched` decision**.                |
| PB-020/023 | The extraction and OCR snapshots, re-verified by their hash-bound readers; the only places quotations may come from.                                 |
| PB-021     | `appendEvidence` for persistence — an explicit caller step, never performed by the agent or the runner.                                              |
| PB-024     | The established pattern: deterministic stage → published hash-bound artifact → proposals batch the caller stores explicitly.                         |

## API

```ts
import { runDocumentResearch } from '../src/orchestration/document-research.js';

const run = await runDocumentResearch(workspacePath, runtime, {
  taskId,
  fieldIds: ['parcel.apn', 'parcel.situs_address'], // ⊆ the request's requestedFieldIds
  dispatchPath,        // published PB-022 receipt
  extractionPath,      // published PB-020 snapshot
  ocrPath,             // published PB-023 snapshot; omit exactly when OCR did not run
  retrievedOn: '2026-10-25', // REQUIRED — never defaulted to the wall clock
  now?: () => Date,    // optional deterministic clock (defaults to retrievedOn)
  limits?,             // BudgetLimits; PB-014 defaults otherwise
});
```

The workspace, task identity, and every named artifact are revalidated through
the existing verified readers; a mismatch throws, exactly like the PB-022/023
stages. Everything the agent or the documents do comes back as a structured
`DocumentResearchRun`:

| `status`                | Meaning                                                                                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-confirmed-document` | Dispatch confirms no supplied document as present, readable, and eligible. **No specialist is launched**; the unconfirmed documents are listed with PB-009's own status and reason.                                                 |
| `completed`             | The reply passed every check. Carries the validated `result`, the `assignment`, the published artifact path (`repeated` flag), a PB-021-ready `proposals` batch, measured `usage`, `budgetExhaustedBy`, and `unconfirmedDocuments`. |
| `delegation-failed`     | The specialist could not be launched, failed, or broke a delegation rule (PB-017). Nothing is published or adopted.                                                                                                                 |
| `rejected`              | The reply is not a schema-valid result, fails a provenance check, or names another assignment. Carries the exact issues. Nothing is published or adopted.                                                                           |

## Assignment contract

The assignment (`document-research-assignment-1`,
[src/schemas/document-research.ts](../src/schemas/document-research.ts)) is
built **only from verified metadata** — the dispatch receipt's work items and
the saved request — never from document content:

- `fieldIds`: the requested catalog fields this run may research (caller-
  supplied, bounded by the saved request; duplicates collapsed).
- `documents`: exactly the dispatched documents — ID, display name, original
  and canonical paths, verified format, size, and SHA-256. Documents dispatch
  refused (missing, unreadable, outside-root, unsupported, corrupt, encrypted,
  empty) are **never** in the assignment; they are reported separately.
- `artifacts`: the hash-bound paths the specialist reads with its `read` tool.
- `jurisdictions`, `retrievedOn`, `createdAt`.

The assignment is hashed (`assignmentSha256`), and the task letter states it;
the reply must name the same hash. Task, packet, and source **identities are
deterministic** (hash-derived IDs), so an identical run reproduces identical
artifacts and store records instead of accumulating duplicates.

## Tools and permissions

The `document-researcher` role holds **exactly `read`** — the one tool it
needs to read its assignment's artifacts inside the workspace sandbox:

- No write tools of any kind: the agent cannot write packets, evidence, or
  output. `write_research_packet` and every canonical/export write are denied
  at `callTool` and at delegation (`authorizeDelegation` re-checks that the
  offered allowlist narrows the role policy).
- No delegation tools; the PB-017 guard refuses a launch that offers one, and
  a child that spawned agents anyway has its result refused whole
  (`child-agent`), so the agent cannot launch another agent.
- No web tools: supplied documents are the entire evidence universe.

Persistence flows one way: `runDocumentResearch` publishes the validated
result under `research/document-research/research-<sha256>.json` (content-
addressed, repeat-safe), and the **caller** appends `run.proposals` through
`appendEvidence`. PB-019 preparation stays an explicit
`prepareEvidenceOutput` decision.

## Provenance rules

Every proposed fact must survive cross-validation against a locator index
built from the reused artifacts:

- **Every source IS an assigned document.** Sources must embed the canonical
  record (source ID, citation `document:<id>;sha256:<hash>`, publisher,
  `primary-document`, the assignment's `retrievedOn`) exactly; an invented
  source is rejected.
- **Every fact quotes an exact artifact locator:**
  `document:<id>;sha256:<hash>;page:<n>` (PDF), `…;line:<n>` (text), or
  `…;ocr-page:<n>` (OCR). The locator must resolve in the verified extraction
  or OCR snapshot for that document and hash.
- **Passages are verbatim.** The supporting passage must be a quote of the
  text stored at that locator (whitespace-normalized, because PDF text order
  is not visual layout), and the fact value must be quoted from the passage.
- **Extracted text and interpretation stay separate.** Facts are
  `document-extract` claims with quotation derivations; a fact's `value` must
  be quoted from the fact's own supporting passage, and a packet's resolved
  `value` must be one of its own quoted fact values.
- **Conflicts stay conflicts.** A conflict record cites fact IDs of the same
  packet whose values genuinely differ; no winner is selected.
- **Missing support is said, not papered over.** `not-found`,
  `unavailable`, and `requires-document` packets must carry explicit
  `inputLimitations`; absence in the supplied documents is never treated as
  proof a condition does not exist.
- **Low-confidence OCR stays flagged.** A fact quoting a page PB-023 marked
  `low-confidence` forces a limitation on the packet, and the orchestration
  deterministically appends a precise disclosure naming the fact and the
  flagged page, whatever the specialist wrote. The handoff stores such
  evidence at confidence `low` (everything else `medium`); confidence is
  assigned from the artifacts, never self-reported.
- **Usage never varies a packet.** A packet carries exactly the instructed
  `{"toolCalls":0,"elapsedMs":0}` placeholder; the runtime's measured usage
  is reported on the run (`run.usage`), so packet identity — and therefore
  artifact and transaction identity — is independent of the wall clock.
- Packets also obey the shared `ResearchPacket` invariants (status/value
  agreement, every fact citing a known source, passages mirroring facts), and
  `packet.task`/`packetId`/`producedAt` must echo the assignment exactly.

A rejected result is rejected **whole**: rejected replies, delegation
failures, and refused runs publish nothing and adopt nothing.

## Trust boundary

Document content is untrusted evidence. The runner never reads document bytes;
the assignment, tools, field scope, and prompt are fixed before any content
reaches the model, so text inside a deed, report, plan, study, or OCR result
cannot change them. The task letter carries verified metadata only (IDs,
names, paths, hashes, artifact paths). A reply that tries to widen its own
scope — an unassigned field, an unconfirmed document, an invented source or
locator — fails validation and is discarded. `docs/tool-permissions.md`
documents the residual harness-native-tool risk, unchanged by this ticket.

## Failure and budget behavior

- Throws (fail-loud, like PB-022/023) only for an unusable workspace/task, an
  artifact that fails its verified read, a chain mismatch (e.g. the OCR
  snapshot was not produced from this extraction), or `fieldIds` outside the
  saved request.
- Returns `rejected` / `delegation-failed` for everything the agent did.
- The delegation is bounded by the budget's remaining `maxElapsedMs` (plus an
  optional `maxOutputTokens`); measured usage is recorded through
  `BudgetController` after the reply. Per PB-016's precedent, a reply that
  crosses a limit is still judged — the work was done — and
  `budgetExhaustedBy` records the crossing so no further document-research
  delegation starts. A refused `child-agent` launch still reports and records
  its measured usage even though its result is refused whole.
- Repeated execution is safe: identical assignments and replies produce
  identical artifact bytes (`repeated: true`) and identical proposal batches,
  and `appendEvidence` collapses exact repeats onto the original transaction.
  This holds on a real runtime because measured usage never enters a packet
  (see the provenance rules), so two runs that agree on the findings publish
  the same bytes however long each took.

## Verification

```sh
pnpm typecheck && pnpm lint && pnpm format
pnpm build
pnpm test --configLoader native --pool threads tests/schemas/document-research.test.ts tests/orchestration/document-research.test.ts tests/harness/tool-permissions.test.ts
pnpm test
pnpm document-research:example
```

Tests are credential-free: the specialist is a scripted runtime whose reply
each test chooses (`tests/orchestration/document-research.test.ts` covers
gating, bounded delegation, locator resolution, artifact reuse, injection
text, assignment bounding, write denials, no-subdelegation, conflict
preservation, explicit limitations, repeat safety, and the PB-021 handoff).
`scripts/demo-document-research.mjs` runs the whole chain on synthetic
fixtures and a scripted specialist.

## Known limitations

- **The result is a proposal, never a verified fact.** Nothing here
  independently verifies quotations against ground truth; verification
  remains a later stage, and `prepareEvidenceOutput` mappings remain explicit
  caller interpretations.
- **The specialist's `read` is workspace-wide** (the documented PB-015
  residual). Assignment bounding is enforced on what text exists (only
  dispatched documents have extracted/OCR text) and on what may be stored,
  not by a per-file read filter.
- **Live-model behavior is untested by design.** The prompt and validation
  make an honest reply straightforward (the task letter supplies every
  identity to echo), but a live model run needs an API key and is not part of
  the automated suite.
- **Whitespace-normalized matching only.** A quote that paraphrases, or PDF
  text whose spacing the model normalizes beyond whitespace, is rejected; a
  fact spanning several text-file lines must cite a page/OCR locator or quote
  one line.
- **One assignment covers all dispatched documents.** Narrowing the visible
  text per document would require per-document artifacts; until then the
  agent always sees every confirmed document's extraction/OCR text.
- **PB-016's `runLeadStep` loop is untouched.** Its demonstration routing
  still delegates to the scout/analyst roles; wiring `document-researcher`
  into the Lead's per-field plan (and PB-018 retries) is future work now that
  the specialist exists.
- The citation carries document ID + SHA-256, not a human-readable title, in
  the internal record; the public export metadata (`exportSources`) carries
  the display name, per PB-021's explicit-metadata design.
