/**
 * PB-009: the internal document manifest. Converts the document references
 * validated by PB-008's research-request intake into entries that later
 * workflow stages can consume without re-deciding path safety or re-hashing
 * bytes. This module declares the contracts only; the read-only builder that
 * produces entries lives in src/orchestration/document-manifest.ts.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { IsoDate } from './project-input.js';
import { InputBundleRelativePath, Nonblank, RequestId } from './research-request.js';

/**
 * The pipeline's document availability vocabulary, declared here so every
 * stage records availability with the same words. `encrypted` cannot be
 * detected without format-specific parsing, which is later work; it is
 * declared now so later stages extend the manifest instead of inventing
 * parallel vocabularies. The PB-009 builder never assigns it.
 */
export const DOCUMENT_STATUSES = [
  // Bytes were read, the declared format was verified, and size, hash, and
  // format are recorded.
  'available',
  // Nothing exists at the referenced path (including a dangling symlink).
  'missing',
  // Something is there, but its bytes could not be read (permissions, not a
  // regular file, I/O error).
  'unreadable',
  // The reference resolves outside the input-bundle root; its bytes are
  // deliberately never read.
  'outside-root',
  // Bytes were read, but no format was declared, so nothing was verified.
  'unsupported',
  // Bytes were read, but they contradict the declared format (no %PDF-
  // header, unparseable JSON, binary data in a text format). Later stages
  // may also assign it for deeper content failures.
  'corrupt',
  // Reserved: detecting encryption needs format parsing; a later stage
  // assigns it. Like corrupt, its bytes are read and hashed.
  'encrypted',
] as const;
export const DocumentStatus = z.enum(DOCUMENT_STATUSES);
export type DocumentStatus = z.infer<typeof DocumentStatus>;

/**
 * Formats the pipeline recognizes, detected from the file extension.
 * PROVISIONAL: the sponsor materials demonstrate only a PDF. This starting
 * list must be revisited before any extraction stage claims format support;
 * an unrecognized extension is recorded, never guessed.
 */
export const DOCUMENT_FORMATS = ['pdf', 'text', 'markdown', 'json', 'csv'] as const;
export const DocumentFormat = z.enum(DOCUMENT_FORMATS);
export type DocumentFormat = z.infer<typeof DocumentFormat>;

// The statuses whose bytes the builder (or a later stage) has actually read;
// every other status must not claim a size or hash it cannot have.
const BYTES_READ_STATUSES: ReadonlyArray<DocumentStatus> = [
  'available',
  'unsupported',
  'corrupt',
  'encrypted',
];

export const DocumentManifestEntry = z
  .strictObject({
    /** The reference's own ID, unchanged; never regenerated or remapped. */
    documentId: RequestId,
    /** The reference's user-facing name, unchanged. */
    displayName: Nonblank,
    /** The supplied input-bundle path, byte-for-byte as it was validated. */
    originalPath: InputBundleRelativePath,
    /** The canonical workspace-relative form later stages resolve against. */
    normalizedPath: InputBundleRelativePath,
    status: DocumentStatus,
    /** Why the contents are unavailable; required whenever bytes were not read. */
    reason: z.string().trim().min(1).nullable().default(null),
    /** Byte size, recorded only when the bytes were actually read. */
    sizeBytes: z.number().int().nonnegative().nullable().default(null),
    /** SHA-256 of the bytes actually read, hex-encoded. */
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/, 'must be a lowercase hex sha256')
      .nullable()
      .default(null),
    /** Detected format; null means unrecognized, never a guessed format. */
    format: DocumentFormat.nullable().default(null),
  })
  .superRefine((entry, ctx) => {
    // An entry must never claim metadata for bytes it did not read, and any
    // entry whose contents are not usable must say why. This keeps the
    // manifest honest even if a future builder regresses.
    if (BYTES_READ_STATUSES.includes(entry.status)) {
      if (entry.sizeBytes === null || entry.sha256 === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['sha256'],
          message: `a ${entry.status} document must record its byte size and sha256`,
        });
      }
      if (entry.status === 'available' && entry.format === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['format'],
          message: 'an available document must declare a recognized format',
        });
      }
      if ((entry.status === 'corrupt' || entry.status === 'encrypted') && entry.reason === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['reason'],
          message: `a ${entry.status} document must say how its bytes contradict its declared format`,
        });
      }
    } else {
      if (entry.sizeBytes !== null || entry.sha256 !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['sha256'],
          message: `a ${entry.status} document was not read and must not claim a size or hash`,
        });
      }
      if (entry.reason === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['reason'],
          message: `a ${entry.status} document must explain why its contents are unavailable`,
        });
      }
    }
  });
export type DocumentManifestEntry = z.infer<typeof DocumentManifestEntry>;

export const DocumentManifest = z
  .strictObject({
    /** Task the manifest belongs to; the request's taskId, unchanged. */
    taskId: RequestId,
    /**
     * Symbolic base for every entry path, matching inputs/document-references.json.
     * The caller-local absolute root is deliberately not recorded, exactly as
     * that file records `caller-input-bundle` instead of a machine path.
     */
    pathBase: z.literal('caller-input-bundle'),
    /** One entry per supplied document reference, in the supplied order. */
    entries: z.array(DocumentManifestEntry),
    createdAt: IsoDate,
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
    });
  });
export type DocumentManifest = z.infer<typeof DocumentManifest>;
