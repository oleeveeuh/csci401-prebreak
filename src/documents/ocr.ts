/**
 * PB-023: conditional OCR over confirmed PB-020 `ocr-needed` outcomes.
 *
 * OCR work exists only after three confirmations line up: the document was
 * dispatched (PB-022), PB-020 verified the exact manifest bytes and
 * classified the outcome `ocr-needed`, and the file is still present with
 * those same bytes. Digital-text PDFs and text formats never reach an engine.
 * Only the pages PB-020 flagged are submitted, and each engine call names a
 * single 1-based page.
 *
 * The recognition engine itself is an injected adapter, not a bundled
 * dependency: no OCR engine ships with this repository yet (see
 * docs/document-ocr.md). The stage owns everything safety- and
 * provenance-relevant around the engine — time, page, image-size and
 * output-text limits, per-page outcomes, and immutable artifact storage —
 * so a later engine adapter cannot relax them.
 *
 * OCR text is a derived proposal. It never modifies the original file, the
 * manifest, or the PB-020 extraction, and it never becomes evidence by
 * itself: low-confidence text is flagged here and must not be promoted, and
 * even high-confidence text reaches the evidence ledger only through an
 * explicit PB-021 append by the caller.
 */
import { z } from 'zod';
import { DocumentManifestEntry, type DocumentManifest } from '../schemas/document-manifest.js';
import { RequestId } from '../schemas/research-request.js';
import {
  DEFAULT_MAX_DOCUMENT_BYTES,
  readReferencedDocument,
} from '../orchestration/document-manifest.js';
import { dispatchPlanPath, planDocumentWork } from './dispatch.js';
import { readDocumentExtractionsFromContext, type DocumentExtraction } from './extraction.js';
import {
  artifactExists,
  artifactHash,
  canonicalJson,
  describeError,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from '../orchestration/task-artifacts.js';

/** One page result an engine adapter must return. Confidence is normalized
 * to 0..1; null means the engine cannot self-assess (recorded as a
 * limitation, never invented into a number). */
export const OcrEnginePage = z.strictObject({
  text: z.string(),
  confidence: z.number().min(0).max(1).nullable(),
});
export type OcrEnginePage = z.infer<typeof OcrEnginePage>;

/**
 * The engine boundary. Adapters receive only the verified PDF bytes and the
 * page to recognize; rasterization is the adapter's implementation detail.
 * Adapters must be deterministic for repeat-safe artifact identity, must
 * refuse to rasterize beyond maxImagePixels (throw or return an error), and
 * must never execute embedded document content.
 */
export interface OcrEngine {
  name: string;
  version: string;
  recognizePage(input: {
    pdfBytes: Buffer;
    pageNumber: number;
    maxImagePixels: number;
  }): Promise<OcrEnginePage>;
}

export const OcrLimits = z.strictObject({
  /** Re-read bound for the confirmed PDF; must cover the manifest-recorded size. */
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(DEFAULT_MAX_DOCUMENT_BYTES)
    .default(DEFAULT_MAX_DOCUMENT_BYTES),
  /** Per-page wall-clock budget; the stage abandons, not cancels, an engine that exceeds it. */
  timeoutMs: z.number().int().min(1).max(120_000).default(30_000),
  /** OCR-ready pages actually submitted per stage invocation. */
  maxPages: z.number().int().min(1).max(500).default(100),
  /** Total recognized characters per stage invocation; overflow is never labelled success. */
  maxCharacters: z.number().int().min(1).max(1_000_000).default(200_000),
  /** Raster budget handed to the engine for one page. */
  maxImagePixels: z.number().int().min(1).max(100_000_000).default(4_000_000),
  /** Pages below this engine confidence are flagged low-confidence. */
  minConfidence: z.number().min(0).max(1).default(0.8),
});
export type OcrOptions = z.input<typeof OcrLimits>;

export const OcrPageOutcome = z.enum([
  'success',
  'empty',
  'low-confidence',
  'failed',
  'timed-out',
  'limit-exceeded',
]);
export type OcrPageOutcome = z.infer<typeof OcrPageOutcome>;

const OcrPageRecord = z.strictObject({
  /** 1-based PDF page, matching the PB-020 page locator. */
  page: z.number().int().positive(),
  outcome: OcrPageOutcome,
  /** Recognized text; omitted entirely unless the page succeeded or was low-confidence. */
  text: z.string().optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  limitations: z.array(z.string()),
  reason: z.string().nullable(),
});
export type OcrPageRecord = z.infer<typeof OcrPageRecord>;

export const OcrDocumentOutcome = z.enum([
  ...OcrPageOutcome.options,
  // No engine ran for this document: preconditions unmet or bytes changed.
  'unavailable',
  'source-changed',
]);
export type OcrDocumentOutcome = z.infer<typeof OcrDocumentOutcome>;

export const OcrResult = z.strictObject({
  baseline: DocumentManifestEntry,
  status: OcrDocumentOutcome,
  reason: z.string().nullable(),
  pages: z.array(OcrPageRecord),
});
export type OcrResult = z.infer<typeof OcrResult>;

const OcrSnapshot = z.strictObject({
  formatVersion: z.literal('document-ocr-1'),
  taskId: RequestId,
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  extractionPath: z.string().regex(/^research\/extractions\/extraction-[a-f0-9]{64}\.json$/),
  engine: z.strictObject({ name: z.string().min(1), version: z.string().min(1) }),
  limits: OcrLimits,
  results: z.array(OcrResult),
});

/** Severity order for rolling page outcomes up to one document outcome. */
const PAGE_SEVERITY: Readonly<Record<OcrPageOutcome, number>> = {
  'limit-exceeded': 5,
  'timed-out': 4,
  failed: 3,
  'low-confidence': 2,
  success: 1,
  empty: 0,
};

/** Page provenance for one recognized page, for callers building proposals. */
export function ocrPageLocator(documentId: string, pageNumber: number): string {
  return `document:${documentId};ocr-page:${pageNumber}`;
}

export type ConditionalOcrResult = {
  results: OcrResult[];
  /** Set only when at least one page reached an engine; otherwise no state exists. */
  relativePath: string | null;
  path: string | null;
  repeated: boolean;
};

/**
 * Run OCR only for confirmed OCR-needed pages of confirmed supplied files.
 * Documents whose extraction outcome was not `ocr-needed`, whose file is
 * missing or changed, or whose format cannot carry a raster page produce a
 * structured `unavailable`/`source-changed` outcome and never reach an
 * engine. When no page is attempted at all, nothing is published.
 */
export async function runConditionalOcr(
  workspacePath: string,
  taskId: string,
  inputBundleRoot: string,
  input: {
    extractionPath: string;
    engine: OcrEngine;
    limits?: OcrOptions;
  },
): Promise<ConditionalOcrResult> {
  const { root, manifest } = readTaskContext(workspacePath, taskId);
  const limits = OcrLimits.parse(input.limits ?? {});
  // The context was already validated above; reuse it so the extraction
  // artifact reader does not re-read and re-validate the whole workspace.
  const extractions = readDocumentExtractionsFromContext(
    { root, manifest },
    taskId,
    input.extractionPath,
  );
  // Confirmation #1: PB-022 dispatch must have run for this task, and the
  // document must be one dispatch dispatched. The published, manifest-bound
  // plan artifact is the receipt; deriving its path requires the
  // deterministic plan hash, so the in-memory manifest is re-planned (cheap,
  // bounded by the per-invocation document cap) rather than re-reading the
  // artifact chain. A missing plan is a structured refusal; any other path
  // failure fails loudly inside artifactExists.
  const dispatchPlan = planDocumentWork(taskId, manifest);
  if (!artifactExists(root, dispatchPlanPath(dispatchPlan))) {
    return {
      results: extractions.map((extraction) => ({
        baseline: extraction.baseline,
        status: 'unavailable' as const,
        reason: 'PB-022 dispatch has not run for this task; run dispatchDocumentWork before OCR.',
        pages: [],
      })),
      relativePath: null,
      path: null,
      repeated: false,
    };
  }
  const dispatchedDocumentIds = new Set(
    dispatchPlan.decisions
      .filter((decision) => decision.outcome === 'dispatched')
      .map((decision) => decision.documentId),
  );
  const manifestSha256 = artifactHash(canonicalJson(manifest));
  const results: OcrResult[] = [];
  let charactersUsed = 0;
  let pagesSubmitted = 0;
  let attempted = false;

  for (const extraction of extractions) {
    const record = await processDocument(extraction, {
      dispatchedDocumentIds,
      inputBundleRoot,
      limits,
      engine: input.engine,
      budget: () => ({
        charactersLeft: limits.maxCharacters - charactersUsed,
        pagesLeft: limits.maxPages - pagesSubmitted,
      }),
      charge: (characters, pages) => {
        charactersUsed += characters;
        pagesSubmitted += pages;
      },
      markAttempted: () => {
        attempted = true;
      },
    });
    results.push(record);
  }

  if (!attempted) return { results, relativePath: null, path: null, repeated: false };
  const snapshot = OcrSnapshot.parse({
    formatVersion: 'document-ocr-1',
    taskId,
    manifestSha256,
    extractionPath: input.extractionPath,
    engine: { name: input.engine.name, version: input.engine.version },
    limits,
    results,
  });
  const bytes = canonicalJson(snapshot);
  const relativePath = `research/ocr/ocr-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
  return { results, relativePath, path, repeated };
}

/** Decide, verify, and run one document's OCR-needed pages. */
async function processDocument(
  extraction: DocumentExtraction,
  context: {
    dispatchedDocumentIds: Set<string>;
    inputBundleRoot: string;
    limits: z.output<typeof OcrLimits>;
    engine: OcrEngine;
    budget: () => { charactersLeft: number; pagesLeft: number };
    charge: (characters: number, pages: number) => void;
    markAttempted: () => void;
  },
): Promise<OcrResult> {
  const { baseline } = extraction;
  const unavailable = (status: OcrDocumentOutcome, reason: string): OcrResult => ({
    baseline,
    status,
    reason,
    pages: [],
  });
  // Conditional rule: PB-020 must have confirmed OCR-needed for a present,
  // verified, supported file that PB-022 dispatched. Everything else never
  // reaches an engine, and each refusal says which precondition failed.
  if (!context.dispatchedDocumentIds.has(baseline.documentId))
    return unavailable(
      'unavailable',
      'PB-022 did not dispatch this document; OCR never runs for an undispatched document.',
    );
  if (baseline.status !== 'available')
    return unavailable(
      'unavailable',
      `PB-009 did not confirm this document as available (status ${baseline.status}); OCR never runs for it.`,
    );
  if (baseline.format !== 'pdf')
    return unavailable(
      'unavailable',
      `Document format ${String(baseline.format)} cannot carry an OCR-needed page.`,
    );
  if (extraction.status !== 'ocr-needed')
    return unavailable(
      'unavailable',
      `PB-020 outcome was ${extraction.status}; OCR runs only for ocr-needed documents.`,
    );
  const ocrNeededPages = extraction.pages
    .filter((page) => page.outcome === 'ocr-needed')
    .map((page) => page.page);
  if (!ocrNeededPages.length)
    return unavailable('unavailable', 'PB-020 found no OCR-needed page to process.');

  // Re-verify the exact manifest bytes before any engine sees them, exactly
  // like PB-020 does; a changed or vanished file is never OCR'd.
  const read = readReferencedDocument(
    {
      id: baseline.documentId,
      name: baseline.displayName,
      path: baseline.normalizedPath,
    },
    context.inputBundleRoot,
    context.limits.maxBytes,
  );
  if (!('bytes' in read)) return unavailable('unavailable', read.reason);
  const observedSha256 = artifactHash(read.bytes);
  if (observedSha256 !== baseline.sha256 || read.bytes.length !== baseline.sizeBytes)
    return unavailable(
      'source-changed',
      'Source bytes differ from the manifest baseline; re-run intake and extraction before OCR.',
    );

  const pages: OcrPageRecord[] = [];
  for (const pageNumber of ocrNeededPages) {
    const { charactersLeft, pagesLeft } = context.budget();
    if (pagesLeft <= 0 || charactersLeft <= 0) {
      pages.push({
        page: pageNumber,
        outcome: 'limit-exceeded',
        limitations: [],
        reason: `Not attempted: the stage ${pagesLeft <= 0 ? 'page' : 'character'} budget was exhausted.`,
      });
      continue;
    }
    context.charge(0, 1);
    context.markAttempted();
    pages.push(await recognizePage(baseline, read.bytes, pageNumber, charactersLeft, context));
  }
  const worst = pages.reduce(
    (worst, page) => (PAGE_SEVERITY[page.outcome] > PAGE_SEVERITY[worst] ? page.outcome : worst),
    'empty' as OcrPageOutcome,
  );
  return {
    baseline,
    status: worst,
    reason:
      worst === 'empty'
        ? 'The engine recognized no text on the OCR-needed pages.'
        : worst === 'limit-exceeded' || worst === 'timed-out' || worst === 'failed'
          ? (pages.find((page) => page.outcome === worst)?.reason ?? null)
          : null,
    pages,
  };
}

/** Run one bounded engine call and shape its result into a page record. */
async function recognizePage(
  baseline: DocumentManifestEntry,
  pdfBytes: Buffer,
  pageNumber: number,
  charactersLeft: number,
  context: {
    limits: z.output<typeof OcrLimits>;
    engine: OcrEngine;
    charge: (characters: number, pages: number) => void;
  },
): Promise<OcrPageRecord> {
  const { limits, engine } = context;
  let timer: NodeJS.Timeout | undefined;
  // Promise.resolve().then(...) converts a synchronously-throwing adapter
  // into a rejection, so a legal "refuse and throw" adapter becomes a
  // per-page `failed` record instead of rejecting the whole stage.
  const engineCall = Promise.resolve()
    .then(() =>
      engine.recognizePage({
        pdfBytes,
        pageNumber,
        maxImagePixels: limits.maxImagePixels,
      }),
    )
    .then((page) => OcrEnginePage.parse(page));
  // The stage abandons an engine that overruns its deadline; it cannot
  // cancel arbitrary adapter code, so the abandoned promise gets a no-op
  // rejection handler instead of being trusted or awaited.
  engineCall.catch(() => undefined);
  const guarded = Promise.race([
    engineCall,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError()), limits.timeoutMs);
    }),
  ]);
  try {
    const page = await guarded;
    const trimmed = page.text.trim();
    const limitations: string[] = [];
    if (page.confidence === null)
      limitations.push('The engine provided no confidence value; it was not invented.');
    const confidence = page.confidence ?? undefined;
    // Whitespace-only recognition stores nothing, so it charges nothing:
    // an empty page must not starve later real pages of character budget.
    if (!trimmed)
      return {
        page: pageNumber,
        outcome: 'empty',
        confidence: page.confidence,
        limitations,
        reason: null,
      };
    if (page.text.length > charactersLeft) {
      // Exhaust the character budget: no later page could store text either,
      // so the stage must not keep paying for engine calls it will drop.
      context.charge(charactersLeft, 0);
      return {
        page: pageNumber,
        outcome: 'limit-exceeded',
        limitations: [],
        reason: `Recognized text (${page.text.length} characters) exceeds the remaining ${charactersLeft}-character budget; nothing was stored and later pages were not attempted.`,
      };
    }
    const lowConfidence = page.confidence !== null && page.confidence < limits.minConfidence;
    context.charge(page.text.length, 0);
    return {
      page: pageNumber,
      outcome: lowConfidence ? 'low-confidence' : 'success',
      text: page.text,
      confidence,
      limitations,
      reason: lowConfidence
        ? `Engine confidence ${page.confidence} is below the ${limits.minConfidence} threshold; the text stays a flagged proposal and must not be promoted to evidence.`
        : null,
    };
  } catch (error) {
    const timedOut = error instanceof TimeoutError;
    return {
      page: pageNumber,
      outcome: timedOut ? 'timed-out' : 'failed',
      limitations: [],
      reason: timedOut
        ? `The engine exceeded the ${limits.timeoutMs}ms per-page deadline; its result was abandoned.`
        : `The engine failed for this page: ${describeError(error)}`,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class TimeoutError extends Error {
  constructor() {
    super('OCR page deadline exceeded');
    this.name = 'TimeoutError';
  }
}

export function readDocumentOcr(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): z.infer<typeof OcrSnapshot> {
  return readDocumentOcrFromContext(readTaskContext(workspacePath, taskId), taskId, relativePath);
}

/**
 * Same read against an already-validated task context, so chained stages
 * (PB-035) do not re-read and re-validate the whole workspace per artifact.
 */
export function readDocumentOcrFromContext(
  context: { root: string; manifest: DocumentManifest },
  taskId: string,
  relativePath: string,
): z.infer<typeof OcrSnapshot> {
  const { root, manifest } = context;
  const snapshot = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/ocr\/ocr-([a-f0-9]{64})\.json$/,
    OcrSnapshot,
  );
  if (
    snapshot.taskId !== taskId ||
    snapshot.manifestSha256 !== artifactHash(canonicalJson(manifest))
  )
    throw new Error('OCR artifact does not match the saved manifest');
  return snapshot;
}
