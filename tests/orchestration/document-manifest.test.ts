import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDocumentManifestFromDocuments,
  buildDocumentManifestFromRequest,
} from '../../src/orchestration/document-manifest.js';
import { parseResearchRequest } from '../../src/schemas/index.js';

const sponsorExample = () =>
  JSON.parse(readFileSync('examples/sponsor/input.example.json', 'utf8')) as {
    taskId: string;
    documents: Array<{ id: string; name: string; path: string }>;
  };

// Known bytes and their precomputed SHA-256, so a hash of the wrong input
// (for example of the path instead of the bytes) cannot pass. Each declared
// format gets bytes that genuinely satisfy its verification rule.
const SAMPLE_BYTES = 'PREBREAK-PB-009 sample document bytes\n';
const SAMPLE_SHA256 = '6ddd6f27795df9f6e11f418a21916afbbe2daecdfcde31b0fa46f49bde5edd1b';
const PDF_BYTES = '%PDF-1.7\n% prebreak fixture\n';
const PDF_SHA256 = 'd44114a70d8b5b8e55781b9d7e929e0b64b9373298998c14e72ce1923028fb02';
const JSON_BYTES = '{"prebreak":true}\n';
const JSON_SHA256 = '0ada763ef5d30827dd677f3a048d5b9f7dce10a01e0df3fa84a782f5717038f1';
const BINARY_BYTES = 'PK\u0003\u0004\u0000\u0000\u0000\u0000 binary payload\n';

const roots: string[] = [];
const newRoot = () => {
  const path = mkdtempSync(join(tmpdir(), 'prebreak-manifest-test-'));
  roots.push(path);
  return path;
};
const write = (bundleRoot: string, path: string, bytes: string = SAMPLE_BYTES) => {
  const absolute = join(bundleRoot, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
};
afterEach(() => {
  for (const path of roots.splice(0)) {
    // Resolve and bound every recursive cleanup to this test's temp directory.
    const rel = relative(resolve(tmpdir()), resolve(path));
    if (isAbsolute(rel) || !/^prebreak-manifest-test-[^\\/]+$/.test(rel)) {
      throw new Error('unsafe test cleanup');
    }
    rmSync(path, { recursive: true, force: true });
  }
});

describe('document manifest builder', () => {
  it('turns a validated request with a readable document into a manifest entry', () => {
    const example = sponsorExample();
    const documentPath = 'documents/project-description.pdf';
    const bundleRoot = newRoot();
    write(bundleRoot, documentPath, PDF_BYTES);
    const result = buildDocumentManifestFromRequest(example, bundleRoot, {
      now: () => new Date(0),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).toEqual({
      taskId: example.taskId,
      pathBase: 'caller-input-bundle',
      createdAt: '1970-01-01T00:00:00.000Z',
      entries: [
        {
          documentId: example.documents[0]!.id,
          displayName: 'Project description.pdf',
          originalPath: documentPath,
          normalizedPath: documentPath,
          status: 'available',
          reason: null,
          sizeBytes: PDF_BYTES.length,
          sha256: PDF_SHA256,
          format: 'pdf',
        },
      ],
    });
  });

  it('preserves document IDs, display names, and original path text exactly', () => {
    const reference = {
      id: ' doc-1 ',
      name: '  spaced  name.PDF ',
      path: 'documents/file with spaces+plus.pdf',
    };
    const bundleRoot = newRoot();
    write(bundleRoot, reference.path);
    const result = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [reference] },
      bundleRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries[0]).toMatchObject({
      documentId: ' doc-1 ',
      displayName: '  spaced  name.PDF ',
      originalPath: 'documents/file with spaces+plus.pdf',
    });
  });

  it.each([
    '/absolute.pdf',
    '../outside.pdf',
    'documents/../secret.pdf',
    'C:/file.pdf',
    'C:\\file.pdf',
    'documents//double.pdf',
    './trailing.pdf',
    // Windows aliasing: a device name, and a trailing dot Win32 would strip.
    'documents/NUL.pdf',
    'documents/scan.pdf.',
  ])('rejects unsafe path %s before any filesystem access', (path) => {
    // The root does not exist: reaching the filesystem would flip the failure
    // mode from path validation to root access, so this pins the order.
    const result = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path }] },
      join(newRoot(), 'does-not-exist'),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((error) => /input-bundle path/.test(error.message))).toBe(true);
    }
  });

  it('rejects traversal with the document index in the issue path', () => {
    const result = buildDocumentManifestFromRequest(
      { ...sponsorExample(), documents: [{ id: 'doc-1', name: 'x', path: '../secret.pdf' }] },
      newRoot(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]).toMatchObject({ path: ['documents', 0, 'path'] });
    }
  });

  it('keeps missing documents visible in the manifest instead of failing the build', () => {
    // The sponsor's Project description.pdf was never supplied; the manifest
    // must record that fact, not drop the reference or fabricate metadata.
    const example = sponsorExample();
    const result = buildDocumentManifestFromRequest(example, newRoot());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries[0]).toEqual({
      documentId: example.documents[0]!.id,
      displayName: 'Project description.pdf',
      originalPath: 'documents/project-description.pdf',
      normalizedPath: 'documents/project-description.pdf',
      status: 'missing',
      reason: 'no file at the referenced path',
      sizeBytes: null,
      sha256: null,
      format: null,
    });
  });

  it('marks a directory where a document was expected as unreadable', () => {
    const bundleRoot = newRoot();
    mkdirSync(join(bundleRoot, 'documents/fax.pdf'), { recursive: true });
    const result = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path: 'documents/fax.pdf' }] },
      bundleRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries[0]).toMatchObject({
      status: 'unreadable',
      sha256: null,
      sizeBytes: null,
    });
    expect(result.manifest.entries[0]!.reason).toMatch(/not a regular file/);
  });

  it.skipIf(process.platform === 'win32')(
    'marks permission-denied documents as unreadable without a hash',
    () => {
      const bundleRoot = newRoot();
      write(bundleRoot, 'documents/locked.pdf');
      chmodSync(join(bundleRoot, 'documents/locked.pdf'), 0o000);
      const result = buildDocumentManifestFromDocuments(
        { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path: 'documents/locked.pdf' }] },
        bundleRoot,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.manifest.entries[0]).toMatchObject({ status: 'unreadable', sha256: null });
    },
  );

  it('records an over-limit document as unreadable without claiming its bytes', () => {
    const bundleRoot = newRoot();
    write(bundleRoot, 'documents/large.pdf', PDF_BYTES);
    const over = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path: 'documents/large.pdf' }] },
      bundleRoot,
      { maxBytes: 8 },
    );
    expect(over.ok).toBe(true);
    if (!over.ok) return;
    // A refusal, not a truncated read: no size, hash, or format is recorded,
    // and the reason says the builder chose not to read the bytes.
    expect(over.manifest.entries[0]).toMatchObject({
      status: 'unreadable',
      sizeBytes: null,
      sha256: null,
      format: null,
    });
    expect(over.manifest.entries[0]!.reason).toMatch(/exceeds the 8-byte read limit/);
    // At the limit exactly, the same document reads normally.
    const at = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path: 'documents/large.pdf' }] },
      bundleRoot,
      { maxBytes: PDF_BYTES.length },
    );
    expect(at.ok).toBe(true);
    if (!at.ok) return;
    expect(at.manifest.entries[0]).toMatchObject({
      status: 'available',
      sizeBytes: PDF_BYTES.length,
      sha256: PDF_SHA256,
    });
  });

  it('captures size, format, and a precomputed hash for verified documents', () => {
    const bundleRoot = newRoot();
    const cases = [
      { path: 'documents/description.pdf', bytes: PDF_BYTES, sha256: PDF_SHA256, format: 'pdf' },
      { path: 'documents/notes.txt', bytes: SAMPLE_BYTES, sha256: SAMPLE_SHA256, format: 'text' },
      { path: 'documents/data.json', bytes: JSON_BYTES, sha256: JSON_SHA256, format: 'json' },
      { path: 'documents/table.csv', bytes: SAMPLE_BYTES, sha256: SAMPLE_SHA256, format: 'csv' },
    ] as const;
    for (const { path, bytes, sha256, format } of cases) {
      write(bundleRoot, path, bytes);
      const result = buildDocumentManifestFromDocuments(
        { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path }] },
        bundleRoot,
      );
      expect(result.ok, path).toBe(true);
      if (!result.ok) return;
      expect(result.manifest.entries[0]).toMatchObject({
        status: 'available',
        sizeBytes: Buffer.byteLength(bytes),
        sha256,
        format,
      });
    }
    // An empty readable file: size zero, real empty-input hash, no invention.
    write(bundleRoot, 'documents/empty.txt', '');
    const empty = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path: 'documents/empty.txt' }] },
      bundleRoot,
    );
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(empty.manifest.entries[0]).toMatchObject({
      status: 'available',
      sizeBytes: 0,
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    });
  });

  it('records unsupported formats as readable but not consumable', () => {
    const bundleRoot = newRoot();
    write(bundleRoot, 'documents/scan.docx');
    const result = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path: 'documents/scan.docx' }] },
      bundleRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries[0]).toMatchObject({
      status: 'unsupported',
      format: null,
      sizeBytes: SAMPLE_BYTES.length,
      sha256: SAMPLE_SHA256,
    });
  });

  it('marks a .pdf whose bytes carry no %PDF- header as corrupt, not available', () => {
    const bundleRoot = newRoot();
    // Plain text wearing a .pdf name: the claim is contradicted, the bytes
    // are still hashed, and the format is not recorded as pdf.
    write(bundleRoot, 'documents/mislabeled.pdf', SAMPLE_BYTES);
    const result = buildDocumentManifestFromDocuments(
      {
        taskId: 'task-1',
        documents: [{ id: 'doc-1', name: 'x', path: 'documents/mislabeled.pdf' }],
      },
      bundleRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries[0]).toMatchObject({
      status: 'corrupt',
      format: null,
      sizeBytes: SAMPLE_BYTES.length,
      sha256: SAMPLE_SHA256,
    });
    expect(result.manifest.entries[0]!.reason).toMatch(/no %PDF- header/);
  });

  it.each([
    ['unparseable json', 'documents/broken.json', SAMPLE_BYTES, /does not parse/],
    ['binary content in a text format', 'documents/payload.txt', BINARY_BYTES, /NUL/],
    ['an empty file with a format claim', 'documents/empty.json', '', /does not parse/],
    ['an empty file claiming pdf', 'documents/empty.pdf', '', /no %PDF- header/],
  ])('marks %s as corrupt', (_label, path, bytes, reason) => {
    const bundleRoot = newRoot();
    write(bundleRoot, path, bytes);
    const result = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path }] },
      bundleRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries[0]).toMatchObject({
      status: 'corrupt',
      format: null,
      sizeBytes: Buffer.byteLength(bytes),
      sha256: createHash('sha256').update(Buffer.from(bytes, 'utf8')).digest('hex'),
    });
    expect(result.manifest.entries[0]!.reason).toMatch(reason);
  });

  it('records an uppercase extension as the same format claim', () => {
    const bundleRoot = newRoot();
    write(bundleRoot, 'documents/description.PDF', PDF_BYTES);
    const result = buildDocumentManifestFromDocuments(
      {
        taskId: 'task-1',
        documents: [{ id: 'doc-1', name: 'x', path: 'documents/description.PDF' }],
      },
      bundleRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries[0]).toMatchObject({ status: 'available', format: 'pdf' });
  });

  it('refuses to read through a directory link that escapes the input-bundle root', () => {
    // A 'junction' needs no privileges on Windows and is an ordinary symlink
    // on POSIX, so this containment rule is exercised on every platform.
    const bundleRoot = newRoot();
    const outsideDir = newRoot();
    write(outsideDir, 'secret.pdf', SAMPLE_BYTES);
    symlinkSync(outsideDir, join(bundleRoot, 'linked'), 'junction');
    const result = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path: 'linked/secret.pdf' }] },
      bundleRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries[0]).toMatchObject({
      status: 'outside-root',
      sizeBytes: null,
      sha256: null,
    });
    expect(result.manifest.entries[0]!.reason).toMatch(/outside the input-bundle root/);
    // The outside bytes were never trusted: their hash appears nowhere.
    expect(JSON.stringify(result.manifest)).not.toContain(SAMPLE_SHA256);
  });

  it('follows a directory link that stays inside the root', () => {
    const bundleRoot = newRoot();
    write(bundleRoot, 'documents/real.pdf', PDF_BYTES);
    symlinkSync(join(bundleRoot, 'documents'), join(bundleRoot, 'linked'), 'junction');
    const result = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path: 'linked/real.pdf' }] },
      bundleRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries[0]).toMatchObject({
      status: 'available',
      format: 'pdf',
      sha256: PDF_SHA256,
    });
  });

  it.skipIf(process.platform === 'win32')(
    'reads a file symlink inside the root and a dangling one as missing',
    (ctx) => {
      const bundleRoot = newRoot();
      write(bundleRoot, 'documents/real.pdf', PDF_BYTES);
      try {
        symlinkSync(
          join(bundleRoot, 'documents/real.pdf'),
          join(bundleRoot, 'documents/inside-link.pdf'),
        );
        symlinkSync(
          join(bundleRoot, 'documents/gone.pdf'),
          join(bundleRoot, 'documents/dangling.pdf'),
        );
      } catch {
        // File symlinks can be denied even where junctions work; the
        // junction tests above carry the containment coverage.
        ctx.skip();
      }
      const result = buildDocumentManifestFromDocuments(
        {
          taskId: 'task-1',
          documents: [
            { id: 'doc-1', name: 'x', path: 'documents/inside-link.pdf' },
            { id: 'doc-2', name: 'y', path: 'documents/dangling.pdf' },
          ],
        },
        bundleRoot,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.manifest.entries[0]).toMatchObject({
        status: 'available',
        sha256: PDF_SHA256,
      });
      expect(result.manifest.entries[1]).toMatchObject({ status: 'missing' });
    },
  );

  it('only lists referenced documents, never other files in the root', () => {
    const bundleRoot = newRoot();
    write(bundleRoot, 'documents/referenced.pdf');
    write(bundleRoot, 'documents/unreferenced.pdf');
    const result = buildDocumentManifestFromDocuments(
      {
        taskId: 'task-1',
        documents: [{ id: 'doc-1', name: 'x', path: 'documents/referenced.pdf' }],
      },
      bundleRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries).toHaveLength(1);
    expect(result.manifest.entries[0]!.originalPath).toBe('documents/referenced.pdf');
  });

  it('rejects duplicate document IDs in raw document inputs', () => {
    const result = buildDocumentManifestFromDocuments(
      {
        taskId: 'task-1',
        documents: [
          { id: 'doc-1', name: 'x', path: 'documents/a.pdf' },
          { id: 'doc-1', name: 'y', path: 'documents/b.pdf' },
        ],
      },
      newRoot(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((error) => error.message)).toEqual(
        expect.arrayContaining([expect.stringMatching(/duplicate document ID/)]),
      );
    }
  });

  it('rejects a request that fails PB-008 validation with issue paths', () => {
    const result = buildDocumentManifestFromRequest({ taskId: '' }, newRoot());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it.each([
    ['relative root', () => 'relative-root'],
    ['traversing root', () => join(newRoot(), '..', 'escape')],
    [
      'file instead of directory',
      () => {
        const bundleRoot = newRoot();
        write(bundleRoot, 'not-a-directory.pdf');
        return join(bundleRoot, 'not-a-directory.pdf');
      },
    ],
  ])('rejects an unusable input-bundle root: %s', (_label, makeRoot) => {
    const result = buildDocumentManifestFromDocuments(
      { taskId: 'task-1', documents: [{ id: 'doc-1', name: 'x', path: 'documents/a.pdf' }] },
      makeRoot(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]!.path).toEqual(['inputBundleRoot']);
    }
  });
});

describe('PB-006 shared request fixtures through the manifest', () => {
  const buildFixture = (name: string) => {
    const fixture: unknown = JSON.parse(readFileSync(join('tests/fixtures/pb-006', name), 'utf8'));
    return buildDocumentManifestFromRequest(parseResearchRequest(fixture), newRoot());
  };

  it('builds an empty manifest for the no-documents fixture', () => {
    const result = buildFixture('request-valid-no-documents.json');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries).toEqual([]);
    expect(result.manifest.taskId).toBeTruthy();
  });

  it('records the sponsor example as one visible missing document', () => {
    const result = buildFixture('request-valid-sponsor.json');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.entries).toHaveLength(1);
    expect(result.manifest.entries[0]).toMatchObject({
      displayName: 'Project description.pdf',
      status: 'missing',
      sha256: null,
    });
  });
});
