import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  extractDocument,
  extractWorkspaceDocuments,
  readDocumentExtractions,
} from '../../src/documents/extraction.js';
import { buildDocumentManifestFromRequest } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { artifactHash } from '../../src/orchestration/task-artifacts.js';
import { sponsorContractPath } from '../../src/schemas/field-catalog.js';
// @ts-expect-error Test-only synthetic PDF generator is plain ESM.
import { syntheticPdf } from '../../scripts/synthetic-pdf.mjs';

const roots: string[] = [];
const root = () => {
  const path = mkdtempSync(join(tmpdir(), 'prebreak-extract-'));
  roots.push(path);
  return path;
};
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
function setup(name: string, bytes: Buffer | string | null) {
  const bundle = root();
  if (bytes !== null) writeFileSync(join(bundle, name), bytes);
  const request = JSON.parse(readFileSync(sponsorContractPath('input.example.json'), 'utf8'));
  request.documents = [{ id: 'synthetic-document', name, path: name }];
  const manifest = buildDocumentManifestFromRequest(request, bundle);
  if (!manifest.ok) throw new Error(JSON.stringify(manifest));
  return { bundle, request, manifest: manifest.manifest, entry: manifest.manifest.entries[0]! };
}
describe('document extraction', () => {
  it.each(['txt', 'md', 'csv', 'json'])(
    'extracts strict UTF-8 %s with stable line and byte provenance',
    async (ext) => {
      const bytes = ext === 'json' ? '[\n "synthetic"\n]' : 'Synthetic first line\r\nSecond line';
      const { entry, bundle } = setup(`fixture.${ext}`, bytes);
      const extracted = await extractDocument(entry, bundle);
      expect(extracted.status).toBe('success');
      expect(extracted.observedSha256).toBe(artifactHash(bytes));
      expect(extracted.segments[0]!.line).toBe(1);
      expect(extracted.segments[1]!.line).toBe(2);
      expect(await extractDocument(entry, bundle)).toEqual(extracted);
      expect(readFileSync(join(bundle, entry.originalPath), 'utf8')).toBe(bytes);
    },
  );
  it.each([
    ['text', 'success'],
    ['blank', 'empty'],
    ['image', 'ocr-needed'],
    ['encrypted', 'encrypted'],
  ])('parses synthetic PDF %s as %s', async (mode, status) => {
    const { entry, bundle } = setup('synthetic.pdf', syntheticPdf(mode));
    const extracted = await extractDocument(entry, bundle);
    expect(extracted.status, extracted.reason ?? '').toBe(status);
    expect(extracted.attempted).toBe(true);
    expect(extracted.method.version).toBe('6.4.299');
    if (mode === 'text') {
      expect(extracted.segments[0]!.page).toBe(1);
      expect(extracted.segments[0]!.text).toContain('SYNTHETIC parcel fixture');
    }
    if (mode === 'image') expect(extracted.pages).toEqual([{ page: 1, outcome: 'ocr-needed' }]);
  });
  it('distinguishes successful empty text from missing and unsupported unattempted extraction', async () => {
    for (const [name, bytes, status, attempted] of [
      ['empty.txt', '', 'empty', true],
      ['missing.txt', null, 'missing', false],
      ['drawing.dwg', 'synthetic', 'unsupported', false],
    ] as const) {
      const { entry, bundle } = setup(name, bytes);
      expect(await extractDocument(entry, bundle)).toMatchObject({ status, attempted });
    }
  });
  it('reports invalid UTF-8 and corrupt PDF, without emitting partial text', async () => {
    for (const [name, bytes] of [
      ['bad.txt', Buffer.from([0xc3, 0x28])],
      ['bad.pdf', Buffer.from('%PDF-1.7\nbroken')],
    ] as const) {
      const { entry, bundle } = setup(name, bytes);
      expect(await extractDocument(entry, bundle)).toMatchObject({
        status: 'corrupt',
        segments: [],
      });
    }
  });
  it('review fix: extracts a legacy-encoded HTML page instead of calling it corrupt', async () => {
    const page = Buffer.from(
      [...'<!DOCTYPE html>\n<p>Front setback: 20 ft (r\u00e9sidentiel)</p>'].map((c) =>
        c.charCodeAt(0),
      ),
    );
    const { entry, bundle } = setup('page.txt', page);
    const result = await extractDocument(entry, bundle);
    expect(result).toMatchObject({
      status: 'success',
      // An HTML page is segmented as its readable text (html-text.ts).
      method: { name: 'html-text', version: '1:windows-1252' },
    });
    expect(result.segments.map((s) => s.text)).toEqual(['Front setback: 20 ft (résidentiel)']);
  });
  it('detects changed bytes under the original manifest hash', async () => {
    const { entry, bundle } = setup('change.txt', 'old');
    writeFileSync(join(bundle, 'change.txt'), 'new');
    expect(await extractDocument(entry, bundle)).toMatchObject({
      status: 'source-changed',
      attempted: false,
      segments: [],
      observedSha256: artifactHash('new'),
    });
  });
  it('bounds input bytes, text output and PDF time', async () => {
    const { entry, bundle } = setup('limits.txt', '123456');
    expect((await extractDocument(entry, bundle, { maxBytes: 3 })).status).toBe('unreadable');
    expect((await extractDocument(entry, bundle, { maxCharacters: 3 })).status).toBe(
      'limit-exceeded',
    );
    const pdf = setup('time.pdf', syntheticPdf());
    expect((await extractDocument(pdf.entry, pdf.bundle, { timeoutMs: 1 })).status).toBe(
      'limit-exceeded',
    );
    expect((await extractDocument(pdf.entry, pdf.bundle, { maxCharacters: 1 })).status).toBe(
      'limit-exceeded',
    );
    const pages = setup('pages.pdf', syntheticPdf('text', 2));
    expect((await extractDocument(pages.entry, pages.bundle, { maxPages: 1 })).status).toBe(
      'limit-exceeded',
    );
    const lines = setup('lines.txt', 'one\ntwo');
    expect((await extractDocument(lines.entry, lines.bundle, { maxSegments: 1 })).status).toBe(
      'limit-exceeded',
    );
  });
  it('preserves PB-009 configurable bounds while capping the extraction phase', async () => {
    const { request, bundle, entry } = setup('small.txt', 'synthetic');
    const manifest = buildDocumentManifestFromRequest(request, bundle, {
      maxBytes: 128 * 1024 * 1024,
    });
    expect(manifest.ok && manifest.manifest.entries[0]!.status).toBe('available');
    await expect(extractDocument(entry, bundle, { maxBytes: 128 * 1024 * 1024 })).rejects.toThrow();
  });
  it('never follows a new path escape into another bundle', async () => {
    const { entry, bundle } = setup('file.txt', 'safe');
    const outside = root();
    writeFileSync(join(outside, 'file.txt'), 'outside');
    // A directory junction is portable on Windows without developer mode.
    symlinkSync(outside, join(bundle, 'redirect'), 'junction');
    const changed = {
      ...entry,
      originalPath: 'redirect/file.txt',
      normalizedPath: 'redirect/file.txt',
    };
    expect((await extractDocument(changed, bundle)).status).toBe('outside-root');
  });
  it('persists and reloads derived artifacts, preserving intake and originals', async () => {
    const { request, manifest, bundle } = setup('readme.md', 'Synthetic\nEvidence');
    const ws = initializeStakeholderWorkspace(request, manifest, root());
    if (!ws.ok) throw new Error(JSON.stringify(ws));
    const before = readFileSync(join(ws.workspacePath, 'inputs/document-manifest.json'));
    const saved = await extractWorkspaceDocuments(ws.workspacePath, request.taskId, bundle);
    expect(readDocumentExtractions(ws.workspacePath, request.taskId, saved.relativePath)).toEqual(
      saved.results,
    );
    expect((await extractWorkspaceDocuments(ws.workspacePath, request.taskId, bundle)).path).toBe(
      saved.path,
    );
    expect(readFileSync(join(ws.workspacePath, 'inputs/document-manifest.json'))).toEqual(before);
    await expect(extractWorkspaceDocuments(ws.workspacePath, 'other', bundle)).rejects.toThrow(
      'task mismatch',
    );
    writeFileSync(saved.path, '{}');
    expect(() =>
      readDocumentExtractions(ws.workspacePath, request.taskId, saved.relativePath),
    ).toThrow('hash mismatch');
  });
});
