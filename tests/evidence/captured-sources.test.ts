/**
 * PB-064: sources captured during a run are first-class documents — saved
 * and hashed by the run-time store, extracted with the existing limits,
 * cited by page, confirmed by claim verification — and the run record
 * lists each with its URL, retrieval time, and hash. All HTTP is a local
 * loopback server; nothing is spent and no public site is contacted.
 */
// @ts-expect-error The synthetic PDF generator is plain ESM with no types.
import { syntheticPdf } from '../../scripts/synthetic-pdf.mjs';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendEvidence, readEvidenceStoreFromContext } from '../../src/evidence/store.js';
import { readTaskContext } from '../../src/orchestration/task-artifacts.js';
import { verifyTaskClaims, type PassageSupportReviewer } from '../../src/evidence/verify-claims.js';
import { extractWorkspaceDocuments } from '../../src/documents/extraction.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import {
  captureSink,
  captureSource,
  readCapturedManifest,
} from '../../src/orchestration/source-capture.js';
import { CAPTURED_MANIFEST_PATH, capturedSourceRecord } from '../../src/schemas/source-capture.js';
import { documentRef, documentSourceId } from '../../src/schemas/document-research.js';
import { makeWebFetchTool } from '../../src/tools/web-fetch.js';
import { startLoopback, type LoopbackServer } from '../helpers/loopback-server.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb064-');
const servers: LoopbackServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  roots.cleanupRoots();
});

const ON = '2026-11-21';
const ZONING_NAME = 'land_use.base_zoning_name';
const PDF_BYTES = syntheticPdf('text') as Uint8Array;

/** A standard single-document task workspace, like the audit tests build. */
function buildWorkspace(taskId: string): { ws: string; bundle: string } {
  const bundle = roots.newRoot();
  writeFileSync(join(bundle, 'notes.md'), 'Pre-run notes.', 'utf8');
  const documents = [{ id: 'notes', name: 'zoning notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(
    {
      version: 1,
      taskId,
      objective: 'PB-064 captured-source test task',
      subject: {
        apn: '0123-456-789',
        address: '100 North Main Street, Example, CA 90000',
        jurisdiction: 'City of Example',
        county: 'Example County',
        state: 'CA',
      },
      projectContext: {},
      requestedFieldIds: [ZONING_NAME, 'parcel.apn'],
      existingFindings: [],
      documents,
    },
    built.manifest,
    roots.newRoot(),
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return { ws: ws.workspacePath, bundle };
}

const supportsAll = (): PassageSupportReviewer => ({
  name: 'stub-reviewer',
  version: '1',
  reviewSupport: () => ({ outcome: 'supports', rationale: 'stub' }),
});

describe('PB-064: a captured source becomes a verified, citable document', () => {
  it('captures a fixture PDF from loopback, extracts it, cites it by page, and verifies a claim', async () => {
    const taskId = 'pb064-full-chain';
    const { ws, bundle } = buildWorkspace(taskId);
    const server = await startLoopback({
      '/ordinance.pdf': {
        headers: { 'content-type': 'application/pdf' },
        body: Buffer.from(PDF_BYTES),
      },
    });
    servers.push(server);

    // The agent fetches through the PB-063 tool with the PB-064 sink bound.
    const tool = makeWebFetchTool({ capture: captureSink(ws, taskId), allowLoopback: true });
    const result = (await tool.execute!({ url: `${server.url}/ordinance.pdf` })) as {
      outcome: string;
      byteLength: number;
    };
    expect(result.outcome).toBe('fetched');

    // The store holds the bytes (content-addressed) and the provenance.
    const manifest = readCapturedManifest(ws, taskId);
    expect(manifest.entries).toHaveLength(1);
    const record = manifest.entries[0]!;
    expect(record).toMatchObject({
      documentId: expect.stringMatching(/^captured-[0-9a-f]{16}$/),
      url: `${server.url}/ordinance.pdf`,
      contentType: 'application/pdf',
      sizeBytes: PDF_BYTES.byteLength,
      publisher: 'not recorded at capture time',
      licence: 'not recorded at capture time',
    });
    expect(record.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Extraction accepts the captured source beside the caller documents,
    // under the same limits, and produces a citable page segment.
    const extracted = await extractWorkspaceDocuments(ws, taskId, bundle, {
      capturedManifestPath: CAPTURED_MANIFEST_PATH,
    });
    const capturedExtraction = extracted.captured[0]!;
    expect(capturedExtraction.status).toBe('success');
    expect(capturedExtraction.method.name).toBe('pdfjs-text');
    const pageSegment = capturedExtraction.segments.find((segment) => segment.page === 1);
    expect(pageSegment?.text).toContain('SYNTHETIC parcel fixture');

    // The researcher stores evidence citing the captured document by page.
    const ref = documentRef({ documentId: record.documentId, sha256: record.sha256 });
    const source = capturedSourceRecord(record, taskId);
    appendEvidence(ws, {
      taskId,
      sources: [source],
      evidence: [
        {
          evidenceId: 'ev-captured',
          subjectId: ZONING_NAME,
          fact: {
            factId: 'ev-captured',
            value: 'SYNTHETIC parcel fixture',
            supportingPassage: pageSegment!.text,
            supportingLocator: `${ref};page:1`,
            sourceId: documentSourceId(taskId, record.documentId),
            claimType: 'document-extract' as const,
            derivation: 'direct-source-quotation' as const,
          },
          confidence: 'medium' as const,
          confidenceRationale: 'captured fixture',
          recordedAt: ON,
        },
      ],
    });

    // Claim verification confirms the captured source exactly like a
    // caller-supplied document: the claim ends verified.
    const verification = verifyTaskClaims(ws, {
      taskId,
      extractionPath: extracted.relativePath,
      reviewer: supportsAll(),
      verifiedOn: ON,
    });
    const subject = verification.record.subjects.find((s) => s.subjectId === ZONING_NAME)!;
    expect(subject.verdict).toBe('verified');
    expect(verification.record.unresolvedSourceIds).not.toContain(source.sourceId);
    // Its stored source carries the captured provenance.
    const state = readEvidenceStoreFromContext(readTaskContext(ws, taskId), taskId);
    expect(state.sources[0]).toMatchObject({
      url: `${server.url}/ordinance.pdf`,
      // retrievedOn derives from the FETCH timestamp, never the run date.
      retrievedOn: record.retrievedAt.slice(0, 10),
      contentSha256: record.sha256,
      sizeBytes: record.sizeBytes,
      licence: 'not recorded at capture time',
    });
  });

  it('fails verification after the captured bytes change and extraction re-runs', async () => {
    const taskId = 'pb064-mutation';
    const { ws, bundle } = buildWorkspace(taskId);
    const server = await startLoopback({
      '/doc.pdf': { headers: { 'content-type': 'application/pdf' }, body: Buffer.from(PDF_BYTES) },
    });
    servers.push(server);
    const tool = makeWebFetchTool({ capture: captureSink(ws, taskId), allowLoopback: true });
    await tool.execute!({ url: `${server.url}/doc.pdf` });
    const manifest = readCapturedManifest(ws, taskId);
    const record = manifest.entries[0]!;
    const ref = documentRef({ documentId: record.documentId, sha256: record.sha256 });

    const first = await extractWorkspaceDocuments(ws, taskId, bundle, {
      capturedManifestPath: CAPTURED_MANIFEST_PATH,
    });
    appendEvidence(ws, {
      taskId,
      sources: [capturedSourceRecord(record, taskId)],
      evidence: [
        {
          evidenceId: 'ev-captured',
          subjectId: ZONING_NAME,
          fact: {
            factId: 'ev-captured',
            value: 'SYNTHETIC parcel fixture',
            supportingPassage: 'SYNTHETIC parcel fixture',
            supportingLocator: `${ref};page:1`,
            sourceId: documentSourceId(taskId, record.documentId),
            claimType: 'document-extract' as const,
            derivation: 'direct-source-quotation' as const,
          },
          confidence: 'medium' as const,
          confidenceRationale: 'captured fixture',
          recordedAt: ON,
        },
      ],
    });
    const before = verifyTaskClaims(ws, {
      taskId,
      extractionPath: first.relativePath,
      reviewer: supportsAll(),
      verifiedOn: ON,
    });
    expect(before.record.subjects.find((s) => s.subjectId === ZONING_NAME)!.verdict).toBe(
      'verified',
    );

    // The captured bytes change after capture. A new extraction detects the
    // drift (`source-changed`), and verification against THAT snapshot can
    // no longer confirm the claim: nothing cites unproven bytes.
    writeFileSync(
      join(ws, record.storedPath),
      Buffer.concat([Buffer.from(PDF_BYTES), Buffer.from('tampered')]),
    );
    const second = await extractWorkspaceDocuments(ws, taskId, bundle, {
      capturedManifestPath: CAPTURED_MANIFEST_PATH,
    });
    expect(second.captured[0]!.status).toBe('source-changed');
    const after = verifyTaskClaims(ws, {
      taskId,
      extractionPath: second.relativePath,
      reviewer: supportsAll(),
      verifiedOn: ON,
    });
    expect(after.record.subjects.find((s) => s.subjectId === ZONING_NAME)!.verdict).toBe(
      'unverifiable',
    );
  });

  it('re-captures identical bytes idempotently and enforces the limits', async () => {
    const taskId = 'pb064-limits';
    const { ws } = buildWorkspace(taskId);
    const first = captureSource(ws, taskId, {
      bytes: PDF_BYTES,
      url: 'https://example.com/a.pdf',
      finalUrl: 'https://example.com/a.pdf',
      contentType: 'application/pdf',
      fetchedAt: '2026-11-21T10:00:00.000Z',
      publisher: 'Example Planning',
      asOf: '2025-01-01',
      licence: 'public record',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.repeated).toBe(false);
    // Same bytes through the sink again: stored once, recorded once.
    const again = captureSource(ws, taskId, {
      bytes: PDF_BYTES,
      url: 'https://example.com/a.pdf',
      finalUrl: 'https://example.com/a.pdf',
      contentType: 'application/pdf',
      fetchedAt: '2026-11-21T11:00:00.000Z',
    });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.repeated).toBe(true);
    expect(again.record).toEqual(first.record);

    // A second, different source within the default limit of 10 works; the
    // provenance the caller knew is recorded instead of placeholders.
    const second = captureSource(ws, taskId, {
      bytes: new TextEncoder().encode('plain capture'),
      url: 'https://example.com/b.txt',
      finalUrl: 'https://example.com/b.txt',
      contentType: 'text/plain',
      fetchedAt: '2026-11-21T12:00:00.000Z',
      publisher: 'Example Planning',
      asOf: '2024-06-01',
      licence: 'public record',
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.record).toMatchObject({
      publisher: 'Example Planning',
      asOf: '2024-06-01',
      licence: 'public record',
      retrievedAt: '2026-11-21T12:00:00.000Z',
    });

    // The per-source byte cap refuses before anything is written.
    const oversized = captureSource(
      ws,
      taskId,
      {
        bytes: new Uint8Array(64 * 1024 * 1024 + 1),
        url: 'https://example.com/big.pdf',
        finalUrl: 'https://example.com/big.pdf',
        contentType: 'application/pdf',
        fetchedAt: '2026-11-21T13:00:00.000Z',
      },
      { limits: { maxBytesPerSource: 8 } },
    );
    expect(oversized.ok).toBe(false);
    if (oversized.ok) return;
    expect(oversized.reason).toContain('byte capture limit');

    // A sink bound to a store that refuses, throws: PB-063's tools never
    // return content that failed to be saved.
    const sink = captureSink(ws, taskId, {}, { limits: { maxBytesPerSource: 4 } });
    await expect(
      sink({
        kind: 'web-fetch',
        requestedUrl: 'https://example.com/c.pdf',
        finalUrl: 'https://example.com/c.pdf',
        status: 200,
        contentType: 'application/pdf',
        byteLength: 10,
        bytes: new TextEncoder().encode('too big!!'),
        fetchedAt: '2026-11-21T14:00:00.000Z',
      }),
    ).rejects.toThrow('capture limit');
    // An unextractable content type is refused by the store as well.
    const refuseSink = captureSink(ws, taskId);
    await expect(
      refuseSink({
        kind: 'web-fetch',
        requestedUrl: 'https://example.com/img',
        finalUrl: 'https://example.com/img',
        status: 200,
        contentType: 'image/png',
        byteLength: 3,
        bytes: new Uint8Array([1, 2, 3]),
        fetchedAt: '2026-11-21T15:00:00.000Z',
      }),
    ).rejects.toThrow('not extractable');
  });

  it("refuses to append to another task's captured manifest", async () => {
    const { ws } = buildWorkspace('pb064-other');
    const target = join(ws, CAPTURED_MANIFEST_PATH);
    const { mkdirSync: mk } = await import('node:fs');
    mk(join(target, '..'), { recursive: true });
    writeFileSync(
      target,
      JSON.stringify({
        formatVersion: 'captured-document-manifest-1',
        taskId: 'some-other-task',
        capturedAt: '2026-11-21T00:00:00.000Z',
        entries: [],
      }),
    );
    const outcome = captureSource(ws, 'pb064-other', {
      bytes: new TextEncoder().encode('x'),
      url: 'https://example.com/x.txt',
      finalUrl: 'https://example.com/x.txt',
      contentType: 'text/plain',
      fetchedAt: '2026-11-21T10:00:00.000Z',
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain('another task');
  });

  it('refuses to return a manifest entry whose full hash differs from the payload', async () => {
    // The document ID carries the hash's first 16 hex only, so the
    // idempotence check must compare FULL hashes: a manifest entry whose
    // full hash differs from the bytes at hand (a tampered or forged
    // manifest) is a collision, never a repeated capture (PB-064 review).
    const taskId = 'pb064-collision';
    const { ws } = buildWorkspace(taskId);
    const bytes = new TextEncoder().encode('payload A');
    const realSha = await import('node:crypto').then(({ createHash }) =>
      createHash('sha256').update(bytes).digest('hex'),
    );
    const target = join(ws, CAPTURED_MANIFEST_PATH);
    await import('node:fs').then((fs) => {
      fs.mkdirSync(join(target, '..'), { recursive: true });
      fs.writeFileSync(
        target,
        JSON.stringify({
          formatVersion: 'captured-document-manifest-1',
          taskId,
          capturedAt: '2026-11-21T00:00:00.000Z',
          entries: [
            {
              documentId: `captured-${realSha.slice(0, 16)}`,
              displayName: 'forged',
              url: 'https://example.com/a.txt',
              finalUrl: 'https://example.com/a.txt',
              publisher: 'forged',
              asOf: null,
              licence: 'forged',
              retrievedAt: '2026-11-21T00:00:00.000Z',
              contentType: 'text/plain',
              sizeBytes: bytes.byteLength,
              // Same ID prefix, different full hash: the forged record.
              sha256: `${realSha.slice(0, 16)}${'0'.repeat(48)}`,
              storedPath: 'research/captured/forged.txt',
            },
          ],
        }),
      );
    });
    const outcome = captureSource(ws, taskId, {
      bytes,
      url: 'https://example.com/a.txt',
      finalUrl: 'https://example.com/a.txt',
      contentType: 'text/plain',
      fetchedAt: '2026-11-21T10:00:00.000Z',
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain('collision');
  });

  it('returns a refusal, not a thrown error, when the record cannot validate', async () => {
    const taskId = 'pb064-record-validation';
    const { ws } = buildWorkspace(taskId);
    const longUrl = `https://example.com/${'x'.repeat(3000)}`;
    const outcome = captureSource(ws, taskId, {
      bytes: new TextEncoder().encode('content'),
      url: longUrl,
      finalUrl: longUrl,
      contentType: 'text/plain',
      fetchedAt: '2026-11-21T10:00:00.000Z',
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain('failed validation');
    // Nothing was written: no bytes, no manifest.
    const manifest = readCapturedManifest(ws, taskId);
    expect(manifest.entries).toHaveLength(0);
  });

  it('carries the captured provenance in the run record schema', async () => {
    const { TaskRecord } = await import('../../src/schemas/evaluation-run.js');
    const base = {
      taskId: 't1',
      requestFile: 'requests/one.json',
      role: 'anchor' as const,
      apn: null,
      status: 'completed' as const,
      workspacePath: 'workspaces/w',
      extraction: null,
      stages: [],
      synthesis: [],
      fields: [],
      attemptedFieldIds: [],
      remainingFieldIds: [],
      resultPath: null,
      verificationPath: null,
      verification: null,
      error: null,
    };
    // A run that captured nothing parses with the empty default.
    expect(TaskRecord.parse(base).capturedSources).toEqual([]);
    // A run that captured sources lists each with URL, time, and hash.
    const listed = TaskRecord.parse({
      ...base,
      capturedSources: [
        {
          documentId: 'captured-0123456789abcdef',
          url: 'https://example.com/ordinance.pdf',
          retrievedAt: '2026-11-21T10:00:00.000Z',
          sha256: 'a'.repeat(64),
          sizeBytes: 1234,
        },
      ],
    });
    expect(listed.capturedSources).toHaveLength(1);
    expect(listed.capturedSources[0]).toMatchObject({
      url: 'https://example.com/ordinance.pdf',
      retrievedAt: '2026-11-21T10:00:00.000Z',
      sha256: 'a'.repeat(64),
    });
    // A captured final URL longer than the old 512-character listing cap
    // parses (PB-064 review): signed or tracking URLs run long.
    const longUrl = `https://example.com/ordinance?${'q'.repeat(600)}`;
    const long = TaskRecord.parse({
      ...base,
      capturedSources: [
        {
          documentId: 'captured-0123456789abcdef',
          url: longUrl,
          retrievedAt: '2026-11-21T10:00:00.000Z',
          sha256: 'b'.repeat(64),
          sizeBytes: 1,
        },
      ],
    });
    expect(long.capturedSources[0]?.url).toBe(longUrl);
  });
});
