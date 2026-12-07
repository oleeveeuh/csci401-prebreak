# PB-020: bounded document extraction

Branch `feat/pb-020-document-extraction`, base `integration/post-d3-foundation`
`169cac0`. Sibling of PB-019/PB-021; no new-feature dependency. Extends Olivia's
PB-009/PB-010 work under Aaron Cassar's September 23 research-engine package.

## API and provenance

`src/documents/extraction.ts` exposes `extractDocument(manifestEntry, inputRoot,
options?)`, `extractWorkspaceDocuments(workspacePath, taskId, inputRoot, options?)`
and `readDocumentExtractions(workspacePath, taskId, relativePath)`.

The workspace call validates saved task/request/manifest pairing, then derives
one result per baseline document. PB-009's descriptor read and containment logic
are shared through `readReferencedDocument`; the manifest builder still does
read-only identity inspection. Extraction compares both SHA-256 and byte count
before parsing the same buffer. A changed file is `source-changed`, with the
observed hash recorded and no extracted text. It does not silently update intake.

Results preserve the complete baseline entry (ID, name, original reference,
format, availability, size/hash), observed hash, attempted flag, method/parser
version, adapter version, segments and PDF page outcomes. Segment IDs hash
document identity, original bytes, extraction method and page/line location.
PDF provenance is 1-based page; UTF-8 text provenance is 1-based physical line.
CR/LF delimiters and a leading UTF-8 BOM are normalized during text decoding.
PDF text order/spacing follows PDF.js text items, not guaranteed visual reading
order. CSV/JSON are text extracts, not parsed tables or property facts.

No originals are copied, edited or deleted. The caller retains originals for
later inspection by the recorded hash. Derived text is not factual verification.

## Supported subset and outcomes

Supported: text-bearing PDF; strict UTF-8 plain text, Markdown, CSV and JSON;
and an HTML page in a legacy encoding (code review fix). Text is decoded by one
rule shared with `web_fetch` and `read_workspace`
(`src/documents/text-decoding.ts`), so a passage a model quotes matches the
extracted text: a byte-order mark decides; otherwise valid UTF-8 is UTF-8;
otherwise, only when the first 1024 bytes look like HTML (a doctype,
`<html>`, or `<meta charset>`), the page's declared encoding or
windows-1252, as browsers do. Such a result records method `charset-lines`
with the encoding in its version (`1:windows-1252`). A page whose non-Latin
legacy encoding is declared only in its HTTP header falls back to
windows-1252, because a captured page keeps its bytes but not its headers.
An HTML page (text that, after a byte-order mark, whitespace, comments and
an XML prolog, starts with `<!doctype html`, `<html`, `<head` or `<body`) is
then segmented as its **readable text** (`src/documents/html-text.ts`): head,
scripts, styles, comments and other non-text elements dropped, block elements
and `<br>` as line breaks, character references decoded, whitespace collapsed
and blank lines dropped. Such a result records method `html-text` with the
encoding in its version (`1:utf-8`, `1:windows-1252`). `web_fetch` and `read`
show an HTML page by the same rule, so the line a model cites is the line
verified; the stored bytes and their hash are unchanged.
Other invalid UTF-8, NUL-bearing text and malformed JSON are corrupt. Unsupported
Office/CAD and image formats stay visible and unattempted. OCR is not implemented.

| Status                                                 | Meaning                                                                                                  |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `success`                                              | Text extracted; method and segments recorded                                                             |
| `empty`                                                | Parser ran successfully and found no non-whitespace text or image-only PDF page                          |
| `ocr-needed`                                           | At least one textless PDF page has raster image operators; available text on other pages remains visible |
| `encrypted`                                            | Password-protected PDF cannot be opened; no password guessing                                            |
| `corrupt`                                              | Baseline contradiction or parser/encoding failure; no partial success                                    |
| `missing`, `unreadable`, `outside-root`, `unsupported` | PB-009 availability vocabulary reused, with reason                                                       |
| `source-changed`                                       | Current bytes differ from baseline; extraction refused                                                   |
| `limit-exceeded`                                       | PDF deadline/page/text limit or segment/text output limit reached                                        |

`attempted:false` means no parser ran (for example missing or changed bytes).
An unreadable worker-start failure has `attempted:true` because parsing was
requested but could not run. Blank PDF pages and image-only pages are tested
separately. Raster operator detection is a heuristic: vector outlines, unusual
fonts or mixed image/text pages can need human/OCR review without triggering it.
Empty extraction never proves the original contains no useful visual information.

## Parser choice and bounds

Pinned `pdfjs-dist@6.4.299` (Node >=22.13, compatible with CI's 22.19).
Chosen after reading Mozilla's [Node text example](https://github.com/mozilla/pdf.js/blob/master/examples/node/getinfo.mjs),
[API documentation](https://mozilla.github.io/pdf.js/api/draft/module-pdfjsLib.html)
and [6.4.299 release](https://github.com/mozilla/pdf.js/releases/tag/v6.4.299).
The lockfile adds the parser and its optional canvas distribution; existing
dependencies were not upgraded. Installation used pnpm 11.7.0 with scripts
disabled and authorized registry/store access. Tests remained in the sandbox.

Defaults: 64 MiB input (PB-009 limit), 100 pages, 1,000,000 extracted characters,
10,000 segments, 10-second PDF deadline, at most 100 documents per invocation.
Options can lower these; schema caps are 64 MiB / 500 pages / 1,000,000 characters /
20,000 segments / 30 seconds. Input overflow is unreadable, matching PB-009.
Artifacts are additionally capped at 16 MiB; oversized batch publication rejects
without changing the baseline. No truncation is labelled successful.

PDF.js receives only verified in-memory bytes, no URLs. Parsing uses a separate
terminable Node worker, 128 MiB V8 old-generation limit and 4 MiB stack limit;
text is streamed and counted. Page parsing is sequential. Built-in external
resource fetching, system fonts and WASM are disabled; no document JavaScript,
actions, attachments or model calls are executed. Native ArrayBuffers/image
decoding memory are not fully capped by V8's heap limit. This is bounded prototype
parsing, not a hardened hostile-document service: run inside an OS sandbox with
process memory limits for untrusted large PDFs. Worker start/error/exit failures
remain explicit. No application service sandbox or production deployment is added.

## Persistence and retry

`research/extractions/extraction-<sha256>.json` contains a
`document-extraction-1` envelope, task ID, baseline-manifest hash, limits and
results. Shared [atomic publication](post-d3-integration.md#shared-artifact-boundary)
flushes before exclusive publication; repeated identical extraction returns the
same path. Readers verify content hash and the exact saved manifest baseline.
Changed outcomes create new artifacts; old failures remain inspectable. Parser
diagnostics can vary by platform, so failure artifact identity is not promised
across platforms. No automatic latest selection, source copying, cleanup or
resume orchestration is implemented.

## Sandboxed verification and review

```powershell
node node_modules/typescript/bin/tsc -p tsconfig.build.json
node scripts/demo-document-extraction.mjs
node node_modules/vitest/vitest.mjs run tests/documents --configLoader=native --pool=threads --maxWorkers=1
```

Run only inside a sandbox. The demo writes synthetic PDF/Markdown inputs under
`tmp/extraction-demo-*/synthetic-inputs`, initializes PB-010 and saves/reloads one
extraction snapshot. Expected: both documents succeed; PDF page 1 contains
`SYNTHETIC parcel fixture`; Markdown has two line segments with original hashes.
This is unrelated to the sponsor's absent Project description PDF.

Local Windows sandbox / Node 24.14.1: 15 focused extraction tests pass (four text
formats, text/blank/image/encrypted PDF, corrupt bytes, source changes, bounds,
path escape and persistence). Encrypted fixture is a synthetic password-required
PDF envelope; it does not exercise password decryption, which is unsupported.
The final follow-up preserves PB-009's caller-configured manifest read bound;
the 64 MiB cap is specific to extraction. Page/segment limits are tested too.
Typecheck/lint/format/build and the demo pass locally. Full branch suite: 435
passed, 10 harness subprocess failures and 3 existing Windows skips across 23
files; the full process checks still require Actions.

GitHub Desktop: publish integration first, then this branch. PR base
`integration/post-d3-foundation`, compare `feat/pb-020-document-extraction`.
Proposed title: **PB-020: extract bounded document text with byte and page provenance**.
Body: Adds hash-checked PDF/UTF-8 extraction and immutable derived artifacts,
retaining visible failures and preserving intake. Pins Mozilla PDF.js and adds
synthetic fixture checks and a save/read demo. Initial format subset only; no OCR,
Office/CAD, live research or claim verification. Require current Actions before
merge; Ian handles push and remote operations.

Contribution: implemented extraction and provenance; separately built synthetic
failure fixtures and demonstrated persistence. Mentor explanation: uploaded text
can now be traced back to the exact document bytes and page/line, while missing,
changed or unreadable material remains visible. Hours are Ian's estimate. Sponsor
questions remain open about unsupported formats, downstream interpretation and
non-text finding values; this feature does not settle them.

## Captured sources (PB-064)

Sources an agent fetches during a run join the same provenance chain. The
run-time store (`src/orchestration/source-capture.ts`) saves the bytes at
`research/captured/<sha256>.<ext>` and records them in the appended
run-time manifest `research/captured/manifest.json` — URL, retrieval
timestamp, publisher, as-of date, and licence note — under per-task limits
(count and per-source bytes). Decision recorded on PB-064: an appended
run-time manifest, not a new intake baseline; the intake manifest stays
pinned to the saved request, and captured identity is content-addressed.

`extractWorkspaceDocuments` accepts `capturedManifestPath` and extracts the
captured sources beside the caller-supplied documents under the same
limits; the snapshot carries a `captured` section bound by its own
manifest hash, and `readDocumentExtractionsFromContext` re-checks that
binding against the workspace's current captured manifest. Captured
extractions therefore cite and verify exactly like caller-supplied ones
(page locators for PDFs, line locators for text); a payload whose bytes
drift after capture fails extraction as `source-changed`, and claims
citing it no longer verify. No OCR engine ships: an image-only PDF
captures and stores but extracts as `ocr-needed`, so nothing can cite it
until PB-023 gains an engine.
