import { describe, expect, it } from 'vitest';
import {
  DOCUMENT_FORMATS,
  DOCUMENT_STATUSES,
  DocumentManifest,
  DocumentManifestEntry,
} from '../../src/schemas/index.js';

const availableEntry = {
  documentId: '33333333-3333-4333-8333-333333333333',
  displayName: 'Project description.pdf',
  originalPath: 'documents/project-description.pdf',
  normalizedPath: 'documents/project-description.pdf',
  status: 'available',
  reason: null,
  sizeBytes: 36,
  sha256: '6ddd6f27795df9f6e11f418a21916afbbe2daecdfcde31b0fa46f49bde5edd1b',
  format: 'pdf',
};

describe('document manifest entry schema', () => {
  it('accepts a complete available entry with its identity and metadata intact', () => {
    const entry = DocumentManifestEntry.parse(availableEntry);
    expect(entry).toEqual(availableEntry);
    expect(DOCUMENT_STATUSES).toContain('available');
  });

  it('preserves supplied identifier and name text without trimming or coercion', () => {
    const entry = DocumentManifestEntry.parse({
      ...availableEntry,
      documentId: ' doc-1 ',
      displayName: '  spaced  name.PDF ',
      originalPath: 'documents/file with spaces+plus.pdf',
      normalizedPath: 'documents/file with spaces+plus.pdf',
    });
    expect(entry.documentId).toBe(' doc-1 ');
    expect(entry.displayName).toBe('  spaced  name.PDF ');
    expect(entry.originalPath).toBe('documents/file with spaces+plus.pdf');
  });

  it('refuses an available entry that omits the captured size or hash', () => {
    expect(() => DocumentManifestEntry.parse({ ...availableEntry, sizeBytes: null })).toThrow(
      /must record its byte size and sha256/,
    );
    expect(() => DocumentManifestEntry.parse({ ...availableEntry, sha256: null })).toThrow(
      /must record its byte size and sha256/,
    );
  });

  it('refuses an available entry without a recognized format', () => {
    expect(() => DocumentManifestEntry.parse({ ...availableEntry, format: null })).toThrow(
      /must declare a recognized format/,
    );
  });

  it('refuses an unread-status entry that claims a hash it could not have read', () => {
    const entry = {
      ...availableEntry,
      status: 'missing',
      reason: 'no file at the referenced path',
    };
    expect(() => DocumentManifestEntry.parse({ ...entry, sizeBytes: 36 })).toThrow(
      /must not claim a size or hash/,
    );
    expect(() => DocumentManifestEntry.parse({ ...entry, sha256: availableEntry.sha256 })).toThrow(
      /must not claim a size or hash/,
    );
  });

  it('requires an unread-status entry to explain why its contents are unavailable', () => {
    const { reason: _reason, ...silent } = {
      ...availableEntry,
      status: 'unreadable',
      sizeBytes: null,
      sha256: null,
      format: null,
    };
    expect(() => DocumentManifestEntry.parse(silent)).toThrow(/must explain why/);
    expect(DOCUMENT_STATUSES).toEqual(
      expect.arrayContaining(['missing', 'unreadable', 'outside-root', 'corrupt', 'encrypted']),
    );
  });

  it('accepts a corrupt status that read its bytes and explains the contradiction', () => {
    const entry = DocumentManifestEntry.parse({
      ...availableEntry,
      status: 'corrupt',
      reason: 'declares format pdf but the bytes carry no %PDF- header',
      format: null,
    });
    expect(entry.status).toBe('corrupt');
    expect(entry.sizeBytes).toBe(availableEntry.sizeBytes);
    expect(entry.sha256).toBe(availableEntry.sha256);
  });

  it('refuses a corrupt entry without a reason or without its captured hash', () => {
    const contradictory = {
      ...availableEntry,
      status: 'corrupt',
      reason: 'declares format json but the text does not parse',
      format: null,
    };
    expect(() =>
      DocumentManifestEntry.parse({ ...contradictory, sha256: null, sizeBytes: null }),
    ).toThrow(/must record its byte size and sha256/);
    const { reason: _reason, ...silent } = contradictory;
    expect(() => DocumentManifestEntry.parse(silent)).toThrow(
      /must say how its bytes contradict its declared format/,
    );
  });

  it('holds the reserved encrypted status to the same read-bytes discipline', () => {
    const entry = DocumentManifestEntry.parse({
      ...availableEntry,
      status: 'encrypted',
      reason: 'the PDF trailer declares /Encrypt',
      format: null,
    });
    expect(entry.status).toBe('encrypted');
    expect(() =>
      DocumentManifestEntry.parse({ ...entry, reason: null, sizeBytes: null, sha256: null }),
    ).toThrow(/must say how its bytes contradict/);
  });

  it('rejects unknown statuses, malformed hashes, and invented properties', () => {
    expect(() => DocumentManifestEntry.parse({ ...availableEntry, status: 'downloaded' })).toThrow(
      /status/,
    );
    expect(() => DocumentManifestEntry.parse({ ...availableEntry, sha256: 'ABCDEF' })).toThrow(
      /sha256/,
    );
    expect(() => DocumentManifestEntry.parse({ ...availableEntry, sizeBytes: 1.5 })).toThrow();
    expect(() => DocumentManifestEntry.parse({ ...availableEntry, invented: true })).toThrow();
  });

  it('keeps unsupported-format entries hash-bearing but format-less', () => {
    const entry = DocumentManifestEntry.parse({
      ...availableEntry,
      status: 'unsupported',
      format: null,
    });
    expect(entry.status).toBe('unsupported');
    expect(entry.sha256).toBe(availableEntry.sha256);
    expect(DOCUMENT_FORMATS).not.toContain('docx');
  });
});

describe('document manifest schema', () => {
  const manifest = () => ({
    taskId: '11111111-1111-4111-8111-111111111111',
    pathBase: 'caller-input-bundle',
    entries: [availableEntry],
    createdAt: '2026-10-05T00:00:00.000Z',
  });

  it('accepts a manifest with no entries', () => {
    expect(DocumentManifest.parse({ ...manifest(), entries: [] }).entries).toEqual([]);
  });

  it('rejects duplicate document IDs instead of leaving an ambiguous manifest', () => {
    expect(() =>
      DocumentManifest.parse({ ...manifest(), entries: [availableEntry, availableEntry] }),
    ).toThrow(/duplicate document ID/);
  });

  it('rejects unknown manifest keys and malformed timestamps', () => {
    expect(() => DocumentManifest.parse({ ...manifest(), inputBundleRoot: '/tmp' })).toThrow();
    expect(() => DocumentManifest.parse({ ...manifest(), createdAt: 'yesterday' })).toThrow(
      /ISO-8601/,
    );
  });
});
