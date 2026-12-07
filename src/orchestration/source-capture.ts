/**
 * PB-064: the run-time source store behind PB-063's capture sink.
 *
 * `captureSource` saves one fetched payload into the task workspace at
 * `research/captured/<sha256>.<ext>` (content-addressed: identical bytes
 * are stored once), and records it in the appended run-time manifest
 * `research/captured/manifest.json` with URL, retrieval timestamp,
 * publisher, as-of date, and licence note. Limits are enforced before
 * anything is written: a per-source byte cap and a per-task source count.
 *
 * `captureSink` adapts this store to the sink PB-063's tools already call,
 * so a fetched page is on disk (hashable, extractable, citable) before any
 * of its content is returned to a model. PB-069: it returns a receipt —
 * the stored path and the exact source record and locator prefix a Research
 * Packet must carry for claim verification to confirm the captured source —
 * which `web_fetch` hands to the model.
 *
 * The manifest is rewritten on each capture; the BYTES are never rewritten
 * (the path is the hash), so re-capture is idempotent. Every write is
 * flushed; a failed write fails the capture, so the sink's contract —
 * nothing is returned unsaved — holds.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  CAPTURED_DIR,
  CAPTURED_MANIFEST_PATH,
  CAPTURED_SEARCH_DIR,
  CAPTURED_SEARCH_MANIFEST_PATH,
  CapturedDocumentManifest,
  CapturedSearchManifest,
  CapturedSearchPage,
  CapturedSourceRecord,
  capturedSourceRecord,
  contentTypeToFormat,
  type CapturedSourceRecord as CapturedSourceRecordType,
  type SuppliedHow,
} from '../schemas/source-capture.js';
import type { DocumentManifest } from '../schemas/document-manifest.js';
import type { ResearchRequest } from '../schemas/research-request.js';
import type { IsoDate } from '../schemas/project-input.js';
import type { CaptureReceipt, GuardedCapture } from '../tools/guarded-fetch.js';
import { documentRef } from '../schemas/document-research.js';
import { ModelFacingToolError } from '../harness/types.js';

export const CaptureLimits = z.strictObject({
  /** Most sources one task may capture (default 10, hard cap 100). */
  maxSources: z.number().int().min(1).max(100).default(10),
  /** Most search results pages one task may save (default 200, hard cap
   * 1,000). Counted apart from `maxSources`: a results page is never cited
   * or extracted, so it must not crowd out the sources that are. */
  maxSearchPages: z.number().int().min(1).max(1_000).default(200),
  /** Most bytes one captured source may hold (default 16 MiB, hard cap 64 MiB
   * — extraction's own per-document bound). */
  maxBytesPerSource: z
    .number()
    .int()
    .min(1)
    .max(64 * 1024 * 1024)
    .default(16 * 1024 * 1024),
});
export type CaptureLimits = z.input<typeof CaptureLimits>;

/** The fetch facts PB-063's sink hands over, plus the capture-time metadata
 * the agent (or caller) knows: display name, publisher, as-of, licence. */
export interface CaptureInput {
  bytes: Uint8Array;
  url: string;
  finalUrl: string;
  contentType: string;
  fetchedAt: string;
  displayName?: string;
  publisher?: string;
  asOf?: IsoDate;
  licence?: string;
  /** Present only when the run did not fetch the bytes: a person supplied
   * them by hand (PB-076), or the research request supplied them. */
  supplied?: { how: SuppliedHow; by: string; at: string };
}

export interface CaptureOptions {
  limits?: CaptureLimits;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
}

export type CaptureOutcome =
  | { ok: true; record: CapturedSourceRecordType; manifestPath: string; repeated: boolean }
  | {
      ok: false;
      reason: string;
      /** Set when a run limit (source count, bytes per source) refused it:
       * the reason is then told to the model, which cannot fix it by
       * retrying. */
      limit?: true;
    };

/** Read the task's current captured-source manifest, or an empty one. */
export function readCapturedManifest(
  workspacePath: string,
  taskId: string,
): CapturedDocumentManifest {
  const path = join(resolve(workspacePath), CAPTURED_MANIFEST_PATH);
  if (!existsSync(path)) {
    return CapturedDocumentManifest.parse({
      formatVersion: 'captured-document-manifest-1',
      taskId,
      capturedAt: new Date().toISOString(),
      entries: [],
    });
  }
  return CapturedDocumentManifest.parse(JSON.parse(readFileSync(path, 'utf8')));
}

function writeManifest(workspacePath: string, manifest: CapturedDocumentManifest): void {
  const target = join(resolve(workspacePath), CAPTURED_MANIFEST_PATH);
  mkdirSync(dirname(target), { recursive: true });
  const bytes = `${JSON.stringify(manifest, null, 2)}\n`;
  const temp = `${target}.${randomUUID()}.tmp`;
  writeFileSyncFsynced(temp, bytes);
  renameSync(temp, target);
}

/** Write privately and fsync before the caller renames: the module's
 * comment promises durable captures, and a rename without fsync does not
 * deliver that after power loss (PB-064 review). */
function writeFileSyncFsynced(tempPath: string, data: string | Uint8Array): void {
  const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  const fd = openSync(tempPath, 'wx');
  try {
    writeSync(fd, buffer);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Save one fetched payload and record it in the run-time manifest. */
export function captureSource(
  workspacePath: string,
  taskId: string,
  input: CaptureInput,
  options: CaptureOptions = {},
): CaptureOutcome {
  const limits = CaptureLimits.parse(options.limits ?? {});
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  const documentId = `captured-${sha256.slice(0, 16)}`;
  const manifest = readCapturedManifest(workspacePath, taskId);
  if (manifest.taskId !== taskId) {
    // Never append one task's captures to another task's manifest.
    return { ok: false, reason: 'the existing captured manifest belongs to another task' };
  }
  const existing = manifest.entries.find((entry) => entry.documentId === documentId);
  if (existing !== undefined) {
    // Content-addressed: identical bytes are already stored and recorded.
    // The document ID carries the hash's first 16 hex only, so a distinct
    // payload sharing the prefix is a collision, never an alias — refuse
    // rather than hand back content the store never saved (PB-064 review).
    if (existing.sha256 !== sha256) {
      return {
        ok: false,
        reason:
          'captured document ID collision: distinct content shares this sha256 prefix; nothing was saved',
      };
    }
    return { ok: true, record: existing, manifestPath: CAPTURED_MANIFEST_PATH, repeated: true };
  }
  if (manifest.entries.length >= limits.maxSources) {
    return {
      ok: false,
      reason: `capturing would exceed the per-task limit of ${limits.maxSources} sources; nothing was saved`,
      limit: true,
    };
  }
  if (input.bytes.byteLength > limits.maxBytesPerSource) {
    return {
      ok: false,
      reason: `the payload exceeds the ${limits.maxBytesPerSource}-byte capture limit; nothing was saved`,
      limit: true,
    };
  }
  const format = contentTypeToFormat(input.contentType);
  if (format === null) {
    return {
      ok: false,
      reason: `content type ${input.contentType} is not extractable; nothing was saved`,
    };
  }
  const extension = format === 'markdown' ? 'md' : format === 'text' ? 'txt' : format;
  const storedPath = `${CAPTURED_DIR}/${sha256}.${extension}`;
  // A record that cannot validate (a URL over the cap, a blank display
  // name) is a refusal like any other, not a thrown error — and it is
  // checked BEFORE any byte is written, so a refusal leaves no orphaned
  // file (PB-064 review).
  const parsedRecord = CapturedSourceRecord.safeParse({
    documentId,
    displayName: input.displayName ?? input.finalUrl.slice(0, 256),
    url: input.url,
    finalUrl: input.finalUrl,
    publisher: input.publisher ?? 'not recorded at capture time',
    asOf: input.asOf ?? null,
    licence: input.licence ?? 'not recorded at capture time',
    retrievedAt: input.fetchedAt,
    contentType: input.contentType,
    sizeBytes: input.bytes.byteLength,
    sha256,
    storedPath,
    ...(input.supplied !== undefined ? { supplied: input.supplied } : {}),
  });
  if (!parsedRecord.success) {
    const issue = parsedRecord.error.issues[0];
    return {
      ok: false,
      reason: `the captured record failed validation (${issue?.path.join('.') ?? 'record'}): nothing was saved`,
    };
  }
  const record = parsedRecord.data;
  const target = join(resolve(workspacePath), storedPath);
  mkdirSync(dirname(target), { recursive: true });
  if (!existsSync(target)) {
    // Write privately, then rename: a reader never sees a partial file, and
    // the content address makes a concurrent duplicate harmless.
    const temp = `${target}.${randomUUID()}.tmp`;
    writeFileSyncFsynced(temp, input.bytes);
    renameSync(temp, target);
  }
  const entries = [...manifest.entries, record].sort((a, b) =>
    a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0,
  );
  const capturedAt = (options.now ?? (() => new Date()))().toISOString();
  writeManifest(
    workspacePath,
    CapturedDocumentManifest.parse({
      ...manifest,
      capturedAt,
      entries,
    }),
  );
  return { ok: true, record, manifestPath: CAPTURED_MANIFEST_PATH, repeated: false };
}

/**
 * How a packet cites one captured source so that the Lead accepts the packet
 * and claim verification confirms it (PB-069): the source record to embed
 * unchanged, and the locator prefix to which `line:<n>` (text) or
 * `page:<n>` (PDF) is appended. The same form tests/evidence/
 * captured-sources.test.ts verifies.
 */
export function captureCitation(
  record: CapturedSourceRecordType,
  taskId: string,
): Record<string, unknown> {
  const source = capturedSourceRecord(record, taskId);
  return {
    source,
    locatorPrefix: `${documentRef({ documentId: record.documentId, sha256: record.sha256 })};`,
    locatorForm: contentTypeToFormat(record.contentType) === 'pdf' ? 'page:<n>' : 'line:<n>',
  };
}

/** The error a failed capture fails the tool call with: a run limit is
 * told to the model (it is application text and says what to do); any
 * other failure stays a plain error, reported as fixed text. */
function captureFailure(outcome: { reason: string; limit?: true }): Error {
  return outcome.limit === true
    ? new ModelFacingToolError(
        `${outcome.reason}. This is a run limit, not a site problem: do not retry; ` +
          'answer from the sources already captured',
      )
    : new Error(outcome.reason);
}

/** Read the task's saved-search-pages record, or an empty one. */
export function readCapturedSearchManifest(
  workspacePath: string,
  taskId: string,
): CapturedSearchManifest {
  const path = join(resolve(workspacePath), CAPTURED_SEARCH_MANIFEST_PATH);
  if (!existsSync(path)) {
    return { formatVersion: 'captured-search-pages-1', taskId, entries: [] };
  }
  return CapturedSearchManifest.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/**
 * Save one search results page apart from the citable sources (see
 * CAPTURED_SEARCH_DIR): content-addressed, recorded, and bounded by
 * `maxSearchPages` and `maxBytesPerSource`, never by `maxSources`.
 */
export function captureSearchPage(
  workspacePath: string,
  taskId: string,
  input: CaptureInput,
  options: CaptureOptions = {},
):
  | { ok: true; page: CapturedSearchPage; documentId: string; repeated: boolean }
  | { ok: false; reason: string; limit?: true } {
  const limits = CaptureLimits.parse(options.limits ?? {});
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  const documentId = `search-${sha256.slice(0, 16)}`;
  const manifest = readCapturedSearchManifest(workspacePath, taskId);
  if (manifest.taskId !== taskId) {
    return { ok: false, reason: 'the existing search-page record belongs to another task' };
  }
  const existing = manifest.entries.find((entry) => entry.sha256 === sha256);
  if (existing !== undefined) return { ok: true, page: existing, documentId, repeated: true };
  if (manifest.entries.length >= limits.maxSearchPages) {
    return {
      ok: false,
      reason: `saving would exceed the per-task limit of ${limits.maxSearchPages} search pages; nothing was saved`,
      limit: true,
    };
  }
  if (input.bytes.byteLength > limits.maxBytesPerSource) {
    return {
      ok: false,
      reason: `the payload exceeds the ${limits.maxBytesPerSource}-byte capture limit; nothing was saved`,
      limit: true,
    };
  }
  const base = input.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const extension = base.includes('html') ? 'html' : base === 'application/json' ? 'json' : 'txt';
  const parsed = CapturedSearchPage.safeParse({
    url: input.url,
    finalUrl: input.finalUrl,
    retrievedAt: input.fetchedAt,
    contentType: input.contentType,
    sizeBytes: input.bytes.byteLength,
    sha256,
    storedPath: `${CAPTURED_SEARCH_DIR}/${sha256}.${extension}`,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      reason: `the search-page record failed validation (${issue?.path.join('.') ?? 'record'}): nothing was saved`,
    };
  }
  const page = parsed.data;
  const target = join(resolve(workspacePath), page.storedPath);
  mkdirSync(dirname(target), { recursive: true });
  if (!existsSync(target)) {
    const temp = `${target}.${randomUUID()}.tmp`;
    writeFileSyncFsynced(temp, input.bytes);
    renameSync(temp, target);
  }
  const next = CapturedSearchManifest.parse({ ...manifest, entries: [...manifest.entries, page] });
  const manifestTarget = join(resolve(workspacePath), CAPTURED_SEARCH_MANIFEST_PATH);
  const temp = `${manifestTarget}.${randomUUID()}.tmp`;
  writeFileSyncFsynced(temp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(temp, manifestTarget);
  return { ok: true, page, documentId, repeated: false };
}

/** The PB-063 capture sink backed by this store: it returns only after the
 * bytes are on disk and recorded, so tools never return unsaved content.
 * The receipt names the saved copy and how to cite it (PB-069). */
export function captureSink(
  workspacePath: string,
  taskId: string,
  meta: {
    displayName?: (capture: GuardedCapture) => string | undefined;
    publisher?: string;
    asOf?: IsoDate;
    licence?: string;
  } = {},
  options: CaptureOptions = {},
): (capture: GuardedCapture) => Promise<CaptureReceipt> {
  return async (capture: GuardedCapture) => {
    // The guard only delivers fetched captures, whose content type is
    // known; a null here fails capture honestly as unextractable.
    const input: CaptureInput = {
      bytes: capture.bytes,
      url: capture.requestedUrl,
      finalUrl: capture.finalUrl,
      contentType: capture.contentType ?? 'unknown',
      fetchedAt: capture.fetchedAt,
    };
    const displayName = meta.displayName?.(capture);
    if (displayName !== undefined) input.displayName = displayName;
    if (meta.publisher !== undefined) input.publisher = meta.publisher;
    if (meta.asOf !== undefined) input.asOf = meta.asOf;
    if (meta.licence !== undefined) input.licence = meta.licence;
    if (capture.kind === 'web-search') {
      const saved = captureSearchPage(workspacePath, taskId, input, options);
      if (!saved.ok) throw captureFailure(saved);
      return {
        storedPath: saved.page.storedPath,
        documentId: saved.documentId,
        sha256: saved.page.sha256,
      };
    }
    const outcome = captureSource(workspacePath, taskId, input, options);
    if (!outcome.ok) throw captureFailure(outcome);
    return {
      storedPath: outcome.record.storedPath,
      documentId: outcome.record.documentId,
      sha256: outcome.record.sha256,
      cite: captureCitation(outcome.record, taskId),
    };
  };
}

// ─── Hand-supplied sources (PB-076) ──────────────────────────────────────────

/** The content type implied by a saved file's extension; null when the
 * extension maps to nothing capture accepts. */
const EXTENSION_CONTENT_TYPES: readonly { suffixes: string[]; contentType: string }[] = [
  { suffixes: ['.pdf'], contentType: 'application/pdf' },
  { suffixes: ['.html', '.htm'], contentType: 'text/html' },
  { suffixes: ['.xhtml'], contentType: 'application/xhtml+xml' },
  { suffixes: ['.md', '.markdown'], contentType: 'text/markdown' },
  { suffixes: ['.csv'], contentType: 'text/csv' },
  { suffixes: ['.json'], contentType: 'application/json' },
  { suffixes: ['.xml'], contentType: 'application/xml' },
  { suffixes: ['.txt'], contentType: 'text/plain' },
];

export function contentTypeForExtension(fileName: string): string | null {
  const lower = fileName.toLowerCase();
  const match = EXTENSION_CONTENT_TYPES.find((entry) =>
    entry.suffixes.some((suffix) => lower.endsWith(suffix)),
  );
  return match?.contentType ?? null;
}

/** What supplying a document by hand declares: the file a person saved in
 * a browser, its original URL, who supplied it, and (implicitly) now. */
export interface SuppliedSourceInput {
  /** Absolute path of the file the person saved. */
  filePath: string;
  /** The original URL the bytes came from. */
  url: string;
  /** Who supplied it (a name or handle; recorded verbatim). */
  suppliedBy: string;
  /** How it was supplied (default "supplied by hand"). A request document
   * is "supplied with the request", and may carry a `urn:` URL when the
   * request names no web address for it. */
  how?: SuppliedHow;
  /** The content type when the extension is ambiguous; derived from the
   * file extension otherwise. */
  contentType?: string;
  displayName?: string;
  publisher?: string;
  asOf?: IsoDate;
  licence?: string;
}

export type SuppliedSourceOutcome =
  | { ok: true; record: CapturedSourceRecordType; manifestPath: string; repeated: boolean }
  | { ok: false; reason: string };

/**
 * Add a document a person saved in a browser to the workspace as a
 * captured source (PB-076). The bytes go through the same content-
 * addressed store as a fetch, so extraction and verification treat the
 * copy exactly like a captured page; the record carries the original URL,
 * the words "supplied by hand", who supplied it, and when — and its
 * retrieval time is the saved file's modification time, the same
 * convention the Sanger bundle used. Identical bytes are stored once: a
 * repeat of an earlier capture (by fetch or by hand) returns the existing
 * record with `repeated`.
 */
export function addSuppliedSource(
  workspacePath: string,
  taskId: string,
  input: SuppliedSourceInput,
  options: CaptureOptions = {},
): SuppliedSourceOutcome {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(input.filePath);
  } catch (cause) {
    return {
      ok: false,
      reason: `cannot read the supplied file ${input.filePath}: ${
        cause instanceof Error ? cause.message : String(cause)
      }; nothing was saved`,
    };
  }
  let retrievedAt: string;
  try {
    retrievedAt = statSync(input.filePath).mtime.toISOString();
  } catch {
    retrievedAt = (options.now ?? (() => new Date()))().toISOString();
  }
  const contentType = input.contentType ?? contentTypeForExtension(input.filePath);
  if (contentType === null) {
    return {
      ok: false,
      reason:
        'the supplied file has an extension capture does not accept (pdf, html, xhtml, ' +
        'md, csv, json, xml, txt); nothing was saved',
    };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.url);
  } catch {
    return {
      ok: false,
      reason: `the original URL "${input.url}" does not parse; nothing was saved`,
    };
  }
  const how: SuppliedHow = input.how ?? 'supplied by hand';
  const requestUrn = how === 'supplied with the request' && parsedUrl.protocol === 'urn:';
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:' && !requestUrn) {
    return {
      ok: false,
      reason: `the original URL must be http(s), got ${parsedUrl.protocol}; nothing was saved`,
    };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, reason: 'the supplied file is empty; nothing was saved' };
  }
  const suppliedAt = (options.now ?? (() => new Date()))().toISOString();
  const outcome = captureSource(
    workspacePath,
    taskId,
    {
      bytes,
      url: input.url.slice(0, 2048),
      finalUrl: input.url.slice(0, 2048),
      contentType,
      fetchedAt: retrievedAt,
      displayName: input.displayName ?? basename(input.filePath).slice(0, 256),
      ...(input.publisher !== undefined ? { publisher: input.publisher } : {}),
      ...(input.asOf !== undefined ? { asOf: input.asOf } : {}),
      ...(input.licence !== undefined ? { licence: input.licence } : {}),
      supplied: { how, by: input.suppliedBy.slice(0, 128), at: suppliedAt },
    },
    options,
  );
  return outcome;
}

// ─── Request documents (readable by Lead agents) ─────────────────────────────

/** Who the record names as having supplied a request document. */
export const REQUEST_DOCUMENT_SUPPLIER = 'the research request';

/** The URL a request document is recorded under: the reference's own
 * http(s) `url` when the request gives one, else a `urn:` naming the
 * request document (it was never fetched from the web). */
export function requestDocumentUrl(
  reference: Record<string, unknown> | undefined,
  documentId: string,
): string {
  const given = reference?.url;
  if (typeof given === 'string') {
    try {
      const parsed = new URL(given);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return given;
    } catch {
      // Not a URL; fall back to the urn.
    }
  }
  return `urn:prebreak:request-document:${encodeURIComponent(documentId)}`;
}

export interface RequestDocumentRegistration {
  /** Request document ids now readable at a captured path. */
  registered: { documentId: string; storedPath: string; repeated: boolean }[];
  /** Request documents not registered, and why (unavailable at intake,
   * changed since intake, refused by the store). */
  skipped: { documentId: string; reason: string }[];
}

/**
 * Register each available request document in the workspace's captured
 * manifest as a "supplied with the request" copy, so Lead agents can `read`
 * it (a PDF by page) and cite it through the same captured-source flow
 * claim verification confirms. Uses the PB-076 supply path
 * (`addSuppliedSource`). Bytes are checked against the intake manifest's
 * sha256 first — a document that changed since intake is skipped, never
 * registered under the request's name. Idempotent: identical bytes are
 * stored once and a repeat returns the existing record.
 */
export function registerRequestDocuments(
  workspacePath: string,
  taskId: string,
  input: {
    manifest: Pick<DocumentManifest, 'entries'>;
    request: Pick<ResearchRequest, 'documents'>;
    bundleRoot: string;
  },
  options: CaptureOptions = {},
): RequestDocumentRegistration {
  const result: RequestDocumentRegistration = { registered: [], skipped: [] };
  const root = resolve(input.bundleRoot);
  for (const entry of input.manifest.entries) {
    const skip = (reason: string) => result.skipped.push({ documentId: entry.documentId, reason });
    if (entry.status !== 'available' || entry.sha256 === null) {
      skip(`the document was ${entry.status} at intake`);
      continue;
    }
    const filePath = resolve(root, entry.normalizedPath);
    if (!filePath.startsWith(`${root}${sep}`)) {
      skip('the document path resolves outside the input bundle');
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(filePath);
    } catch (cause) {
      skip(`cannot read the document: ${cause instanceof Error ? cause.message : String(cause)}`);
      continue;
    }
    if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
      skip('the document changed since intake (its sha256 no longer matches the manifest)');
      continue;
    }
    const reference = input.request.documents.find((doc) => doc.id === entry.documentId) as
      Record<string, unknown> | undefined;
    const outcome = addSuppliedSource(
      workspacePath,
      taskId,
      {
        filePath,
        url: requestDocumentUrl(reference, entry.documentId),
        suppliedBy: REQUEST_DOCUMENT_SUPPLIER,
        how: 'supplied with the request',
        displayName: entry.displayName.slice(0, 256),
      },
      options,
    );
    if (!outcome.ok) {
      skip(outcome.reason);
      continue;
    }
    result.registered.push({
      documentId: entry.documentId,
      storedPath: outcome.record.storedPath,
      repeated: outcome.repeated,
    });
  }
  return result;
}
