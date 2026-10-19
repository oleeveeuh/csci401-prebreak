/**
 * PB-009: builds the internal document manifest from PB-008-validated input.
 *
 * Read-only over the caller's input bundle: entries are produced by resolving,
 * opening, and hashing referenced files. Nothing is copied, extracted, or
 * written, and no byte outside the input-bundle root is ever read — a
 * reference that resolves outside the root (for example through a symlink or
 * junction) becomes a visible `outside-root` entry instead.
 *
 * A declared format is verified against the bytes that were read (identity
 * checks only — a %PDF- header, parseable JSON, no NUL bytes in text); a
 * contradiction is recorded as `corrupt`, never silently accepted as the
 * declared format.
 *
 * Availability problems stay visible as entries with statuses; unsafe path
 * text is rejected outright, mirroring PB-008's all-or-nothing intake rule.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
} from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  DocumentManifest,
  type DocumentFormat,
  type DocumentManifestEntry,
  type DocumentStatus,
} from '../schemas/document-manifest.js';
import {
  RequestId,
  ResearchDocumentReference,
  ResearchRequest,
  zodIssuesToErrors,
} from '../schemas/research-request.js';
// One shared error renderer for artifact-bound reasons; aliased to keep the
// historical call sites readable.
import { describeError as describe } from './task-artifacts.js';

/**
 * Structured manifest outcome. Like validateResearchRequest, this API never
 * throws for validation or filesystem conditions: unsafe input and unusable
 * roots return every issue with its path, and per-document availability
 * problems become manifest entries instead of errors.
 */
export type DocumentManifestResult =
  | { ok: true; manifest: DocumentManifest }
  | {
      ok: false;
      errors: ReadonlyArray<{ path: ReadonlyArray<string | number>; message: string }>;
    };

export interface DocumentManifestOptions {
  /** Injectable clock for deterministic tests; defaults to the current time. */
  now?: () => Date;
  /**
   * Most bytes the builder will read for one document. A larger file is
   * recorded as `unreadable` with no size or hash, rather than buffering it
   * whole; defaults to 64 MiB. Lower it in tests to exercise the bound.
   */
  maxBytes?: number;
}

/** Default per-document read bound (64 MiB); see DocumentManifestOptions. */
export const DEFAULT_MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;

/** Document inputs without a full request, under PB-008's identity rules. */
const DocumentInputs = z
  .strictObject({
    taskId: RequestId,
    documents: z.array(ResearchDocumentReference),
  })
  .superRefine((inputs, ctx) => {
    const seen = new Set<string>();
    inputs.documents.forEach((document, index) => {
      if (seen.has(document.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['documents', index, 'id'],
          message: `duplicate document ID: ${document.id}`,
        });
      }
      seen.add(document.id);
    });
  });

/** The same root rule as workspace intake: absolute, no textual .. segments. */
function resolveInputBundleRoot(root: string): { realRoot: string } | { error: string } {
  if (!isAbsolute(root) || root.split(/[\\/]/).includes('..')) {
    return { error: 'input-bundle root must be absolute and contain no .. segments' };
  }
  let stat: Stats;
  try {
    stat = statSync(root);
  } catch (cause) {
    return { error: `cannot access input-bundle root ${root}: ${describe(cause)}` };
  }
  if (!stat.isDirectory()) {
    return { error: `input-bundle root ${root} is not a directory` };
  }
  // Compare realpath-to-realpath so container and /tmp-style symlinks in the
  // root itself do not look like escapes. Guarded like every other
  // filesystem call here: the API never throws for filesystem conditions.
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (cause) {
    return { error: `cannot resolve input-bundle root ${root}: ${describe(cause)}` };
  }
  return { realRoot };
}

/** True when a resolved path is not inside the real root (symlink-escape guard). */
function escapesRoot(realRoot: string, resolved: string): boolean {
  const rel = relative(realRoot, resolved);
  return isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`);
}

const EXTENSION_FORMATS: Readonly<Record<string, DocumentFormat>> = {
  pdf: 'pdf',
  txt: 'text',
  md: 'markdown',
  markdown: 'markdown',
  json: 'json',
  csv: 'csv',
};

function detectFormat(originalPath: string): DocumentFormat | null {
  const fileName = originalPath.split('/').at(-1) ?? '';
  const extension = fileName.includes('.') ? (fileName.split('.').at(-1) ?? '') : '';
  return EXTENSION_FORMATS[extension.toLowerCase()] ?? null;
}

type FormatVerification = { ok: true } | { ok: false; reason: string };

/**
 * Verify a declared format against the bytes actually read. These are
 * identity checks, not content inspection: a PDF must carry its %PDF- header,
 * JSON must parse, and text-family formats must not be binary. Verification
 * never extracts or interprets document content; a contradiction is the
 * caller's (or uploader's) format claim failing, recorded as `corrupt`
 * instead of silently accepting a label the bytes refute.
 */
function verifyFormatClaim(format: DocumentFormat, bytes: Buffer): FormatVerification {
  switch (format) {
    case 'pdf': {
      // Out-of-spec writers sometimes precede the header with junk, so scan
      // the first 1024 bytes rather than requiring an exact prefix.
      return bytes.subarray(0, 1024).includes('%PDF-')
        ? { ok: true }
        : { ok: false, reason: 'declares format pdf but the bytes carry no %PDF- header' };
    }
    case 'json': {
      // A leading BOM is a Windows-tool artifact, not a JSON failure.
      const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
      try {
        JSON.parse(text);
        return { ok: true };
      } catch (cause) {
        return {
          ok: false,
          reason: `declares format json but the text does not parse: ${describe(cause)}`,
        };
      }
    }
    default: {
      // text/markdown/csv have no magic bytes; refuse only clear binary
      // payloads (NUL bytes appear in essentially every binary format). This
      // is a heuristic, never a character-encoding verdict.
      return bytes.includes(0)
        ? {
            ok: false,
            reason: `declares format ${format} but the bytes contain NUL, indicating binary data`,
          }
        : { ok: true };
    }
  }
}

/**
 * Canonical workspace-relative form of an already-validated path. Validation
 * refuses '', '.', and '..' segments, so this reconstruction cannot turn a
 * rejected path into an accepted one; the untouched original is kept beside it.
 */
function normalizeInputBundlePath(originalPath: string): string {
  return originalPath
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
}

const identity = (reference: DocumentReference) => ({
  documentId: reference.id,
  displayName: reference.name,
  originalPath: reference.path,
  normalizedPath: normalizeInputBundlePath(reference.path),
});

type DocumentReference = z.infer<typeof ResearchDocumentReference>;

const unavailable = (
  reference: DocumentReference,
  status: DocumentStatus,
  reason: string,
): DocumentManifestEntry => ({
  ...identity(reference),
  status,
  reason,
  sizeBytes: null,
  sha256: null,
  format: null,
});

/**
 * Read the open descriptor in chunks, refusing to buffer more than the
 * per-document bound. Oversize is a refusal, not a truncated read: nothing
 * is returned, so the entry cannot claim a size or hash for bytes the
 * builder chose not to read.
 */
function readBounded(fd: number, maxBytes: number): { bytes: Buffer } | { reason: string } {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunk = Buffer.alloc(1024 * 1024);
  for (;;) {
    const read = readSync(fd, chunk, 0, chunk.length, null);
    if (read === 0) return { bytes: Buffer.concat(chunks) };
    total += read;
    if (total > maxBytes) {
      return {
        reason: `the document exceeds the ${maxBytes}-byte read limit; its bytes were not recorded`,
      };
    }
    chunks.push(Buffer.from(chunk.subarray(0, read)));
  }
}

/**
 * Read the referenced file through a single descriptor. The regular-file
 * check, byte size, and hash all describe the same opened file, so a path
 * swapped after opening cannot change what the hash describes.
 */
function readDocumentBytes(
  realPath: string,
  maxBytes: number,
): { bytes: Buffer } | { status: DocumentStatus; reason: string } {
  let fd: number;
  try {
    fd = openSync(realPath, 'r');
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return code === 'ENOENT'
      ? { status: 'missing', reason: 'file disappeared before it could be opened' }
      : { status: 'unreadable', reason: `cannot open the referenced file: ${describe(cause)}` };
  }
  try {
    if (!fstatSync(fd).isFile()) {
      return { status: 'unreadable', reason: 'referenced path is not a regular file' };
    }
    const read = readBounded(fd, maxBytes);
    return 'reason' in read ? { status: 'unreadable', reason: read.reason } : { bytes: read.bytes };
  } catch (cause) {
    return { status: 'unreadable', reason: `cannot read the referenced file: ${describe(cause)}` };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // The builder promises never to throw for filesystem conditions, and a
      // close failure says nothing about the bytes already read (or about the
      // read failure already being returned): swallow it. The descriptor is
      // never reused either way.
    }
  }
}

export function readReferencedDocument(
  reference: DocumentReference,
  realRoot: string,
  maxBytes: number,
): { bytes: Buffer } | { status: DocumentStatus; reason: string } {
  ResearchDocumentReference.parse(reference);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    return { status: 'unreadable', reason: 'invalid document byte limit' };
  }
  const checkedRoot = resolveInputBundleRoot(realRoot);
  if ('error' in checkedRoot) return { status: 'unreadable', reason: checkedRoot.error };
  realRoot = checkedRoot.realRoot;
  const candidate = resolve(realRoot, reference.path);
  let realPath: string;
  try {
    realPath = realpathSync(candidate);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return {
      status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable',
      reason:
        code === 'ENOENT'
          ? 'no file at the referenced path'
          : code === 'ENOTDIR'
            ? 'a path component is not a directory, so no file can exist there'
            : `cannot resolve the referenced path: ${describe(cause)}`,
    };
  }
  if (escapesRoot(realRoot, realPath)) {
    return {
      status: 'outside-root',
      reason: 'resolves outside the input-bundle root; contents not read',
    };
  }
  // Stat before opening so a fifo or device cannot block the open; the
  // descriptor's own fstat re-checks the file type below.
  let stat: Stats;
  try {
    stat = statSync(realPath);
  } catch (cause) {
    return { status: 'unreadable', reason: `cannot stat the referenced file: ${describe(cause)}` };
  }
  if (!stat.isFile()) {
    return { status: 'unreadable', reason: 'referenced path is not a regular file' };
  }
  return readDocumentBytes(realPath, maxBytes);
}

function inspectDocument(
  reference: DocumentReference,
  realRoot: string,
  maxBytes: number,
): DocumentManifestEntry {
  const read = readReferencedDocument(reference, realRoot, maxBytes);
  if ('status' in read) {
    return unavailable(reference, read.status, read.reason);
  }
  const bytes = read.bytes;
  const format = detectFormat(reference.path);
  // An unrecognized extension is recorded as unsupported rather than
  // pretending the format is known; a recognized one is verified against the
  // bytes, and a contradicted claim becomes corrupt — never silently the
  // declared format.
  const verification: FormatVerification =
    format === null ? { ok: true } : verifyFormatClaim(format, bytes);
  return {
    ...identity(reference),
    status: format === null ? 'unsupported' : verification.ok ? 'available' : 'corrupt',
    reason: verification.ok ? null : verification.reason,
    sizeBytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    format: verification.ok ? format : null,
  };
}

/**
 * Build a manifest from document inputs ({ taskId, documents }) and an
 * absolute input-bundle root. The inputs are validated with PB-008's own
 * document rules, so unsafe paths are rejected here exactly as they are at
 * intake, before any filesystem access.
 */
export function buildDocumentManifestFromDocuments(
  inputs: unknown,
  inputBundleRoot: string,
  options: DocumentManifestOptions = {},
): DocumentManifestResult {
  const parsedInputs = DocumentInputs.safeParse(inputs);
  if (!parsedInputs.success) return { ok: false, errors: zodIssuesToErrors(parsedInputs.error) };
  const root = resolveInputBundleRoot(inputBundleRoot);
  if ('error' in root) {
    return { ok: false, errors: [{ path: ['inputBundleRoot'], message: root.error }] };
  }
  const manifest: DocumentManifest = {
    taskId: parsedInputs.data.taskId,
    pathBase: 'caller-input-bundle',
    entries: parsedInputs.data.documents.map((reference) =>
      inspectDocument(reference, root.realRoot, options.maxBytes ?? DEFAULT_MAX_DOCUMENT_BYTES),
    ),
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
  };
  // Re-validate the assembled manifest: a builder regression becomes a
  // failed build instead of a fabricated artifact (the schema refuses
  // entries that claim hashes for bytes they did not read).
  const validated = DocumentManifest.safeParse(manifest);
  return validated.success
    ? { ok: true, manifest: validated.data }
    : { ok: false, errors: zodIssuesToErrors(validated.error) };
}

/**
 * Build a manifest from a PB-008 research request. The request is
 * re-validated (parsing is cheap and preserves every supplied value) so a
 * caller's "validated" claim cannot smuggle in unsafe document paths.
 */
export function buildDocumentManifestFromRequest(
  request: unknown,
  inputBundleRoot: string,
  options: DocumentManifestOptions = {},
): DocumentManifestResult {
  const parsed = ResearchRequest.safeParse(request);
  if (!parsed.success) return { ok: false, errors: zodIssuesToErrors(parsed.error) };
  return buildDocumentManifestFromDocuments(
    { taskId: parsed.data.taskId, documents: parsed.data.documents },
    inputBundleRoot,
    options,
  );
}
