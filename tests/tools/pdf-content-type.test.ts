/**
 * Code review fix: a PDF sent with the wrong content type. The fetch guard
 * judges a PDF by its %PDF- header as well as its label, so a mislabelled
 * PDF is read, captured, and extracted as a PDF; a generic binary label is
 * accepted only for a PDF; and a body labelled application/pdf that is not
 * one is refused. Loopback servers only; no public site is contacted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import type { TypedTool } from '../../src/harness/types.js';
import { captureSink } from '../../src/orchestration/source-capture.js';
import { makeResearchTools } from '../../src/tools/research-tools.js';
import { makeWebFetchTool } from '../../src/tools/web-fetch.js';
import type { GuardedCapture } from '../../src/tools/guarded-fetch.js';
import { CAPTURED_MANIFEST_PATH } from '../../src/schemas/source-capture.js';
import { startLoopback } from '../helpers/loopback-server.js';
import { pagedPdf } from '../helpers/paged-pdf.js';

const TASK = 'pdf-content-type';
const PAGES = [['Article 2 Zoning Ordinance', 'Single-family dwelling is permitted in AE20.']];

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Reply = Record<string, unknown> & {
  outcome: string;
  contentType?: string | null;
  text?: string | null;
  pdf?: Record<string, unknown>;
  captured?: { storedPath: string; cite: { locatorForm: string } } | null;
  reason?: string;
  detail?: string;
};

async function serve(contentType: string, body: Uint8Array | string): Promise<string> {
  const server = await startLoopback({
    '/doc': { headers: { 'content-type': contentType }, body },
  });
  cleanups.push(() => server.close());
  return `${server.url}/doc`;
}

/** web_fetch wired as a run wires it: the real capture store and PDF reader. */
async function fetchIntoWorkspace(contentType: string, body: Uint8Array | string) {
  const url = await serve(contentType, body);
  const workspace = mkdtempSync(join(tmpdir(), 'pdf-ct-'));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  const tools = makeResearchTools({
    workspaceRoot: workspace,
    capture: captureSink(workspace, TASK),
    allowLoopback: true,
  });
  const webFetch = tools.find((tool) => tool.name === 'web_fetch') as TypedTool;
  const reply = (await webFetch.execute!({ url })) as Reply;
  const manifestFile = join(workspace, CAPTURED_MANIFEST_PATH);
  const entries = (): { contentType: string; storedPath: string }[] =>
    (JSON.parse(readFileSync(manifestFile, 'utf8')) as { entries: never[] }).entries;
  return { reply, entries };
}

/** web_fetch with an in-memory sink, for the guard's accept/refuse rules. */
async function fetchInMemory(contentType: string, body: Uint8Array | string) {
  const url = await serve(contentType, body);
  const captured: GuardedCapture[] = [];
  const tool = makeWebFetchTool({
    capture: (capture) => {
      captured.push(capture);
    },
    allowLoopback: true,
  });
  const reply = (await tool.execute!({ url })) as Reply;
  return { reply, captured };
}

const prefixed = (prefix: number[], body: Uint8Array): Uint8Array =>
  Uint8Array.from([...prefix, ...body]);

describe('code review fix: a PDF sent with the wrong content type', () => {
  it.each(['text/plain', 'text/html', 'application/json'])(
    'reads a PDF labelled %s as a PDF: page text, page locator, captured as a PDF',
    async (label) => {
      const { reply, entries } = await fetchIntoWorkspace(label, pagedPdf(PAGES));
      expect(reply.outcome).toBe('fetched');
      expect(reply.contentType).toBe('application/pdf');
      expect(reply.text).toContain('Single-family dwelling is permitted in AE20.');
      expect(reply.text).not.toContain('%PDF-');
      expect(reply.pdf).toMatchObject({ status: 'text', page: 1, locator: 'page:1' });
      expect(reply.captured!.storedPath).toMatch(/^research\/captured\/[a-f0-9]{64}\.pdf$/);
      expect(reply.captured!.cite.locatorForm).toBe('page:<n>');
      expect(entries()).toEqual([
        expect.objectContaining({
          contentType: 'application/pdf',
          storedPath: reply.captured!.storedPath,
        }),
      ]);
    },
  );

  it.each(['application/octet-stream', 'binary/octet-stream'])(
    'accepts a PDF labelled %s and reads it as a PDF',
    async (label) => {
      const { reply, entries } = await fetchIntoWorkspace(label, pagedPdf(PAGES));
      expect(reply.outcome).toBe('fetched');
      expect(reply.contentType).toBe('application/pdf');
      expect(reply.text).toContain('Article 2 Zoning Ordinance');
      expect(entries()[0]!.contentType).toBe('application/pdf');
    },
  );

  it('recognises a PDF after a byte-order mark and leading whitespace', async () => {
    const bom = await fetchInMemory(
      'text/plain',
      prefixed([0xef, 0xbb, 0xbf], Buffer.from('%PDF-1.4\n%fixture\n')),
    );
    expect(bom.reply).toMatchObject({ outcome: 'fetched', contentType: 'application/pdf' });
    expect(bom.reply.text).toBeNull();
    expect(bom.captured[0]!.contentType).toBe('application/pdf');
    const spaced = await fetchInMemory(
      'text/plain',
      prefixed([0x0d, 0x0a, 0x20, 0x09], Buffer.from('%PDF-1.4\n%fixture\n')),
    );
    expect(spaced.reply).toMatchObject({ outcome: 'fetched', contentType: 'application/pdf' });
    expect(spaced.reply.text).toBeNull();
  });

  it('keeps a text page that merely mentions %PDF- as text', async () => {
    const { reply, captured } = await fetchInMemory(
      'text/plain',
      'Every PDF file opens with the bytes %PDF- and a version.\n',
    );
    expect(reply).toMatchObject({ outcome: 'fetched', contentType: 'text/plain' });
    expect(reply.text).toContain('Every PDF file opens with the bytes %PDF-');
    expect(captured[0]!.contentType).toBe('text/plain');
  });

  it('refuses a non-PDF body labelled octet-stream, capturing nothing', async () => {
    const { reply, captured } = await fetchInMemory(
      'application/octet-stream',
      Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]),
    );
    expect(reply).toMatchObject({ outcome: 'refused', reason: 'disallowed-content-type' });
    expect(reply.detail).toMatch(/only for a PDF/);
    expect(captured).toHaveLength(0);
  });

  it('refuses a body labelled application/pdf that is not a PDF, capturing nothing', async () => {
    const { reply, captured } = await fetchInMemory(
      'application/pdf',
      '<html><body>Please sign in to view this document.</body></html>',
    );
    expect(reply).toMatchObject({ outcome: 'refused', reason: 'disallowed-content-type' });
    expect(reply.detail).toMatch(/no %PDF- header/);
    expect(captured).toHaveLength(0);
  });

  it('accepts a labelled PDF whose header sits within the first 1024 bytes', async () => {
    const { reply, captured } = await fetchInMemory(
      'application/pdf',
      prefixed([...Buffer.from('junk-before-header\n')], Buffer.from('%PDF-1.4\n%fixture\n')),
    );
    expect(reply).toMatchObject({ outcome: 'fetched', contentType: 'application/pdf' });
    expect(captured).toHaveLength(1);
  });
});
