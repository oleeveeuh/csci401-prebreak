# PB-022: conditional document safety and dispatch

Branch `feat/pb-022-024-phase3`, based on `integration/post-d3-foundation`
`169cac0` with the PB-019/020/021 work fast-forwarded in
(`integration/pb019-021-review` tip `18ec7d8`). Extends PB-009/PB-020 under
Aaron Cassar's September 23 research-engine package.

## API

`src/documents/dispatch.ts` exposes:

- `planDocumentWork(taskId, manifest)` — the pure planner. Validates the
  PB-009 manifest and returns one explicit decision per supplied document.
- `dispatchDocumentWork(workspacePath, taskId)` — plans from the saved
  request/manifest pairing and publishes the plan artifact. Returns
  `{ plan, relativePath, repeated, path }`.
- `readDocumentDispatch(workspacePath, taskId, relativePath)` — verified
  reader: content hash, task binding, and saved-manifest binding all checked.
- `workId(taskId, { documentId, sha256 })` — deterministic work identity.

## Dispatch rules

Work is created **only** for a manifest entry PB-009 confirmed `available`:
bytes were read, the declared format was verified, and size and hash are
recorded. Every other entry becomes an explicit `no-work` decision carrying
PB-009's own status and reason — `missing`, `unreadable`, `outside-root`,
`unsupported`, `corrupt`, and `encrypted` files never create extraction, OCR,
or document-agent work. A zero-byte confirmed file is refused as
`empty-file` because extraction cannot yield text from it; a nonempty file
whose extraction later finds no text is still visible through PB-020's own
`empty` outcome.

Dispatch is a pure function of saved manifest metadata. It never reads or
interprets document content, so document text cannot influence what work is
created or how agents are configured. Document bytes are read only later,
only by the bounded PB-020 extractor and the PB-023 OCR stage, and only
through the manifest's validated workspace-relative path. Executable formats
never reach dispatch at all: their extensions are unrecognized, so PB-009
records them as `unsupported` and the decision is `no-work`.

OCR work is deliberately never planned here. OCR exists only after PB-020
confirms an `ocr-needed` outcome for present, verified bytes; planning it
before extraction would create work for files that may not need it.

## Outcomes and persistence

The plan artifact `research/document-work/dispatch-<sha256>.json` holds a
`document-dispatch-1` envelope: task ID, canonical-manifest hash, and one
decision per document — either `dispatched` with a work item (kind, document
ID, validated workspace-relative path, format, size, hash) or `no-work` with
a machine reason and PB-009's explanation. There are no timestamps: the plan
bytes are a pure function of the saved manifest, so the content-addressed
publication is repeat-safe. Dispatching again during a task resume returns
the identical artifact with `repeated: true` instead of duplicating work. A
task with no documents publishes an explicit empty plan.

One rejected or unreadable document never blocks unrelated research: it
appears as a `no-work` decision beside the dispatched ones, and the call
succeeds. Only an unusable workspace, a task mismatch, or an invalid saved
manifest rejects the whole call, because nothing document-related can proceed
without them.

## Combined Phase 3 workflow

PB-022 is the entry point of the Phase 3 chain:
dispatch (this doc) → [PB-020 extraction](document-extraction.md) →
[PB-023 conditional OCR](document-ocr.md) →
[PB-021 evidence storage](evidence-store.md), run alongside
[PB-024 subject-location resolution](subject-location.md). See
`scripts/demo-phase3.mjs` for one synthetic demonstration of the whole flow.

## Sandboxed verification

```sh
npx tsc -p tsconfig.build.json
npx vitest run tests/documents/dispatch.test.ts tests/integration/phase3.test.ts
node scripts/demo-phase3.mjs
```

macOS (arm64, Node 24, current checkout): 8 focused dispatch tests and the
two integration tests pass; typecheck, lint, format, and build pass; the
demo completes both scenarios. Full-suite counts are in the PR description.

## Known limits

Dispatch trusts PB-009's intake-time confirmation; if a file changes or
vanishes after intake, the plan still names the work, and PB-020/PB-023
re-verify the exact bytes before reading them and record
`source-changed`/`unavailable` outcomes. The plan records work; it does not
schedule, execute, or resume anything by itself — the caller owns
orchestration and serialization. Path safety reuses PB-008/PB-009 rules;
nothing here defends against a hostile process concurrently swapping
workspace directories.
