/**
 * PB-009: builds the internal document manifest from PB-008-validated input.
 *
 * Read-only over the caller's input bundle: entries are produced by resolving,
 * stat-ing, and hashing referenced files. Nothing is copied, extracted, or
 * written, and no byte outside the input-bundle root is ever read — a
 * reference that resolves outside the root (for example through a symlink)
 * becomes a visible `outside-root` entry instead.
 *
 * Availability problems stay visible as entries with statuses; unsafe path
 * text is rejected outright, mirroring PB-008's all-or-nothing intake rule.
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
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
} from '../schemas/research-request.js';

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
}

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

type ManifestErrors = Extract<DocumentManifestResult, { ok: false }>;

const describe = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const issuesToErrors = (error: z.ZodError): ManifestErrors => ({
  ok: false,
  errors: error.issues.map((issue) => ({
    path: issue.path.map((segment) => (typeof segment === 'symbol' ? String(segment) : segment)),
    message: issue.message,
  })),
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
  // root itself do not look like escapes.
  return { realRoot: realpathSync(root) };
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

function inspectDocument(reference: DocumentReference, realRoot: string): DocumentManifestEntry {
  const candidate = resolve(realRoot, reference.path);
  let realPath: string;
  try {
    realPath = realpathSync(candidate);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return unavailable(
      reference,
      'missing',
      code === 'ENOENT'
        ? 'no file at the referenced path'
        : `cannot resolve the referenced path: ${describe(cause)}`,
    );
  }
  if (escapesRoot(realRoot, realPath)) {
    return unavailable(
      reference,
      'outside-root',
      'resolves outside the input-bundle root; contents not read',
    );
  }
  let stat: Stats;
  try {
    stat = statSync(realPath);
  } catch (cause) {
    return unavailable(
      reference,
      'unreadable',
      `cannot stat the referenced file: ${describe(cause)}`,
    );
  }
  if (!stat.isFile()) {
    return unavailable(reference, 'unreadable', 'referenced path is not a regular file');
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(realPath);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return unavailable(
      reference,
      code === 'ENOENT' ? 'missing' : 'unreadable',
      `${code === 'ENOENT' ? 'file disappeared before it could be read' : 'cannot read the referenced file'}: ${describe(cause)}`,
    );
  }
  const format = detectFormat(reference.path);
  return {
    ...identity(reference),
    // An unrecognized extension is recorded as unsupported rather than
    // pretending the format is known; the bytes are still hashed so later
    // stages can re-identify the file without re-reading it.
    status: format === null ? 'unsupported' : 'available',
    reason: null,
    sizeBytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    format,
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
  if (!parsedInputs.success) return issuesToErrors(parsedInputs.error);
  const root = resolveInputBundleRoot(inputBundleRoot);
  if ('error' in root) {
    return { ok: false, errors: [{ path: ['inputBundleRoot'], message: root.error }] };
  }
  const manifest: DocumentManifest = {
    taskId: parsedInputs.data.taskId,
    pathBase: 'caller-input-bundle',
    entries: parsedInputs.data.documents.map((reference) =>
      inspectDocument(reference, root.realRoot),
    ),
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
  };
  // Re-validate the assembled manifest: a builder regression becomes a
  // failed build instead of a fabricated artifact (the schema refuses
  // entries that claim hashes for bytes they did not read).
  const validated = DocumentManifest.safeParse(manifest);
  return validated.success
    ? { ok: true, manifest: validated.data }
    : issuesToErrors(validated.error);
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
  if (!parsed.success) return issuesToErrors(parsed.error);
  return buildDocumentManifestFromDocuments(
    { taskId: parsed.data.taskId, documents: parsed.data.documents },
    inputBundleRoot,
    options,
  );
}
