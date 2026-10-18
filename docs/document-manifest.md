# PB-009: internal document manifest

PB-008 validated a research request's document references (shape-safe relative
paths, unique IDs). PB-009 turns those references into an **internal document
manifest**: one entry per document, carrying stable identity, path information,
and — when the bytes could actually be read — format, byte size, and SHA-256.
Later workflow stages consume the manifest instead of re-deciding path safety
or re-hashing files.

This is the read-only first half of document ingestion. It does not copy files
into the workspace or extract content, but it does **verify the declared
format** where the format has checkable structure, so a mislabeled file is
recorded as `corrupt` instead of silently passing as the label's format.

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
  checked against the `realpath` of the root. A link that escapes the input
  bundle (a file symlink, or a directory symlink/junction — the latter needs
  no privileges on Windows) becomes an `outside-root` entry whose bytes are
  **never read** and whose hash is never recorded. A link contained in the
  root is followed normally; a dangling one reads as `missing`.
- The root is recorded symbolically as `pathBase: 'caller-input-bundle'`,
  matching `inputs/document-references.json`. No machine-local absolute path
  is persisted in the manifest.

## Reading and hashing

The referenced file is opened once and everything is derived from that
descriptor: `fstat` re-checks the regular-file type, and the bytes read
through the descriptor are what get sized and hashed. A path (or a symlink)
swapped after opening therefore cannot change what the hash describes.

Reads are bounded (64 MiB per document by default, `maxBytes` option): a
larger file is recorded as `unreadable` — no size, hash, or format claimed —
rather than buffered whole.

## Format verification

An extension is a claim, not a fact, so the claim is checked against the bytes
that were already read — no additional I/O, no content extraction:

| Claim                   | Verification                                                                                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pdf`                   | A `%PDF-` header appears within the first 1024 bytes.                                                                                                       |
| `json`                  | The text parses as JSON (a leading BOM is tolerated as a Windows-tool artifact).                                                                            |
| `text`/`markdown`/`csv` | The bytes contain no NUL, which would indicate binary data. (Heuristic — text formats have no magic bytes, and this is never a character-encoding verdict.) |

A contradicted claim becomes `corrupt` with a precise reason, the actual bytes
are still hashed, and `format` is recorded as `null` — the file is not what it
claims, so the manifest will not say it is. An unrecognized extension makes no
claim, so it becomes `unsupported` with the hash recorded.

## Entries

| Field            | Meaning                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `documentId`     | The reference's ID, unchanged (no trimming, no remapping).                                          |
| `displayName`    | The reference's user-facing `name`, unchanged.                                                      |
| `originalPath`   | The supplied input-bundle path, byte-for-byte as validated (audit value).                           |
| `normalizedPath` | The canonical workspace-relative form later stages resolve against.                                 |
| `status`         | One of the document statuses below.                                                                 |
| `reason`         | Why the contents are unusable; required for `corrupt`/`encrypted` and whenever bytes were not read. |
| `sizeBytes`      | Byte size, present only when the bytes were read.                                                   |
| `sha256`         | Lowercase hex SHA-256 of the bytes actually read.                                                   |
| `format`         | The extension's format, recorded only when verified; `null` means unrecognized or contradicted.     |

The schema enforces honesty in both directions: an entry may **not** claim a
size or hash for bytes that were not read; any entry whose contents are unusable
must explain why; and an `available` entry must carry a recognized format.
Entries keep the request's document order, and the manifest rejects duplicate
document IDs.

## Status vocabulary

Declared once in `DOCUMENT_STATUSES` so every stage uses the same words.
Statuses divide by whether the bytes were read; a read status always carries a
size and hash, an unread status must never claim either:

| Status         | Set by PB-009 | Bytes read | Meaning                                                                                                                                               |
| -------------- | ------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `available`    | Yes           | Yes        | Bytes read, format verified; size, hash, and format recorded.                                                                                         |
| `missing`      | Yes           | No         | Nothing at the path (including a dangling symlink).                                                                                                   |
| `unreadable`   | Yes           | No         | Exists, but bytes could not be read (permissions, not a regular file, I/O error).                                                                     |
| `outside-root` | Yes           | No         | Resolves outside the input bundle; deliberately never read.                                                                                           |
| `unsupported`  | Yes           | Yes        | Bytes read and hashed, but the extension makes no claim this pipeline knows.                                                                          |
| `corrupt`      | Yes           | Yes        | Bytes read and hashed, but they contradict the declared format (see verification above). Later stages may also assign it for deeper content failures. |
| `encrypted`    | No — reserved | Yes        | Detecting encryption needs format-specific parsing; a later stage assigns it, with the same read-bytes discipline.                                    |

`DOCUMENT_FORMATS` is a provisional starting list (`pdf`, `text`, `markdown`,
`json`, `csv`). The sponsor materials demonstrate only a PDF; confirm the
supported set before any extraction stage claims format support.

## What PB-009 deliberately does not do

- **No copying or extraction.** Reading to hash is not ingestion; preserving
  originals and extracting content remain separate work (PB-010 and beyond).
- **No deep content inspection.** Format verification is identity-level (a
  header, a parse, an absence of NUL bytes). It does not interpret documents:
  no encoding detection beyond the heuristic above, no structural PDF/Office
  analysis, and no `encrypted` detection, which needs format-specific parsing
  and is left to a later stage.
- **No workspace-layout change.** `research-engine-1` is untouched — no new
  required file, so existing workspaces stay valid. Persisting the manifest
  (suggested location: `inputs/document-manifest.json`) belongs to the change
  that wires PB-010 to it.
- **No trust beyond the root.** Only files referenced by the manifest's inputs
  are touched, and only after containment checks.

Two honest residuals remain, accepted for single-user intake rather than
pretended away: a path component replaced between resolution and opening could
still redirect the open (mitigated by resolving first and opening the fully
resolved path), and bytes modified in place during the read are hashed as
read. The definitive fix for both is copying the document somewhere the engine
controls before hashing — that is ingestion work that follows PB-009.

## Consuming the manifest (PB-010 notes)

Import `DocumentManifest` from `src/schemas/index.ts`. Treat `available` and
`unsupported` entries as read-and-hashed, `missing`/`unreadable`/`outside-root`
as visible unavailability the stage must report (never silently skip), and
`corrupt`/`encrypted` as read-but-unusable: the hash identifies exactly which
bytes failed, and the `reason` says how. `normalizedPath` is the resolution
key; `originalPath` is the audit value and should be preserved in any
downstream output that cites the document.

## Verification

```sh
pnpm typecheck
pnpm lint
pnpm format
pnpm test --configLoader native --pool threads tests/schemas/document-manifest.test.ts tests/orchestration/document-manifest.test.ts
pnpm build
```

The tests create their own temporary input bundles; they read no real
documents, make no model calls, and never write inside the input bundle. The
containment rule is exercised on every platform through directory junctions
(which need no privileges on Windows and are ordinary symlinks on POSIX);
file-symlink specifics and POSIX permission bits are skipped where the
platform cannot express them, and enforced in Linux CI.
