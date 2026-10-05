# PB-009: internal document manifest

PB-008 validated a research request's document references (shape-safe relative
paths, unique IDs). PB-009 turns those references into an **internal document
manifest**: one entry per document, carrying stable identity, path information,
and — when the bytes could actually be read — format, byte size, and SHA-256.
Later workflow stages consume the manifest instead of re-deciding path safety
or re-hashing files.

This is the read-only first half of document ingestion. It does not copy files
into the workspace, extract content, or classify corruption.

## API

Contracts live with the other schemas; the filesystem-reading builder lives in
orchestration:

```ts
// Contracts (also re-exported from src/schemas/index.ts):
import {
  DocumentManifest,
  DocumentManifestEntry,
  DOCUMENT_STATUSES,
  DOCUMENT_FORMATS,
} from '../src/schemas/index.js';

// Builder:
import {
  buildDocumentManifestFromRequest,
  buildDocumentManifestFromDocuments,
  type DocumentManifestResult,
} from '../src/orchestration/document-manifest.js';

// From a PB-008 research request (re-validated on entry):
const result = buildDocumentManifestFromRequest(request, absoluteInputBundleRoot);

// Or from its document inputs alone:
const result2 = buildDocumentManifestFromDocuments(
  { taskId, documents: [{ id, name, path }] },
  absoluteInputBundleRoot,
);
```

Both return a structured result, mirroring `validateResearchRequest`; neither
throws for validation or filesystem conditions:

```ts
type DocumentManifestResult =
  | { ok: true; manifest: DocumentManifest }
  | { ok: false; errors: ReadonlyArray<{ path: (string | number)[]; message: string }> };
```

An options bag accepts `now` for a deterministic `createdAt` in tests.

## Path safety

- The `inputBundleRoot` must be absolute with no `..` segments, must exist, and
  must be a directory — the same root rule as workspace intake. An unusable
  root rejects the whole build with an `inputBundleRoot` issue.
- Supplied document paths are validated with the same rule PB-008 uses at
  intake (`InputBundleRelativePath`, extracted from and shared with
  `ResearchDocumentReference`): relative, `/` separators, no drive letters,
  no empty/`.`/`..` segments, no control characters. Absolute paths and path
  traversal are **rejected** — all-or-nothing, like request intake, before any
  filesystem access. Such documents remain visible in the audit trail
  (`inputs/research-request.json`), not in the manifest.
- Each path is resolved and then `realpath`-ed; the resolved location is
  checked against the `realpath` of the root. A symlink that escapes the
  input bundle becomes an `outside-root` entry whose bytes are **never read**
  and whose hash is never recorded. A symlink contained in the root is
  followed normally; a dangling one reads as `missing`.
- The root is recorded symbolically as `pathBase: 'caller-input-bundle'`,
  matching `inputs/document-references.json`. No machine-local absolute path
  is persisted in the manifest.

## Entries

| Field            | Meaning                                                                   |
| ---------------- | ------------------------------------------------------------------------- |
| `documentId`     | The reference's ID, unchanged (no trimming, no remapping).                |
| `displayName`    | The reference's user-facing `name`, unchanged.                            |
| `originalPath`   | The supplied input-bundle path, byte-for-byte as validated (audit value). |
| `normalizedPath` | The canonical workspace-relative form later stages resolve against.       |
| `status`         | One of the document statuses below.                                       |
| `reason`         | Why contents are unavailable; required whenever bytes were not read.      |
| `sizeBytes`      | Byte size, present only when the bytes were read.                         |
| `sha256`         | Lowercase hex SHA-256 of the bytes actually read.                         |
| `format`         | Detected from the extension; `null` means unrecognized, never a guess.    |

The schema enforces honesty in both directions: an entry may **not** claim a
size or hash for bytes that were not read, an unavailable entry must explain
why, and an `available` entry must carry a recognized format. Entries keep the
request's document order, and the manifest rejects duplicate document IDs.

## Status vocabulary

Declared once in `DOCUMENT_STATUSES` so every stage uses the same words:

| Status         | Set by PB-009 | Meaning                                                                           |
| -------------- | ------------- | --------------------------------------------------------------------------------- |
| `available`    | Yes           | Bytes read; size, hash, and format recorded.                                      |
| `missing`      | Yes           | Nothing at the path (including a dangling symlink).                               |
| `unreadable`   | Yes           | Exists, but bytes could not be read (permissions, not a regular file, I/O error). |
| `outside-root` | Yes           | Resolves outside the input bundle; deliberately never read.                       |
| `unsupported`  | Yes           | Bytes read and hashed, but the format is not in `DOCUMENT_FORMATS`.               |
| `corrupt`      | No — reserved | Needs content inspection (later work).                                            |
| `encrypted`    | No — reserved | Needs content inspection (later work).                                            |

`DOCUMENT_FORMATS` is a provisional starting list (`pdf`, `text`, `markdown`,
`json`, `csv`). The sponsor materials demonstrate only a PDF; confirm the
supported set before any extraction stage claims format support.

## What PB-009 deliberately does not do

- **No copying or extraction.** Reading to hash is not ingestion; preserving
  originals and extracting content remain separate work (PB-010 and beyond).
- **No corruption or encryption detection.** That requires content parsing, so
  `corrupt` and `encrypted` are declared but never assigned here.
- **No workspace-layout change.** `research-engine-1` is untouched — no new
  required file, so existing workspaces stay valid. Persisting the manifest
  (suggested location: `inputs/document-manifest.json`) belongs to the change
  that wires PB-010 to it.
- **No trust beyond the root.** Only files referenced by the manifest's inputs
  are touched, and only after containment checks.

Two honest caveats: format detection is extension-based, so a mislabeled file
records the label's format, not its true type; and the containment check
precedes reading, so a file swapped in place after resolution could differ from
what was hashed — single-user intake accepts this TOCTOU window rather than
opening file descriptors atomically.

## Consuming the manifest (PB-010 notes)

Import `DocumentManifest` from `src/schemas/index.ts`. Treat `available` and
`unsupported` entries as read-and-hashed, `missing`/`unreadable`/`outside-root`
as visible unavailability the stage must report (never silently skip), and
`corrupt`/`encrypted` as statuses a later content-inspection stage may assign.
`normalizedPath` is the resolution key; `originalPath` is the audit value and
should be preserved in any downstream output that cites the document.

## Verification

```sh
pnpm typecheck
pnpm lint
pnpm format
pnpm test --configLoader native --pool threads tests/schemas/document-manifest.test.ts tests/orchestration/document-manifest.test.ts
pnpm build
```

The tests create their own temporary input bundles; they read no real
documents, make no model calls, and never write inside the input bundle.
Symlink-escape coverage is skipped where symlink creation is denied (Windows
without developer mode) and enforced in Linux CI.
