/** PB-020: derived text, bound to the exact PB-009 manifest bytes. */
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { DocumentManifestEntry, type DocumentManifest } from '../schemas/document-manifest.js';
import { RequestId } from '../schemas/research-request.js';
import {
  DEFAULT_MAX_DOCUMENT_BYTES,
  readReferencedDocument,
} from '../orchestration/document-manifest.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifact,
  readArtifactBytes,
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
    name: z.enum(['none', 'utf8-lines', 'pdfjs-text']),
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
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\0')) throw new Error('NUL bytes in text');
      if (baseline.format === 'json') JSON.parse(text);
    } catch (error) {
      return fail('corrupt', `Text is not valid UTF-8 or JSON: ${String(error)}`);
    }
    if (text.length > limits.maxCharacters)
      return fail('limit-exceeded', 'character limit exceeded');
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
  options: ExtractionOptions = {},
) {
  const { root, manifest } = readTaskContext(workspacePath, taskId);
  const limits = ExtractionLimits.parse(options);
  if (manifest.entries.length > 100)
    throw new Error('initial extractor supports at most 100 documents per invocation');
  const results: DocumentExtraction[] = [];
  for (const entry of manifest.entries)
    results.push(await extractDocument(entry, inputBundleRoot, limits));
  const snapshot = ExtractionSnapshot.parse({
    formatVersion: 'document-extraction-1',
    taskId,
    manifestSha256: artifactHash(canonicalJson(manifest)),
    limits,
    results,
  });
  const bytes = canonicalJson(snapshot);
  const relativePath = `research/extractions/extraction-${artifactHash(bytes)}.json`;
  return { path: publishArtifact(root, relativePath, bytes), relativePath, results };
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
 */
export function readDocumentExtractionsFromContext(
  context: { root: string; manifest: DocumentManifest },
  taskId: string,
  relativePath: string,
) {
  const { root, manifest } = context;
  const match = /^research\/extractions\/extraction-([a-f0-9]{64})\.json$/.exec(relativePath);
  if (!match) throw new Error('invalid extraction path');
  const bytes = readArtifactBytes(root, relativePath);
  if (artifactHash(bytes) !== match[1]) throw new Error('extraction hash mismatch');
  const snapshot = ExtractionSnapshot.parse(JSON.parse(bytes.toString('utf8')));
  if (
    snapshot.taskId !== taskId ||
    snapshot.manifestSha256 !== artifactHash(canonicalJson(manifest)) ||
    canonicalJson(snapshot.results.map((r) => r.baseline)) !== canonicalJson(manifest.entries)
  )
    throw new Error('extraction baseline mismatch');
  return snapshot.results;
}
