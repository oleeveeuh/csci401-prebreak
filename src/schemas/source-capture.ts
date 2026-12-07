/**
 * PB-064: the run-time source store. A source an agent fetches during a run
 * becomes a first-class document: bytes saved under the task workspace,
 * SHA-256-recorded, URL and retrieval timestamp provenance, publisher,
 * as-of date, and a licence note.
 *
 * Decision recorded on PB-064: captured sources live in an APPENDED
 * RUN-TIME manifest (`research/captured/manifest.json`), not in a new
 * intake-baseline version. The intake manifest is pinned 1:1 to the saved
 * request (`readTaskContext`) and its immutability is what pre-run
 * provenance stands on; appending a second, run-time manifest beside it
 * keeps caller-supplied identity untouched while giving extraction and
 * verification one hash-bound place to confirm captured bytes. Bytes live
 * at `research/captured/<sha256>.<ext>` — content-addressed, so re-capture
 * of identical bytes is a no-op.
 *
 * OCR decision recorded on PB-064: no OCR engine ships. An image-only PDF
 * captures and stores fine but extracts as `ocr-needed` with no text, so
 * nothing can cite it until PB-023 gains an engine; that stays a declared
 * limitation, not a silent gap.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { DocumentManifestEntry } from './document-manifest.js';
import type { DocumentFormat } from './document-manifest.js';
import { documentRef, documentSourceId } from './document-research.js';
import { IsoDate } from './project-input.js';
import { InputBundleRelativePath, Nonblank, RequestId } from './research-request.js';

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');

/** How a source the run did not fetch came to be in the workspace. */
export const SUPPLIED_HOW = ['supplied by hand', 'supplied with the request'] as const;
export type SuppliedHow = (typeof SUPPLIED_HOW)[number];

/** True for a source a person supplied by hand (PB-076) — not one the
 * request supplied, and not one the run fetched. */
export const suppliedByHand = (record: { supplied?: { how: SuppliedHow } | undefined }): boolean =>
  record.supplied?.how === 'supplied by hand';

/** One fetched source, as the run-time store records it. */
export const CapturedSourceRecord = z.strictObject({
  /** Deterministic from the bytes: `captured-<first 16 hex of the sha256>`. */
  documentId: RequestId,
  /** Human-facing name used in citations; defaults to the final URL. */
  displayName: Nonblank.max(256),
  /** The URL the tool requested. */
  url: z.string().url().max(2048),
  /** The URL after redirects; equals `url` when no redirect happened. */
  finalUrl: z.string().url().max(2048),
  /** Publisher or custodian; recorded at capture time when known. */
  publisher: Nonblank.max(256),
  /** The as-of date of the source's content, when known; null otherwise. */
  asOf: IsoDate.nullable(),
  /** A licence note; capture-time knowledge, never a legal conclusion. */
  licence: Nonblank.max(1024),
  /** When the bytes were fetched: a full ISO-8601 timestamp. */
  retrievedAt: z.string().datetime(),
  /** The response's content type (before parameters), as the fetch guard
   * handled it: a body that is a PDF is recorded as application/pdf even
   * when the server labelled it text or octet-stream (code review fix). */
  contentType: Nonblank.max(256),
  sizeBytes: z.number().int().positive(),
  sha256: Sha256Hex,
  /** Workspace-relative path of the saved bytes, content-addressed. */
  storedPath: InputBundleRelativePath,
  /** Present only for a document the run did not fetch itself: one a
   * person saved in a browser and supplied by hand (PB-076, "supplied by
   * hand"), or one the research request itself supplied, copied in when a
   * Lead run is prepared ("supplied with the request"); who supplied it,
   * and when. Absent for a source the run fetched itself. */
  supplied: z
    .strictObject({
      how: z.enum(SUPPLIED_HOW),
      by: Nonblank.max(128),
      at: z.string().datetime(),
    })
    .optional(),
});
export type CapturedSourceRecord = z.infer<typeof CapturedSourceRecord>;

/** `captured-document-manifest-1`: the run-time manifest of fetched sources. */
export const CapturedDocumentManifest = z
  .strictObject({
    formatVersion: z.literal('captured-document-manifest-1'),
    taskId: RequestId,
    /** When this manifest was last written (caller-supplied or wall clock). */
    capturedAt: IsoDate,
    /** Every captured source, sorted by documentId, unique. */
    entries: z.array(CapturedSourceRecord).max(100),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    manifest.entries.forEach((entry, index) => {
      if (seen.has(entry.documentId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['entries', index, 'documentId'],
          message: `duplicate document ID: ${entry.documentId}`,
        });
      }
      seen.add(entry.documentId);
      if (entry.documentId !== `captured-${entry.sha256.slice(0, 16)}`) {
        ctx.addIssue({
          code: 'custom',
          path: ['entries', index, 'documentId'],
          message: 'a captured document ID must be captured-<first 16 hex of its sha256>',
        });
      }
    });
  });
export type CapturedDocumentManifest = z.infer<typeof CapturedDocumentManifest>;

/** Workspace path of the run-time manifest. */
export const CAPTURED_MANIFEST_PATH = 'research/captured/manifest.json';
/** Workspace directory holding the captured bytes. */
export const CAPTURED_DIR = 'research/captured';

/**
 * Search result pages (web_search) are saved apart from citable sources: a
 * results page is never cited (the agent fetches a result before citing
 * it), so it is not extracted, and it does not spend the per-task source
 * cap that bounds extraction. Its bytes are kept for audit, content-
 * addressed like captured sources, under their own cap.
 */
export const CAPTURED_SEARCH_DIR = 'research/captured-search';
export const CAPTURED_SEARCH_MANIFEST_PATH = 'research/captured-search/manifest.json';

/** One saved search results page. */
export const CapturedSearchPage = z.strictObject({
  url: z.string().min(1).max(2048),
  finalUrl: z.string().min(1).max(2048),
  retrievedAt: z.string().datetime(),
  contentType: Nonblank.max(256),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  storedPath: z.string().regex(/^research\/captured-search\/[a-f0-9]{64}\.[a-z]+$/),
});
export type CapturedSearchPage = z.infer<typeof CapturedSearchPage>;

/** `captured-search-pages-1`: the run-time record of saved search pages. */
export const CapturedSearchManifest = z.strictObject({
  formatVersion: z.literal('captured-search-pages-1'),
  taskId: RequestId,
  /** Every saved results page, in capture order, unique by sha256. */
  entries: z.array(CapturedSearchPage).max(1_000),
});
export type CapturedSearchManifest = z.infer<typeof CapturedSearchManifest>;

/** The response content types capture accepts, mapped to intake formats. */
const CONTENT_TYPE_FORMATS: readonly { prefix: string; format: z.infer<typeof DocumentFormat> }[] =
  [
    { prefix: 'application/pdf', format: 'pdf' },
    { prefix: 'application/json', format: 'json' },
    { prefix: 'text/csv', format: 'csv' },
    { prefix: 'text/markdown', format: 'markdown' },
    // Every other text/* type (html, plain, xml, xhtml) extracts as text lines.
    { prefix: 'text/', format: 'text' },
    { prefix: 'application/xml', format: 'text' },
    { prefix: 'application/xhtml+xml', format: 'text' },
  ];

/** The intake format a captured response's content type maps to; null when
 * the type is not one capture accepts. */
export function contentTypeToFormat(contentType: string): z.infer<typeof DocumentFormat> | null {
  const base = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return CONTENT_TYPE_FORMATS.find((entry) => base.startsWith(entry.prefix))?.format ?? null;
}

/** The manifest entry a captured record presents to extraction and
 * verification — the same shape as a caller-supplied document, with the
 * workspace-relative stored path standing in for the bundle path. */
export function capturedManifestEntry(record: CapturedSourceRecord): DocumentManifestEntry {
  const format = contentTypeToFormat(record.contentType);
  if (format === null) {
    throw new Error(`captured source ${record.documentId} has an unextraction-able content type`);
  }
  return DocumentManifestEntry.parse({
    documentId: record.documentId,
    displayName: record.displayName,
    originalPath: record.storedPath,
    normalizedPath: record.storedPath,
    status: 'available',
    reason: null,
    sizeBytes: record.sizeBytes,
    sha256: record.sha256,
    format,
  });
}

/** The evidence source a captured record becomes, with the provenance a
 * pre-run SourceRecord cannot carry: content hash, byte count, licence,
 * and the retrieval TIMESTAMP (its `retrievedOn` date is derived from the
 * fetch time, not from the run date). The citation is the canonical
 * document reference, so claim verification resolves it as a confirmed
 * document exactly like a caller-supplied one. */
export function capturedSourceRecord(
  record: CapturedSourceRecord,
  taskId: string,
): {
  sourceId: string;
  citation: string;
  publisher: string;
  url: string;
  authority: 'primary-document';
  retrievedOn: string;
  asOf?: string;
  contentSha256: string;
  sizeBytes: number;
  licence: string;
} {
  return {
    sourceId: documentSourceId(taskId, record.documentId),
    // The canonical reference token, built directly from the record's
    // own identity (the manifest entry's parsed hash is nullable).
    citation: documentRef({ documentId: record.documentId, sha256: record.sha256 }),
    publisher: record.publisher,
    url: record.finalUrl,
    authority: 'primary-document',
    retrievedOn: record.retrievedAt.slice(0, 10),
    ...(record.asOf !== null ? { asOf: record.asOf } : {}),
    contentSha256: record.sha256,
    sizeBytes: record.sizeBytes,
    licence: record.licence,
  };
}

/** The run-record listing for one captured manifest: URL, retrieval time,
 * and hash for every captured source. `suppliedByHand` is present (true)
 * only for a document a person supplied by hand (PB-076), and
 * `suppliedWithRequest` only for a copy of a request document — each
 * omitted otherwise, like every empty extension in a snapshot. */
export function capturedSourcesForRecord(manifest: CapturedDocumentManifest): {
  documentId: string;
  url: string;
  retrievedAt: string;
  sha256: string;
  sizeBytes: number;
  suppliedByHand?: boolean;
  suppliedWithRequest?: boolean;
}[] {
  return manifest.entries.map((entry) => ({
    documentId: entry.documentId,
    url: entry.finalUrl,
    retrievedAt: entry.retrievedAt,
    sha256: entry.sha256,
    sizeBytes: entry.sizeBytes,
    ...(suppliedByHand(entry) ? { suppliedByHand: true } : {}),
    ...(entry.supplied?.how === 'supplied with the request' ? { suppliedWithRequest: true } : {}),
  }));
}
