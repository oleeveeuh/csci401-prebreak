/**
 * PB-076: a document a person saved in a browser becomes a captured source
 * through addSuppliedSource — content-addressed like a fetch, but marked
 * "supplied by hand" with who supplied it and when, citable exactly like a
 * captured page.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import {
  addSuppliedSource,
  captureCitation,
  readCapturedManifest,
} from '../../src/orchestration/source-capture.js';
import {
  suppliedSourceBriefs,
  suppliedSourceTaskSection,
} from '../../src/orchestration/lead-follow-up.js';
import { CapturedDocumentManifest } from '../../src/schemas/source-capture.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb076sup-');
const now = () => new Date('2026-11-21T12:00:00.000Z');

function buildWorkspace(taskId: string): string {
  const bundle = roots.newRoot();
  writeFileSync(join(bundle, 'notes.md'), 'Pre-run notes.', 'utf8');
  const documents = [{ id: 'notes', name: 'notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error('manifest');
  const ws = initializeStakeholderWorkspace(
    {
      version: 1,
      taskId,
      objective: 'PB-076 supplied-source test task',
      subject: {
        apn: '0123-456-789',
        address: '100 North Main Street, Example, CA 90000',
        jurisdiction: 'City of Example',
        county: 'Example County',
        state: 'CA',
      },
      projectContext: {},
      requestedFieldIds: ['parcel.apn'],
      existingFindings: [],
      documents,
    },
    built.manifest,
    roots.newRoot(),
  );
  if (!ws.ok) throw new Error('workspace');
  return ws.workspacePath;
}

describe('PB-076: addSuppliedSource', () => {
  it('records the words, the who, the when, and the original URL; citable like a capture', () => {
    const ws = buildWorkspace('pb076-supply');
    const file = join(roots.newRoot(), 'ordinance.txt');
    writeFileSync(file, 'City of Example Zoning Ordinance\nArticle 2: residential zones.', 'utf8');
    const outcome = addSuppliedSource(
      ws,
      'pb076-supply',
      {
        filePath: file,
        url: 'https://fresnocountyca.gov/ordinance.pdf',
        suppliedBy: 'Olivia',
        displayName: 'County ordinance extract',
      },
      { now },
    );
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.repeated).toBe(false);
    expect(outcome.record.supplied).toEqual({
      how: 'supplied by hand',
      by: 'Olivia',
      at: '2026-11-21T12:00:00.000Z',
    });
    expect(outcome.record.url).toBe('https://fresnocountyca.gov/ordinance.pdf');
    expect(outcome.record.contentType).toBe('text/plain');
    expect(outcome.record.storedPath).toMatch(/^research\/captured\/[0-9a-f]{64}\.txt$/);
    // On the manifest, citable like any captured source.
    const manifest = readCapturedManifest(ws, 'pb076-supply');
    expect(manifest.entries).toHaveLength(1);
    expect(manifest.entries[0]!.supplied).toBeDefined();
    const cite = captureCitation(manifest.entries[0]!, 'pb076-supply');
    expect(cite.locatorForm).toBe('line:<n>');
    expect(String(cite.locatorPrefix)).toContain('captured-');

    // The briefs and the task section say the source was supplied by hand.
    const briefs = suppliedSourceBriefs(ws, 'pb076-supply');
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toMatchObject({
      url: 'https://fresnocountyca.gov/ordinance.pdf',
      suppliedBy: 'Olivia',
    });
    const section = suppliedSourceTaskSection(briefs);
    expect(section).toContain('supplied by hand');
    expect(section).toContain('supplied-source: ');

    // Identical bytes are stored once, and the record stands as it was.
    const repeat = addSuppliedSource(ws, 'pb076-supply', {
      filePath: file,
      url: 'https://fresnocountyca.gov/ordinance.pdf',
      suppliedBy: 'Someone else',
    });
    expect(repeat.ok).toBe(true);
    if (repeat.ok) {
      expect(repeat.repeated).toBe(true);
      expect(repeat.record.supplied?.by).toBe('Olivia');
    }
  });

  it('derives the content type from the extension and refuses what it cannot store', () => {
    const ws = buildWorkspace('pb076-supply-2');
    const dir = roots.newRoot();
    writeFileSync(join(dir, 'plan.pdf'), '%PDF-1.4 fake', 'utf8');
    writeFileSync(join(dir, 'page.html'), '<html><body>zoned</body></html>', 'utf8');
    writeFileSync(join(dir, 'image.png'), 'not really a png', 'utf8');
    writeFileSync(join(dir, 'empty.txt'), '', 'utf8');

    const pdf = addSuppliedSource(ws, 'pb076-supply-2', {
      filePath: join(dir, 'plan.pdf'),
      url: 'https://example.com/plan.pdf',
      suppliedBy: 'Olivia',
    });
    expect(pdf.ok).toBe(true);
    if (pdf.ok) expect(pdf.record.contentType).toBe('application/pdf');
    const html = addSuppliedSource(ws, 'pb076-supply-2', {
      filePath: join(dir, 'page.html'),
      url: 'https://example.com/page',
      suppliedBy: 'Olivia',
    });
    expect(html.ok).toBe(true);
    if (html.ok) expect(html.record.contentType).toBe('text/html');
    expect(
      addSuppliedSource(ws, 'pb076-supply-2', {
        filePath: join(dir, 'image.png'),
        url: 'https://example.com/image.png',
        suppliedBy: 'Olivia',
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('extension capture does not accept'),
    });
    expect(
      addSuppliedSource(ws, 'pb076-supply-2', {
        filePath: join(dir, 'empty.txt'),
        url: 'https://example.com/empty',
        suppliedBy: 'Olivia',
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('empty') });
    expect(
      addSuppliedSource(ws, 'pb076-supply-2', {
        filePath: join(dir, 'missing.txt'),
        url: 'https://example.com/missing',
        suppliedBy: 'Olivia',
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('cannot read') });
    expect(
      addSuppliedSource(ws, 'pb076-supply-2', {
        filePath: join(dir, 'plan.pdf'),
        url: 'ftp://example.com/plan.pdf',
        suppliedBy: 'Olivia',
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('http(s)') });
    // Nothing refused was stored.
    expect(readCapturedManifest(ws, 'pb076-supply-2').entries).toHaveLength(2);
  });

  it('keeps pre-PB-076 manifests readable: an entry without the supplied field parses unchanged', () => {
    const ws = buildWorkspace('pb076-supply-3');
    // A manifest written before PB-076 has no supplied field anywhere.
    const sha = 'a'.repeat(64);
    mkdirSync(join(ws, 'research/captured'), { recursive: true });
    writeFileSync(
      join(ws, 'research/captured/manifest.json'),
      `${JSON.stringify(
        {
          formatVersion: 'captured-document-manifest-1',
          taskId: 'pb076-supply-3',
          capturedAt: '2026-11-01T00:00:00.000Z',
          entries: [
            {
              documentId: `captured-${sha.slice(0, 16)}`,
              displayName: 'a fetched page',
              url: 'https://example.com/page',
              finalUrl: 'https://example.com/page',
              publisher: 'not recorded at capture time',
              asOf: null,
              licence: 'not recorded at capture time',
              retrievedAt: '2026-11-01T00:00:00.000Z',
              contentType: 'text/plain',
              sizeBytes: 5,
              sha256: sha,
              storedPath: `research/captured/${sha}.txt`,
            },
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const manifest = CapturedDocumentManifest.parse(
      JSON.parse(readFileSync(join(ws, 'research/captured/manifest.json'), 'utf8')),
    );
    expect(manifest.entries).toHaveLength(1);
    expect(manifest.entries[0]!.supplied).toBeUndefined();
    // A supplied entry names its hands; the record's sha256 identity is
    // unchanged by the marker.
    const file = join(roots.newRoot(), 'notes.txt');
    writeFileSync(file, 'saved in a browser', 'utf8');
    const outcome = addSuppliedSource(ws, 'pb076-supply-3', {
      filePath: file,
      url: 'https://example.com/notes',
      suppliedBy: 'Olivia',
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok)
      expect(outcome.record.documentId).toBe(`captured-${outcome.record.sha256.slice(0, 16)}`);
  });
});
