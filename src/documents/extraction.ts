/** PB-020: derived text, bound to the exact PB-009 manifest bytes. */
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Worker } from 'node:worker_threads';
import { decodeTextBytes } from './text-decoding.js';
import { readableText } from './html-text.js';
import { z } from 'zod';
import { DocumentManifestEntry, type DocumentManifest } from '../schemas/document-manifest.js';
import { RequestId } from '../schemas/research-request.js';
import {
  CAPTURED_MANIFEST_PATH,
  CapturedDocumentManifest,
  capturedManifestEntry,
} from '../schemas/source-capture.js';
import {
  DEFAULT_MAX_DOCUMENT_BYTES,
  readReferencedDocument,
} from '../orchestration/document-manifest.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifact,
  readArtifactJson,
  readHashBoundArtifact,
  readTaskContext,
} from '../orchestration/task-artifacts.js';

const Outcome = z.enum([
  'success',
  'empty',
  'missing',
  'unreadable',
  'outside-root',
  'unsupported',
  'corrupt',
  'encrypted',
  'ocr-needed',
  'source-changed',
  'limit-exceeded',
]);
const Page = z.strictObject({
  page: z.number().int().positive(),
  text: z.string(),
  outcome: z.enum(['success', 'empty', 'ocr-needed']),
});
const PdfResult = z.strictObject({
  status: Outcome,
  reason: z.string().nullable(),
  pages: z.array(Page),
  version: z.string(),
});
export const ExtractionLimits = z.strictObject({
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(DEFAULT_MAX_DOCUMENT_BYTES)
    .default(DEFAULT_MAX_DOCUMENT_BYTES),
  maxPages: z.number().int().min(1).max(500).default(100),
  maxCharacters: z.number().int().min(1).max(1_000_000).default(1_000_000),
  maxSegments: z.number().int().min(1).max(20_000).default(10_000),
  timeoutMs: z.number().int().min(1).max(30_000).default(10_000),
});
export type ExtractionOptions = z.input<typeof ExtractionLimits>;
const Segment = z.strictObject({
  id: z.string(),
  text: z.string(),
  page: z.number().int().positive().optional(),
  line: z.number().int().positive().optional(),
});
export const DocumentExtraction = z.strictObject({
  baseline: DocumentManifestEntry,
  status: Outcome,
  attempted: z.boolean(),
  reason: z.string().nullable(),
  observedSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  method: z.strictObject({
    /** `charset-lines`: text in a legacy encoding, named in `version` (code review fix).
     * `html-text`: an HTML page's readable text (html-text.ts), its encoding
     * in `version` as `1:<encoding>`. */
    name: z.enum(['none', 'utf8-lines', 'charset-lines', 'html-text', 'pdfjs-text']),
    version: z.string(),
    adapterVersion: z.literal(1),
  }),
  segments: z.array(Segment),
  pages: z.array(Page.omit({ text: true })),
});
export type DocumentExtraction = z.infer<typeof DocumentExtraction>;
const ExtractionSnapshot = z.strictObject({
  formatVersion: z.literal('document-extraction-1'),
  taskId: RequestId,
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  limits: ExtractionLimits,
  results: z.array(DocumentExtraction),
  /**
   * PB-064: when the run captured sources, their run-time manifest binds
   * the snapshot's `captured` results (every baseline equals its record and
   * the hash covers it exactly as `manifestSha256` covers `results`).
   * Absent for a pre-run-only extraction.
   */
  capturedManifestSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /** Present exactly when `capturedManifestSha256` is; omitted (never an
   * empty array) so a run that captured nothing reproduces byte-for-byte
   * the snapshots published before PB-064. */
  captured: z.array(DocumentExtraction).optional(),
});

async function parsePdf(
  bytes: Buffer,
  limits: z.output<typeof ExtractionLimits>,
): Promise<z.infer<typeof PdfResult>> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./pdf-worker.mjs', import.meta.url), {
        workerData: { bytes, limits },
        resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 },
      });
    } catch (error) {
      resolve({
        status: 'unreadable',
        reason: `PDF worker could not start: ${String(error)}`,
        pages: [],
        version: '6.4.299',
      });
      return;
    }
    let settled = false;
    const finish = (result: z.infer<typeof PdfResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(result);
    };
    const timer = setTimeout(
      () =>
        finish({
          status: 'limit-exceeded',
          reason: 'PDF worker time limit exceeded',
          pages: [],
          version: '6.4.299',
        }),
      limits.timeoutMs,
    );
    worker.once('message', (message: unknown) => {
      const parsed = PdfResult.safeParse(message);
      finish(
        parsed.success
          ? parsed.data
          : {
              status: 'unreadable',
              reason: 'Invalid PDF worker response',
              pages: [],
              version: '6.4.299',
            },
      );
    });
    worker.once('error', (error) =>
      finish({
        status: 'unreadable',
        reason: `PDF worker failed: ${String(error)}`,
        pages: [],
        version: '6.4.299',
      }),
    );
    worker.once('exit', (code) => {
      if (!settled)
        finish({
          status: 'unreadable',
          reason: `PDF worker exited before result (${code})`,
          pages: [],
          version: '6.4.299',
        });
    });
  });
}

export async function extractDocument(
  entryInput: unknown,
  inputBundleRoot: string,
  options: ExtractionOptions = {},
): Promise<DocumentExtraction> {
  const baseline = DocumentManifestEntry.parse(entryInput);
  const limits = ExtractionLimits.parse(options);
  let result: DocumentExtraction = {
    baseline,
    status: 'unreadable',
    attempted: false,
    reason: null,
    observedSha256: null,
    method: { name: 'none', version: '1', adapterVersion: 1 },
    segments: [],
    pages: [],
  };
  const fail = (status: DocumentExtraction['status'], reason: string): DocumentExtraction =>
    DocumentExtraction.parse({ ...result, status, reason, segments: [], pages: [] });
  if (baseline.status !== 'available')
    return fail(
      baseline.status,
      baseline.reason ?? 'Manifest format is unsupported; extraction was not attempted.',
    );
  let root: string;
  try {
    if (!isAbsolute(inputBundleRoot) || inputBundleRoot.split(/[\\/]/).includes('..'))
      throw new Error('input-bundle root must be absolute without traversal');
    root = realpathSync(inputBundleRoot);
  } catch (error) {
    return fail('unreadable', String(error));
  }
  const read = readReferencedDocument(
    { id: baseline.documentId, name: baseline.displayName, path: baseline.normalizedPath },
    root,
    limits.maxBytes,
  );
  if (!('bytes' in read))
    return fail(read.status === 'available' ? 'unreadable' : read.status, read.reason);
  const bytes = read.bytes;
  result.observedSha256 = artifactHash(bytes);
  if (result.observedSha256 !== baseline.sha256 || bytes.length !== baseline.sizeBytes)
    return fail(
      'source-changed',
      'Source bytes differ from the immutable manifest; create a new intake baseline before extracting changed documents.',
    );
  result.attempted = true;
  const segment = (text: string, where: { page: number } | { line: number }) => ({
    id: `segment-${artifactHash(canonicalJson({ documentId: baseline.documentId, sha256: baseline.sha256, method: result.method, ...where }))}`,
    text,
    ...where,
  });
  if (baseline.format === 'pdf') {
    result.method = { name: 'pdfjs-text', version: '6.4.299', adapterVersion: 1 };
    const parsed = await parsePdf(bytes, limits);
    result = {
      ...result,
      status: parsed.status,
      reason: parsed.reason,
      method: { ...result.method, version: parsed.version },
      pages: parsed.pages.map(({ page, outcome }) => ({ page, outcome })),
      segments: parsed.pages
        .filter((p) => p.text.trim())
        .map((p) => segment(p.text, { page: p.page })),
    };
  } else {
    result.method = { name: 'utf8-lines', version: '1', adapterVersion: 1 };
    let text: string;
    let encoding: string;
    try {
      // The shared rule (text-decoding.ts): UTF-8, or for an HTML page its
      // declared or default legacy encoding.
      const decoded = decodeTextBytes(bytes);
      if (decoded === null) throw new Error('not valid UTF-8');
      text = decoded.text;
      encoding = decoded.encoding;
      if (decoded.encoding !== 'utf-8') {
        result.method = {
          name: 'charset-lines',
          version: `1:${decoded.encoding}`,
          adapterVersion: 1,
        };
      }
      if (text.includes('\0')) throw new Error('NUL bytes in text');
      if (baseline.format === 'json') JSON.parse(text);
    } catch (error) {
      return fail('corrupt', `Text is not valid UTF-8 or JSON: ${String(error)}`);
    }
    if (text.length > limits.maxCharacters)
      return fail('limit-exceeded', 'character limit exceeded');
    // An HTML page is segmented as its readable text, by the rule the
    // web_fetch and read tools show it with, so a line the model cites is
    // the line verified here. The bytes and their hash are unchanged.
    const readable = readableText(text);
    if (readable.html) {
      result.method = {
        name: 'html-text',
        version: `1:${encoding}`,
        adapterVersion: 1,
      };
      text = readable.text;
    }
    const lines = text.split(/\r\n|\n|\r/);
    if (lines.length > limits.maxSegments)
      return fail('limit-exceeded', 'line/segment limit exceeded');
    result.segments = text.trim() ? lines.map((line, i) => segment(line, { line: i + 1 })) : [];
    result.status = result.segments.length ? 'success' : 'empty';
  }
  if (result.segments.length > limits.maxSegments)
    return fail('limit-exceeded', 'segment limit exceeded');
  return DocumentExtraction.parse(result);
}

export async function extractWorkspaceDocuments(
  workspacePath: string,
  taskId: string,
  inputBundleRoot: string,
  options: ExtractionOptions & {
    /**
     * PB-064: also extract the task's captured sources, binding them to the
     * run-time manifest at `research/captured/manifest.json`. The snapshot
     * then carries a `captured` section whose entries verify the same way
     * as caller-supplied documents.
     */
    capturedManifestPath?: string;
  } = {},
) {
  const { root, manifest } = readTaskContext(workspacePath, taskId);
  const { capturedManifestPath, ...limitOptions } = options;
  const limits = ExtractionLimits.parse(limitOptions);
  if (manifest.entries.length > 100)
    throw new Error('initial extractor supports at most 100 documents per invocation');
  const results: DocumentExtraction[] = [];
  for (const entry of manifest.entries)
    results.push(await extractDocument(entry, inputBundleRoot, limits));
  // Captured sources are read from the WORKSPACE root (their storedPath is
  // workspace-relative), under the same limits; a payload whose bytes no
  // longer match its recorded hash fails here as `source-changed`.
  const captured: DocumentExtraction[] = [];
  let capturedManifestSha256: string | undefined;
  if (capturedManifestPath !== undefined) {
    const capturedManifest = CapturedDocumentManifest.parse(
      readArtifactJson(root, capturedManifestPath),
    );
    if (capturedManifest.taskId !== taskId)
      throw new Error('captured manifest belongs to another task');
    // The per-invocation bound covers intake AND captured documents.
    if (manifest.entries.length + capturedManifest.entries.length > 100)
      throw new Error('initial extractor supports at most 100 documents per invocation');
    for (const record of capturedManifest.entries) {
      const entry = capturedManifestEntry(record);
      captured.push(
        await extractDocument({ ...entry, originalPath: record.storedPath }, root, limits),
      );
    }
    capturedManifestSha256 = artifactHash(canonicalJson(capturedManifest));
  }
  // A run that captured nothing omits both fields, so its snapshot bytes
  // are exactly what pre-PB-064 runs published.
  const snapshot = ExtractionSnapshot.parse({
    formatVersion: 'document-extraction-1',
    taskId,
    manifestSha256: artifactHash(canonicalJson(manifest)),
    limits,
    results,
    ...(capturedManifestSha256 !== undefined ? { capturedManifestSha256, captured } : {}),
  });
  const bytes = canonicalJson(snapshot);
  const relativePath = `research/extractions/extraction-${artifactHash(bytes)}.json`;
  return { path: publishArtifact(root, relativePath, bytes), relativePath, results, captured };
}

export function readDocumentExtractions(
  workspacePath: string,
  taskId: string,
  relativePath: string,
) {
  const { root, manifest } = readTaskContext(workspacePath, taskId);
  return readDocumentExtractionsFromContext({ root, manifest }, taskId, relativePath);
}

/**
 * Same read against an already-validated task context, so chained stages
 * (PB-023) do not re-read and re-validate the whole workspace per artifact.
 * Intake and captured extractions come back as ONE array, so every
 * consumer (claim verification included) indexes captured passages the
 * same way as caller-supplied ones.
 */
export function readDocumentExtractionsFromContext(
  context: { root: string; manifest: DocumentManifest },
  taskId: string,
  relativePath: string,
) {
  const { root, manifest } = context;
  const snapshot = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/extractions\/extraction-([a-f0-9]{64})\.json$/,
    ExtractionSnapshot,
  );
  if (
    snapshot.taskId !== taskId ||
    snapshot.manifestSha256 !== artifactHash(canonicalJson(manifest)) ||
    canonicalJson(snapshot.results.map((r) => r.baseline)) !== canonicalJson(manifest.entries)
  )
    throw new Error('extraction baseline mismatch');
  let captured: DocumentExtraction[] = [];
  if (snapshot.capturedManifestSha256 !== undefined) {
    // The schema pairs the hash with the section, so both are present.
    const capturedManifest = CapturedDocumentManifest.parse(
      readArtifactJson(root, CAPTURED_MANIFEST_PATH),
    );
    if (
      snapshot.capturedManifestSha256 !== artifactHash(canonicalJson(capturedManifest)) ||
      capturedManifest.taskId !== taskId ||
      canonicalJson((snapshot.captured ?? []).map((r) => r.baseline)) !==
        canonicalJson(capturedManifest.entries.map(capturedManifestEntry))
    )
      throw new Error('extraction baseline mismatch');
    captured = snapshot.captured ?? [];
  }
  return [...snapshot.results, ...captured];
}
