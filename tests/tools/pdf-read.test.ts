/**
 * PB-071: a PDF fetched by `web_fetch` is extracted at once, so the same
 * launch can read it by page with `read`. PDFs come from a loopback server;
 * the capture sink is the real PB-064 store. Nothing is spent and no public
 * site is contacted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import type { TypedTool } from '../../src/harness/types.js';
import { captureSink } from '../../src/orchestration/source-capture.js';
import { makeResearchTools } from '../../src/tools/research-tools.js';
import { CAPTURED_TEXT_DIR } from '../../src/documents/captured-pdf.js';
import { startLoopback, type LoopbackServer } from '../helpers/loopback-server.js';
import { imagePdf, pagedPdf } from '../helpers/paged-pdf.js';

const TASK = 'pb071-task';
const PAGES = [
  ['Article 2 Zoning Ordinance', 'Section 2-1 Purpose of the zones.'],
  ['Section 2-2 Allowed uses.', 'Single-family dwelling is permitted in AE20.'],
  ['Section 2-3 Development standards.', 'Maximum height: 35 feet.'],
];

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(routes: Record<string, Uint8Array | string>) {
  const workspace = mkdtempSync(join(tmpdir(), 'pb071-'));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  const server: LoopbackServer = await startLoopback(
    Object.fromEntries(
      Object.entries(routes).map(([path, body]) => [
        path,
        {
          headers: {
            'content-type': typeof body === 'string' ? 'text/plain' : 'application/pdf',
          },
          body,
        },
      ]),
    ),
  );
  cleanups.push(() => server.close());
  const tools = makeResearchTools({
    workspaceRoot: workspace,
    capture: captureSink(workspace, TASK),
    allowLoopback: true,
  });
  const byName = (name: string): TypedTool => tools.find((tool) => tool.name === name)!;
  const call = async (name: string, input: unknown) =>
    (await byName(name).execute!(input)) as Record<string, unknown> & {
      outcome: string;
      text?: string | null;
      pdf?: Record<string, unknown>;
      captured?: { storedPath: string; cite: { locatorPrefix: string; locatorForm: string } };
      reason?: string;
      detail?: string;
    };
  return { workspace, server, call };
}

describe('PB-071: reading a captured PDF in the launch that fetched it', () => {
  it('returns the first page with web_fetch, and pages through the rest with read', async () => {
    const { workspace, server, call } = await setup({ '/ordinance.pdf': pagedPdf(PAGES) });
    const fetched = await call('web_fetch', { url: `${server.url}/ordinance.pdf` });
    expect(fetched.outcome).toBe('fetched');
    expect(fetched.text).toContain('Article 2 Zoning Ordinance');
    expect(fetched.pdf).toMatchObject({
      status: 'text',
      page: 1,
      totalPages: 3,
      pagesWithText: [1, 2, 3],
      locator: 'page:1',
      nextPage: 2,
    });
    expect(fetched.captured!.cite.locatorForm).toBe('page:<n>');
    const path = fetched.captured!.storedPath;
    expect(path).toMatch(/^research\/captured\/[a-f0-9]{64}\.pdf$/);
    // Extracted at capture, kept beside it.
    expect(readdirSync(join(workspace, CAPTURED_TEXT_DIR))).toHaveLength(1);

    const second = await call('read', { path, page: 2 });
    expect(second.outcome).toBe('read');
    expect(second.text).toContain('Single-family dwelling is permitted in AE20.');
    expect(second.text).not.toContain('Maximum height');
    expect(second.pdf).toMatchObject({ page: 2, locator: 'page:2', nextPage: 3 });

    // find without page jumps to the first page containing the phrase.
    const found = await call('read', { path, find: 'maximum height' });
    expect(found.text).toContain('Maximum height: 35 feet.');
    expect(found.pdf).toMatchObject({
      page: 3,
      locator: 'page:3',
      matchPages: [3],
      nextPage: null,
    });

    // A page past the end says so instead of throwing.
    const past = await call('read', { path, page: 9 });
    expect(past).toMatchObject({ outcome: 'refused', reason: 'no-such-page' });
    expect(past.detail).toBe('the PDF has 3 pages; there is no page 9');

    const nowhere = await call('read', { path, find: 'not in this ordinance' });
    expect(nowhere).toMatchObject({ outcome: 'refused', reason: 'no-such-page' });
    expect(nowhere.detail).toContain('does not occur on any page');
  });

  it('says plainly that an image-only PDF has no text to read', async () => {
    const { server, call } = await setup({ '/scan.pdf': imagePdf(2) });
    const fetched = await call('web_fetch', { url: `${server.url}/scan.pdf` });
    expect(fetched.outcome).toBe('fetched');
    expect(fetched.text).toBeNull();
    expect(fetched.window).toBeNull();
    expect(fetched.pdf).toMatchObject({ status: 'no-text', totalPages: 2, pagesWithText: [] });
    expect(String(fetched.pdf!['note'])).toMatch(/no text layer.*no OCR engine/);
    const read = await call('read', { path: fetched.captured!.storedPath });
    expect(read).toMatchObject({ outcome: 'refused', reason: 'no-text-layer' });
    expect(read.detail).toMatch(/no text layer/);
  });

  it('refuses a PDF over the extraction limits with the reason', async () => {
    // 101 pages: over extraction's default 100-page limit.
    const pages = Array.from({ length: 101 }, (_, index) => [`Page ${index + 1}`]);
    const { workspace, server, call } = await setup({ '/long.pdf': pagedPdf(pages) });
    const fetched = await call('web_fetch', { url: `${server.url}/long.pdf` });
    expect(fetched.outcome).toBe('fetched');
    expect(fetched.text).toBeNull();
    expect(fetched.pdf).toMatchObject({ status: 'refused', page: null });
    expect(String(fetched.pdf!['note'])).toBe(
      'the PDF could not be extracted (limit-exceeded): page limit exceeded',
    );
    const read = await call('read', { path: fetched.captured!.storedPath, page: 1 });
    expect(read).toMatchObject({ outcome: 'refused', reason: 'pdf-not-extracted' });
    expect(read.detail).toContain('page limit exceeded');
    // The bytes are still captured for provenance.
    expect(existsSync(join(workspace, fetched.captured!.storedPath))).toBe(true);
  });

  it('refuses page on a file that is not a captured PDF, and still refuses other binaries', async () => {
    const { workspace, call } = await setup({});
    writeFileSync(join(workspace, 'notes.md'), 'line one\nline two');
    writeFileSync(join(workspace, 'loose.pdf'), Buffer.concat([pagedPdf(PAGES), Buffer.from([0])]));
    expect(await call('read', { path: 'notes.md', page: 1 })).toMatchObject({
      outcome: 'refused',
      reason: 'page-not-applicable',
    });
    // A PDF the task did not capture is not read by page: it stays binary.
    expect(await call('read', { path: 'loose.pdf' })).toMatchObject({
      outcome: 'refused',
      reason: 'binary-content',
    });
    expect((await call('read', { path: 'notes.md' })).text).toBe('1\tline one\n2\tline two');
  });
});
