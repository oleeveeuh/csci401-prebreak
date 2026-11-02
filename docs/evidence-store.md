# PB-021: evidence persistence and explicit output preparation

Branch `feat/pb-021-evidence-store`, base `integration/post-d3-foundation`
`169cac0`. No dependency on PB-019 or PB-020 code; interfaces use existing shared
schemas. Source: Aaron Cassar's September 23 research-engine package and the
team's SourceRecord/ProposedFact/EvidenceItem/ConflictRecord/ResearchPacket contracts.

## Store API

`src/evidence/store.ts` exports:

- `appendEvidence(workspacePath, batch)` validates and publishes a transaction;
  returns `{ relativePath, batchId, repeated, state }`.
- `readEvidenceStore(workspacePath, taskId)` reloads and validates committed
  transactions into deterministic sorted arrays.
- `evidenceRecordId(kind, taskId, identity)` generates an optional stable SHA-256
  ID from a caller-chosen JSON identity and root task. Supplied existing IDs are
  preserved. Use a new ID when source content/version or record meaning changes.
- `EvidenceBatch` and `SourceExportMetadata` are exported validators.

A batch contains root `taskId` and optional arrays `assignments`, `sources`,
`facts`, `evidence`, `conflicts`, `packets`, `exportSources`. Empty arrays default
without changing existing contracts. Nested packet sources/facts/conflicts and
evidence facts are indexed automatically as proposals, never verified findings.
Identical duplicate IDs collapse; different normalized content at the same ID
rejects the whole append. Validation applies Zod's existing normalization.
Original supplied source citations, passages, locators, dates, classification,
packet limitations and conflicting evidence survive reload.

`assignments` uses `ResearchTask`: its taskId is a specialist assignment ID, not
the root stakeholder task. Registration in this root-scoped ledger is explicit.
A packet must exactly match a registered assignment and its requested catalog
field. Every fact cites an existing source; evidence uses requested field IDs;
conflicts cite distinct existing evidence on the same field; redundant packet
passages must agree with fact provenance. Sources and facts nested in packets
also participate in collision checks. This initial store supports catalog-field
subjects, not free-form question IDs; open questions remain inside packets.

## Internal/public compatibility

Internal `SourceRecord.authority` is a classification; it is not a government
authority level, binding-authority judgment, public sourceType or primary flag.
`SourceExportMetadata` deliberately stores `{ sourceId, output: OutputSource,
authorityLevel? }` separately. Output ID and publisher must match the internal
record. A caller supplies sourceType, title, locator and primary explicitly;
URL/citation alone are insufficient. No existing schema/caller is broken.
Since [ADR 0001](adr/0001-output-contract.md), the catalog's authority level
attaches publicly to `authoritySearches` entries, never to sources or
findings (the sponsor fixes those shapes); `SourceExportMetadata.authorityLevel`
stays available for callers that know it and is never inferred from a
classification or jurisdiction. Preparation carries `authoritiesSearched`
verbatim from the packets a decision cites — equal entries collapse, sorted
by canonical JSON — while `controls` stays an empty array: the stakeholder
format reserves the key but defines no content, so none is fabricated.

`src/evidence/prepare-output.ts` exports
`prepareEvidenceOutput(workspacePath, taskId, { patchId, decisions })`.
Each decision supplies a typed PB-004 `finding`, selected `evidenceIds`,
`packetIds`, explicit `valueMappings: [{ evidenceId, value: FindingValue }]`,
and a nonblank `rationale`. Packet string values are never guessed into typed
values. For evidenced/conflicting findings every selected evidence item needs a
mapping, and every candidate/source must match mapped evidence. All stored
conflict evidence must be retained; this API has no winner-selection mechanism.
Limitations require a matching recorded packet status. Derived findings depend
on other findings in the prepared patch, checked by the existing output validator.

Missing public metadata or invalid mappings reject preparation and leave prior
records intact. Schema validation is not independent factual verification.
Caller-supplied interpretations can still be wrong; a real verification service
must review them. No code calls an agent, model, source website or such a service.

Returns `{ taskId, dossierPatches, supportingPaths }`, directly compatible with
PB-019 after the branches are integrated:

```ts
const prepared = prepareEvidenceOutput(workspacePath, taskId, decisions);
// The orchestration owner explicitly completes coverage for these findings.
const saved = saveResearchResult(workspacePath, {
  ...prepared,
  summary: 'Two synthetic sources disagree on zoning.',
});
```

This adapter writes `evidence/prepared-<sha256>.json`, retaining the decisions,
rationale, patch and evidence-state hash. It does not update coverage. If new
evidence arrives, prepare again against current state before export. Old
preparations remain historical. Caller serialization is required across evidence
updates, coverage and export; no multi-service transaction is claimed.

## Append, concurrency and interruption

Store layout: `evidence/store-1/transactions/<8-digit-sequence>-<sha256>.json`.
Each envelope records `evidence-store-1`, request-baseline hash, sequence,
previous-transaction hash, canonical batch hash and records. Readers validate the
hash chain, task/request binding and references. They ignore `.tmp` artifacts;
unexpected committed names, modified bytes, gaps and broken links reject.
This is a team internal format, not the legacy format-2 JSONL plan or a sponsor
wire requirement. Canonical object keys and ID-sorted top-level arrays make
equivalent repeat batches idempotent; meaningful nested array order is preserved.
New batches that happen to contain already-stored records are safe and do not
erase prior evidence. Exact repeated batches reuse their original transaction.

Writers acquire exclusive `evidence/store-1/write.lock`, reread the store,
validate the merged state, then use the shared flushed/exclusive hard-link
publication policy. Concurrent writers fail closed instead of losing updates;
callers retry after the active writer finishes. Readers see a committed prefix.
No two-file record append or partial JSONL tail is exposed. No automatic stale
lock stealing: after a killed writer, an operator must establish that it has
stopped, inspect committed transactions, and remove only that stale lock inside
the sandbox before retrying. The implementation never does this automatically.

A crash before publication may leave a private temporary file; after publication
the complete transaction survives an identical retry. Power-loss directory
durability is not guaranteed. Earlier transactions are never rewritten. Hashes
detect accidental corruption, not malicious rewriting of the entire ledger or
removal of its tail. Controlled workspace ownership and OS isolation are required;
see [shared path/atomicity boundaries](post-d3-integration.md#shared-artifact-boundary).

Initial bounds: 16 MiB per transaction, 10,000 transactions, full replay on reads.
No compaction, index, distributed locking, multi-host filesystem guarantee or
automatic retry orchestration. PB-016/PB-018 owners can use these durable APIs;
the ledger does not implement their scheduling, budgets or resume transitions.

## Sandboxed demonstration and checks

```powershell
node node_modules/typescript/bin/tsc -p tsconfig.build.json
node scripts/demo-evidence-store.mjs
node node_modules/vitest/vitest.mjs run tests/evidence --configLoader=native --pool=threads --maxWorkers=1
```

Run only in a sandbox. `tmp/evidence-demo-*` contains the PB-010 workspace, one
committed evidence transaction and one prepared patch. Expected: repeat write is
true, two evidence items, one conflict, R-4 and MU-2 retained, explicit primary=false
metadata, and no output/coverage completion. Fixture URLs/properties are fictional.
PB-006's older internal-packet JSON examples are illustrative and do not conform
to today's `ResearchPacket`; they are preserved rather than silently rewritten.
PB-021 adds a clearly synthetic fixture and schema-valid packet tests.

Local Windows workspace sandbox, Node 24.14.1: 27 focused tests passed, including
all five contracts, replay, repeat writes, identity/reference/task failures,
conflict preservation, interrupted writes, locks, containment, tamper detection,
missing public metadata and explicit conversion. Typecheck/lint/format/build and
demo pass locally. The full suite before the last added positive conversion
test reported 446 passed, 10 harness subprocess failures and 3 existing Windows
skips across 23 files; the final focused rerun passed all 27 evidence tests.
Full process-backed checks remain for GitHub Actions.

## Review and contribution

GitHub Desktop: publish integration first, then this branch. PR base
`integration/post-d3-foundation`, compare `feat/pb-021-evidence-store`.
Proposed title: **PB-021: persist task evidence and require explicit output mappings**.
Body: Adds immutable task-scoped evidence transactions, validated references and
retry-safe identities. Preserves conflicting proposals and provenance. Adds an
explicit metadata/typed-value adapter to PB-019's prepared input without promoting
proposals to verified findings. Includes 27 sandbox fixture tests and a replay/demo.
Current full Actions must pass before merge; Ian handles all remote operations.

Contribution: implemented evidence persistence and explicit public compatibility;
separately tested collisions/isolation/failures and demonstrated save/reload and
preparation. Mentor explanation: research can now be saved without losing its
sources or disagreements, and the engine refuses to invent missing export
metadata. This supports future resume work without claiming resume is finished.
Hours are for Ian to estimate. Q2/Q3 were finalized by
[ADR 0001](adr/0001-output-contract.md); sponsor Q7 remains provisional.
