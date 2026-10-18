# PB-023: conditional OCR

Branch `feat/pb-022-024-phase3`, based on `integration/post-d3-foundation`
`169cac0` with the PB-019/020/021 work fast-forwarded in. Depends on the
[PB-020 extraction](document-extraction.md) outcome vocabulary; it does not
add Office or unrelated format support.

## Conditional rule

OCR work exists only when three confirmations line up:

1. the document was dispatched ([PB-022](document-dispatch.md)) — the stage
   verifies the published, manifest-bound dispatch plan artifact and refuses
   the whole invocation when dispatch has not run;
2. PB-020 verified the exact manifest bytes and classified the outcome
   `ocr-needed`;
3. the file is still present with those same bytes (re-verified by hash and
   size before any engine call, exactly like PB-020).

Anything else produces a structured outcome and never reaches an engine.
Digital-text PDFs (`success`), text formats, missing, unsupported,
non-OCR-needed, encrypted, and changed files are recorded as `unavailable`
or `source-changed` with a reason. Only the pages PB-020 flagged
`ocr-needed` are submitted; text pages of a mixed document keep their
extracted text and are never re-OCR'd. When no page is attempted at all,
nothing is published — no OCR work means no OCR state.

## Engine adapter contract

No OCR engine is bundled with this repository (see Known limits). The
recognition engine is an injected adapter implementing `OcrEngine`:

- `recognizePage({ pdfBytes, pageNumber, maxImagePixels })` receives only the
  verified PDF bytes, the 1-based page to recognize, and the raster budget.
  Rasterization is the adapter's implementation detail.
- It returns `{ text, confidence }` with confidence normalized to 0..1, or
  `null` when the engine cannot self-assess (recorded as a limitation, never
  invented into a number).
- Adapters must be deterministic (for repeat-safe artifact identity), must
  refuse to rasterize beyond `maxImagePixels`, and must never execute
  embedded document content. A throw — synchronous or async — is the
  adapter refusing one page: the stage shapes it into that page's `failed`
  record and never rejects the whole run.

Tests and the demo use `syntheticEngine` / the fixture engine, whose output
is fixed synthetic text; `scripts/fixture-jurisdictions.mjs` is unrelated to
OCR. A real adapter (for example a pinned tesseract.js or system binary
wrapper) is future work and must ship its own fixtures and pins.

## Limits and outcomes

`OcrLimits` (schema-capped, all enforced by the stage, never by the engine):

| Limit            | Default   | Cap         | Behaviour on overflow                                                                                                                                                           |
| ---------------- | --------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxBytes`       | 64 MiB    | 64 MiB      | source refused as `unavailable` before any engine call                                                                                                                          |
| `timeoutMs`      | 30,000    | 120,000     | page `timed-out`; the engine result is abandoned, not cancelled                                                                                                                 |
| `maxPages`       | 100       | 500         | further pages `limit-exceeded`, marked "Not attempted"                                                                                                                          |
| `maxCharacters`  | 200,000   | 1,000,000   | oversized page text is dropped, never stored truncated; the remaining budget is consumed so later pages are not attempted (no engine calls for text that could never be stored) |
| `maxImagePixels` | 4,000,000 | 100,000,000 | handed to the engine; refusal surfaces as page `failed`                                                                                                                         |
| `minConfidence`  | 0.8       | 0..1        | below-threshold text is kept but flagged `low-confidence`                                                                                                                       |

Page outcomes: `success`, `empty`, `low-confidence`, `failed`, `timed-out`,
`limit-exceeded`. The document outcome is the most severe page outcome,
plus `unavailable`/`source-changed` when no engine ran. No truncation is
labelled successful.

## Provenance and persistence

Every page record preserves the stakeholder document ID and baseline entry,
the manifest-recorded file hash (via the baseline), the 1-based page locator
(`ocrPageLocator` → `document:<id>;ocr-page:<n>`), the engine name and
version, the engine confidence, and explicit limitations. OCR text is stored
as a separate derived artifact
`research/ocr/ocr-<sha256>.json` (`document-ocr-1` envelope) bound to the
task, the saved manifest, and the extraction artifact path. The original
file, the manifest, and the PB-020 extraction are never modified.

OCR output is a **proposal**, never confirmed evidence: the stage writes no
evidence ledger state. Low-confidence text stays in the artifact flagged
`low-confidence` with an explicit "must not be promoted" reason. Even
high-confidence text reaches the [evidence store](evidence-store.md) only
through an explicit caller `appendEvidence`, and stored evidence remains a
proposal until a later verification stage exists. A deterministic engine plus
unchanged inputs reproduce the identical artifact: repeat runs return the
same path with `repeated: true` and duplicate no state. Readers
(`readDocumentOcr`) verify content hash, task, and manifest binding.

## Sandboxed verification

```sh
npx tsc -p tsconfig.build.json
npx vitest run tests/documents/ocr.test.ts tests/integration/phase3.test.ts
node scripts/demo-phase3.mjs
```

Synthetic fixtures only: the scanned fixture is a generated image-operator
PDF (as in PB-020), and recognition is the deterministic fixture engine. The
sponsor's example PDF is absent from the repository and no support is claimed
for it.

## Known limits

- No real OCR engine ships here; until one is pinned, OCR is a fully tested
  pipeline around an adapter boundary, not a working text recognizer.
- The stage cannot cancel adapter code that overruns its deadline; it
  abandons the result and records `timed-out`. A hung adapter thread must be
  reclaimed by the runtime, not by this stage.
- PDF V8 heap limits do not fully bound native/image buffers (inherited from
  PB-020); run under an OS sandbox with process memory limits.
- Confidence is the engine's self-assessment on an agreed 0..1 scale; it is
  never cross-checked against ground truth here.
- Page selection reuses PB-020's raster-operator heuristic; vector-only or
  unusual pages may need human review without triggering OCR.
- Pages run strictly sequentially so the shared character/page budget stays
  deterministic; the worst case is therefore `maxPages × timeoutMs` of wall
  clock. The stage will not parallelize; an engine that can batch or
  parallelize internally may do so behind `recognizePage`.
