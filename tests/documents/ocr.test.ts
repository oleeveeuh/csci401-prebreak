import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ocrPageLocator, readDocumentOcr, runConditionalOcr } from '../../src/documents/ocr.js';
import { dispatchDocumentWork } from '../../src/documents/dispatch.js';
import { extractWorkspaceDocuments } from '../../src/documents/extraction.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { readEvidenceStore } from '../../src/evidence/store.js';
// @ts-expect-error Test-only synthetic PDF generator is plain ESM.
import { syntheticPdf } from '../../scripts/synthetic-pdf.mjs';

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-ocr-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type EngineCall = { pageNumber: number; byteLength: number; maxImagePixels: number };

/** Deterministic synthetic engine; no real OCR engine is bundled (see docs). */
function syntheticEngine(
  options: {
    text?: string;
    confidence?: number | null;
    fail?: boolean;
    hang?: boolean;
    minPixels?: number;
  } = {},
) {
  const calls: EngineCall[] = [];
  return {
    calls,
    engine: {
      name: 'synthetic-ocr',
      version: '1',
      async recognizePage(input: { pdfBytes: Buffer; pageNumber: number; maxImagePixels: number }) {
        calls.push({
          pageNumber: input.pageNumber,
          byteLength: input.pdfBytes.length,
          maxImagePixels: input.maxImagePixels,
        });
        if (!input.pdfBytes.subarray(0, 1024).includes('%PDF-'))
          throw new Error('engine received bytes that are not a verified PDF');
        if (options.hang) await new Promise(() => undefined);
        if (options.minPixels !== undefined && input.maxImagePixels < options.minPixels)
          throw new Error('raster budget below the page image size');
        if (options.fail) throw new Error('synthetic engine failure');
        return {
          text: options.text ?? 'SYNTHETIC OCR FIXTURE',
          confidence: options.confidence ?? 0.95,
        };
      },
    },
  };
}

function scannedWorkspace(
  taskId: string,
  fileBytes: Buffer | null,
  fileName = 'scan.pdf',
  { dispatch = true }: { dispatch?: boolean } = {},
) {
  const bundle = root();
  if (fileBytes !== null) writeFileSync(join(bundle, fileName), fileBytes);
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic OCR fixture',
    subject: { address: '1 Fixture Way, Example, CA 90000' },
    projectContext: {},
    requestedFieldIds: ['land_use.base_zoning_code'],
    existingFindings: [],
    documents: [{ id: 'doc-1', name: 'Scan', path: fileName }],
  };
  const built = buildDocumentManifestFromDocuments(
    { taskId, documents: request.documents },
    bundle,
  );
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(request, built.manifest, root());
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  if (dispatch) dispatchDocumentWork(ws.workspacePath, taskId);
  return { bundle, ws: ws.workspacePath, entry: built.manifest.entries[0]!, taskId };
}

async function extractScanned(taskId: string, ws: string, bundle: string) {
  const extraction = await extractWorkspaceDocuments(ws, taskId, bundle);
  expect(extraction.results).toHaveLength(1);
  return extraction;
}

describe('PB-023 conditional OCR', () => {
  it('recognizes a confirmed scanned fixture with page provenance', async () => {
    const { bundle, ws, taskId } = scannedWorkspace('ocr-scanned', syntheticPdf('image'));
    const extraction = await extractScanned(taskId, ws, bundle);
    expect(extraction.results[0]!.status).toBe('ocr-needed');
    const { engine, calls } = syntheticEngine();
    const run = await runConditionalOcr(ws, taskId, bundle, {
      extractionPath: extraction.relativePath,
      engine,
    });
    expect(calls).toEqual([
      { pageNumber: 1, byteLength: expect.any(Number), maxImagePixels: 4_000_000 },
    ]);
    const result = run.results[0]!;
    expect(result.status).toBe('success');
    expect(result.baseline.documentId).toBe('doc-1');
    expect(result.pages[0]).toMatchObject({
      page: 1,
      outcome: 'success',
      text: 'SYNTHETIC OCR FIXTURE',
      confidence: 0.95,
    });
    expect(ocrPageLocator('doc-1', 1)).toBe('document:doc-1;ocr-page:1');
    const snapshot = readDocumentOcr(ws, taskId, run.relativePath!);
    expect(snapshot.engine).toEqual({ name: 'synthetic-ocr', version: '1' });
    expect(snapshot.extractionPath).toBe(extraction.relativePath);
    // The original file and the PB-020 extraction are untouched.
    expect(readFileSync(join(bundle, 'scan.pdf'))).toEqual(syntheticPdf('image'));
  });

  it('bypasses OCR for a digital-text PDF and never invokes the engine', async () => {
    const { bundle, ws, taskId } = scannedWorkspace('ocr-digital', syntheticPdf('text'));
    const extraction = await extractScanned(taskId, ws, bundle);
    expect(extraction.results[0]!.status).toBe('success');
    const { engine, calls } = syntheticEngine();
    const run = await runConditionalOcr(ws, taskId, bundle, {
      extractionPath: extraction.relativePath,
      engine,
    });
    expect(calls).toEqual([]);
    expect(run.results[0]!.status).toBe('unavailable');
    expect(run.results[0]!.reason).toContain('success');
    expect(run.relativePath).toBeNull();
    expect(existsSync(join(ws, 'research/ocr'))).toBe(false);
  });

  it('refuses to run before PB-022 dispatch has published a plan', async () => {
    const { bundle, ws, taskId } = scannedWorkspace(
      'ocr-undispatched',
      syntheticPdf('image'),
      'scan.pdf',
      { dispatch: false },
    );
    const extraction = await extractScanned(taskId, ws, bundle);
    expect(extraction.results[0]!.status).toBe('ocr-needed');
    const { engine, calls } = syntheticEngine();
    const run = await runConditionalOcr(ws, taskId, bundle, {
      extractionPath: extraction.relativePath,
      engine,
    });
    // Confirmation #1 is enforced: no engine call, no artifact, explicit reason.
    expect(calls).toEqual([]);
    expect(run.relativePath).toBeNull();
    expect(run.results[0]!.status).toBe('unavailable');
    expect(run.results[0]!.reason).toContain('dispatch has not run');
    expect(existsSync(join(ws, 'research/ocr'))).toBe(false);
  });

  it('shapes a synchronously-throwing adapter into a failed page, not a crashed stage', async () => {
    const { bundle, ws, taskId } = scannedWorkspace('ocr-sync-throw', syntheticPdf('image'));
    const extraction = await extractScanned(taskId, ws, bundle);
    const run = await runConditionalOcr(ws, taskId, bundle, {
      extractionPath: extraction.relativePath,
      // The cast is the point: a plain function that throws synchronously is
      // legal adapter JS (TS types promise a Promise; the runtime may not),
      // and the stage must shape the throw into a per-page `failed` record.
      engine: {
        name: 'sync-throwing-ocr',
        version: '1',
        recognizePage(): { text: string; confidence: number } {
          throw new Error('sync raster failure');
        },
      } as unknown as Parameters<typeof runConditionalOcr>[3]['engine'],
    });
    expect(run.results[0]!.status).toBe('failed');
    expect(run.results[0]!.pages[0]).toMatchObject({
      page: 1,
      outcome: 'failed',
    });
    expect(run.results[0]!.pages[0]!.reason).toContain('sync raster failure');
    expect(run.relativePath).not.toBeNull();
  });

  it('produces no OCR work for no-document, missing, unsupported, and non-OCR-needed inputs', async () => {
    // No documents at all: no engine calls, no artifact, no state.
    const emptyBundle = root();
    const request = {
      version: 1,
      taskId: 'ocr-empty',
      objective: 'No documents',
      subject: { address: '1 Fixture Way, Example, CA 90000' },
      projectContext: {},
      requestedFieldIds: ['land_use.base_zoning_code'],
      existingFindings: [],
      documents: [],
    };
    const emptyWs = initializeStakeholderWorkspace(
      request,
      {
        taskId: 'ocr-empty',
        pathBase: 'caller-input-bundle',
        entries: [],
        createdAt: '2026-10-18',
      },
      root(),
    );
    if (!emptyWs.ok) throw new Error(JSON.stringify(emptyWs));
    dispatchDocumentWork(emptyWs.workspacePath, 'ocr-empty');
    const emptyExtraction = await extractWorkspaceDocuments(
      emptyWs.workspacePath,
      'ocr-empty',
      emptyBundle,
    );
    const { engine, calls } = syntheticEngine();
    const emptyRun = await runConditionalOcr(emptyWs.workspacePath, 'ocr-empty', emptyBundle, {
      extractionPath: emptyExtraction.relativePath,
      engine,
    });
    expect(emptyRun.results).toEqual([]);
    expect(emptyRun.relativePath).toBeNull();
    expect(calls).toEqual([]);

    for (const [name, bytes, expectedExtraction] of [
      ['absent.pdf', null, 'missing'],
      ['tool.exe', Buffer.from('MZ synthetic'), 'unsupported'],
      ['notes.txt', Buffer.from('Plain text'), 'success'],
      ['locked.pdf', syntheticPdf('encrypted'), 'encrypted'],
    ] as const) {
      const taskId = `ocr-skip-${name.split('.')[0]}`;
      const { bundle, ws } = scannedWorkspace(taskId, bytes, name);
      const extraction = await extractWorkspaceDocuments(ws, taskId, bundle);
      expect(extraction.results[0]!.status, `${name} extraction`).toBe(expectedExtraction);
      const run = await runConditionalOcr(ws, taskId, bundle, {
        extractionPath: extraction.relativePath,
        engine,
      });
      expect(run.results[0]!.status, `${name} OCR`).toBe('unavailable');
      // The refusal names the precondition that failed, never a leaked null:
      // a missing file was never dispatched, and text is not OCR-eligible.
      if (name === 'absent.pdf') expect(run.results[0]!.reason).toContain('did not dispatch');
      if (name === 'notes.txt') expect(run.results[0]!.reason).toContain('format text');
      expect(run.results[0]!.pages).toEqual([]);
      expect(run.relativePath).toBeNull();
    }
    expect(calls).toEqual([]);
  });

  it('refuses a changed or over-budget source before any engine call', async () => {
    const { bundle, ws, taskId } = scannedWorkspace('ocr-changed', syntheticPdf('image'));
    const extraction = await extractScanned(taskId, ws, bundle);
    writeFileSync(join(bundle, 'scan.pdf'), syntheticPdf('text'));
    const { engine, calls } = syntheticEngine();
    const changed = await runConditionalOcr(ws, taskId, bundle, {
      extractionPath: extraction.relativePath,
      engine,
    });
    expect(changed.results[0]!.status).toBe('source-changed');
    expect(calls).toEqual([]);

    const fresh = scannedWorkspace('ocr-budget', syntheticPdf('image'));
    const freshExtraction = await extractScanned(fresh.taskId, fresh.ws, fresh.bundle);
    const budgeted = await runConditionalOcr(fresh.ws, fresh.taskId, fresh.bundle, {
      extractionPath: freshExtraction.relativePath,
      engine: syntheticEngine().engine,
      limits: { maxBytes: 16 },
    });
    expect(budgeted.results[0]!.status).toBe('unavailable');
    expect(budgeted.results[0]!.reason).toContain('read limit');
  });

  it('keeps low-confidence text flagged, separate from confirmed evidence', async () => {
    const { bundle, ws, taskId } = scannedWorkspace('ocr-lowconf', syntheticPdf('image'));
    const extraction = await extractScanned(taskId, ws, bundle);
    const run = await runConditionalOcr(ws, taskId, bundle, {
      extractionPath: extraction.relativePath,
      engine: syntheticEngine({ confidence: 0.4 }).engine,
    });
    expect(run.results[0]!.status).toBe('low-confidence');
    expect(run.results[0]!.pages[0]!.outcome).toBe('low-confidence');
    expect(run.results[0]!.pages[0]!.text).toBe('SYNTHETIC OCR FIXTURE');
    expect(run.results[0]!.pages[0]!.reason).toContain('must not be promoted');
    // The stage itself never writes to the evidence ledger.
    const state = readEvidenceStore(ws, taskId);
    expect(state.evidence).toEqual([]);
    expect(state.facts).toEqual([]);
  });

  it('records engine failure, deadline, and raster/character limits safely', async () => {
    const failure = scannedWorkspace('ocr-failed', syntheticPdf('image'));
    const failureExtraction = await extractScanned(failure.taskId, failure.ws, failure.bundle);
    const failed = await runConditionalOcr(failure.ws, failure.taskId, failure.bundle, {
      extractionPath: failureExtraction.relativePath,
      engine: syntheticEngine({ fail: true }).engine,
    });
    expect(failed.results[0]!.status).toBe('failed');
    expect(failed.results[0]!.pages[0]!.outcome).toBe('failed');
    expect(failed.results[0]!.pages[0]!.reason).toContain('synthetic engine failure');

    const hung = scannedWorkspace('ocr-hang', syntheticPdf('image'));
    const hungExtraction = await extractScanned(hung.taskId, hung.ws, hung.bundle);
    const timedOut = await runConditionalOcr(hung.ws, hung.taskId, hung.bundle, {
      extractionPath: hungExtraction.relativePath,
      engine: syntheticEngine({ hang: true }).engine,
      limits: { timeoutMs: 30 },
    });
    expect(timedOut.results[0]!.status).toBe('timed-out');
    expect(timedOut.results[0]!.pages[0]!.reason).toContain('deadline');

    const raster = scannedWorkspace('ocr-raster', syntheticPdf('image'));
    const rasterExtraction = await extractScanned(raster.taskId, raster.ws, raster.bundle);
    const rasterFailed = await runConditionalOcr(raster.ws, raster.taskId, raster.bundle, {
      extractionPath: rasterExtraction.relativePath,
      engine: syntheticEngine({ minPixels: 100 }).engine,
      limits: { maxImagePixels: 99 },
    });
    expect(rasterFailed.results[0]!.status).toBe('failed');
    expect(rasterFailed.results[0]!.pages[0]!.reason).toContain('raster budget');

    const chars = scannedWorkspace('ocr-chars', syntheticPdf('image'));
    const charsExtraction = await extractScanned(chars.taskId, chars.ws, chars.bundle);
    const charLimit = await runConditionalOcr(chars.ws, chars.taskId, chars.bundle, {
      extractionPath: charsExtraction.relativePath,
      engine: syntheticEngine().engine,
      limits: { maxCharacters: 5 },
    });
    expect(charLimit.results[0]!.status).toBe('limit-exceeded');
    expect(charLimit.results[0]!.pages[0]!.text).toBeUndefined();

    // An exhausted character budget stops the engine: later OCR-needed pages
    // are recorded "Not attempted" without invoking (and paying for) the
    // engine on text that could never be stored.
    const budgetStop = scannedWorkspace('ocr-budget-stop', syntheticPdf('image', 2));
    const budgetStopExtraction = await extractScanned(
      budgetStop.taskId,
      budgetStop.ws,
      budgetStop.bundle,
    );
    const budgetEngine = syntheticEngine();
    const budgetStopped = await runConditionalOcr(
      budgetStop.ws,
      budgetStop.taskId,
      budgetStop.bundle,
      {
        extractionPath: budgetStopExtraction.relativePath,
        engine: budgetEngine.engine,
        limits: { maxCharacters: 5 },
      },
    );
    expect(budgetStopped.results[0]!.pages.map((page) => [page.page, page.outcome])).toEqual([
      [1, 'limit-exceeded'],
      [2, 'limit-exceeded'],
    ]);
    expect(budgetStopped.results[0]!.pages[1]!.reason).toContain('Not attempted');
    expect(budgetEngine.calls).toHaveLength(1);

    // Whitespace-only recognition stores nothing and charges nothing, so it
    // cannot starve a later real page of character budget.
    const whitespace = scannedWorkspace('ocr-whitespace', syntheticPdf('image', 2));
    const whitespaceExtraction = await extractScanned(
      whitespace.taskId,
      whitespace.ws,
      whitespace.bundle,
    );
    const whitespaceRun = await runConditionalOcr(
      whitespace.ws,
      whitespace.taskId,
      whitespace.bundle,
      {
        extractionPath: whitespaceExtraction.relativePath,
        engine: {
          name: 'synthetic-ocr',
          version: '1',
          async recognizePage({ pageNumber }: { pageNumber: number }) {
            return pageNumber === 1
              ? { text: '   ', confidence: 0.9 }
              : { text: 'REAL', confidence: 0.9 };
          },
        },
        limits: { maxCharacters: 5 },
      },
    );
    expect(
      whitespaceRun.results[0]!.pages.map((page) => [page.outcome, page.text ?? null]),
    ).toEqual([
      ['empty', null],
      ['success', 'REAL'],
    ]);

    const twoPages = scannedWorkspace('ocr-pages', syntheticPdf('image', 2));
    const twoPagesExtraction = await extractScanned(twoPages.taskId, twoPages.ws, twoPages.bundle);
    expect(twoPagesExtraction.results[0]!.pages).toEqual([
      { page: 1, outcome: 'ocr-needed' },
      { page: 2, outcome: 'ocr-needed' },
    ]);
    const pageLimit = await runConditionalOcr(twoPages.ws, twoPages.taskId, twoPages.bundle, {
      extractionPath: twoPagesExtraction.relativePath,
      engine: syntheticEngine().engine,
      limits: { maxPages: 1 },
    });
    expect(pageLimit.results[0]!.pages.map((page) => [page.page, page.outcome])).toEqual([
      [1, 'success'],
      [2, 'limit-exceeded'],
    ]);
    expect(pageLimit.results[0]!.pages[1]!.reason).toContain('Not attempted');
  });

  it('is deterministic on repeat and reuses the matching derived artifact', async () => {
    const { bundle, ws, taskId } = scannedWorkspace('ocr-repeat', syntheticPdf('image'));
    const extraction = await extractScanned(taskId, ws, bundle);
    const first = await runConditionalOcr(ws, taskId, bundle, {
      extractionPath: extraction.relativePath,
      engine: syntheticEngine().engine,
    });
    expect(first.repeated).toBe(false);
    const second = await runConditionalOcr(ws, taskId, bundle, {
      extractionPath: extraction.relativePath,
      engine: syntheticEngine().engine,
    });
    expect(second.repeated).toBe(true);
    expect(second.relativePath).toBe(first.relativePath);
    expect(readdirSync(join(ws, 'research/ocr'))).toHaveLength(1);
    expect(readDocumentOcr(ws, taskId, second.relativePath!)).toEqual(
      readDocumentOcr(ws, taskId, first.relativePath!),
    );
    const bytes = readFileSync(join(ws, first.relativePath!), 'utf8');
    writeFileSync(join(ws, first.relativePath!), bytes.replace('"pages"', '"tampered"'));
    expect(() => readDocumentOcr(ws, taskId, first.relativePath!)).toThrow('hash mismatch');
  });
});
