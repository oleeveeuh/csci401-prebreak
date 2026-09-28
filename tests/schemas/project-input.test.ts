import { describe, expect, it } from 'vitest';
import {
  ProjectInput,
  ResolvedSiteContext,
  UploadManifest,
  UploadManifestEntry,
} from '../../src/schemas/index.js';

export const validProjectInput = {
  projectId: 'project-1',
  name: 'Test Project',
  siteAddress: '123 Main Street',
  city: 'Springfield',
  stateOrProvince: 'CA',
  postalCode: '90210',
  countryCode: 'US',
  intendedProgram: '12-unit multifamily',
  customerConstraints: [],
  suppliedOn: '2026-09-27',
};

describe('ProjectInput', () => {
  it('accepts a valid project input', () => {
    const parsed = ProjectInput.parse(validProjectInput);
    expect(parsed.projectId).toBe('project-1');
  });

  it('accepts optional fields when present', () => {
    const parsed = ProjectInput.parse({
      ...validProjectInput,
      parcelNumber: '123-456-789',
      siteAddressDetail: 'Unit 4',
      notes: 'Customer prefers early ground release.',
    });
    expect(parsed.parcelNumber).toBe('123-456-789');
  });

  it('rejects an empty projectId', () => {
    expect(() => ProjectInput.parse({ ...validProjectInput, projectId: '  ' })).toThrow();
  });

  it('rejects a bad country code', () => {
    expect(() => ProjectInput.parse({ ...validProjectInput, countryCode: 'USA' })).toThrow();
  });

  it('rejects a non-ISO suppliedOn date', () => {
    expect(() => ProjectInput.parse({ ...validProjectInput, suppliedOn: '09/27/2026' })).toThrow();
  });

  it('rejects unknown extra keys', () => {
    expect(() => ProjectInput.parse({ ...validProjectInput, surprise: true })).toThrow();
  });

  it('rejects a missing required field', () => {
    const { intendedProgram: _omitted, ...rest } = validProjectInput;
    expect(() => ProjectInput.parse(rest)).toThrow();
  });
});

describe('ResolvedSiteContext', () => {
  const validContext = {
    projectId: 'project-1',
    jurisdictionChain: ['US-CA-Springfield', 'US-CA', 'US'],
    parcels: [{ authority: 'county-assessor', parcelId: '123-456-789' }],
    coordinates: { latitude: 34.1, longitude: -118.2 },
    resolvedAt: '2026-09-27T12:00:00Z',
  };

  it('accepts a valid context', () => {
    expect(ResolvedSiteContext.parse(validContext).projectId).toBe('project-1');
  });

  it('requires a non-empty jurisdiction chain', () => {
    expect(() => ResolvedSiteContext.parse({ ...validContext, jurisdictionChain: [] })).toThrow();
  });

  it('rejects out-of-range coordinates', () => {
    expect(() =>
      ResolvedSiteContext.parse({
        ...validContext,
        coordinates: { latitude: 91, longitude: 0 },
      }),
    ).toThrow();
  });
});

describe('UploadManifest', () => {
  const validEntry = {
    entryId: 'entry-1',
    originalFileName: 'survey.pdf',
    preservedPath: 'uploads/originals/survey.pdf',
    sizeBytes: 1024,
    mimeType: 'application/pdf',
    sha256: 'a'.repeat(64),
  };

  it('accepts a valid manifest', () => {
    const manifest = UploadManifest.parse({
      projectId: 'project-1',
      entries: [validEntry],
      createdAt: '2026-09-27',
    });
    expect(manifest.entries).toHaveLength(1);
  });

  it('rejects a traversal preservedPath', () => {
    expect(() =>
      UploadManifestEntry.parse({ ...validEntry, preservedPath: '../outside/survey.pdf' }),
    ).toThrow();
  });

  it('rejects a non-hex sha256', () => {
    expect(() => UploadManifestEntry.parse({ ...validEntry, sha256: 'nothex' })).toThrow();
  });

  it('rejects an absolute preservedPath', () => {
    expect(() =>
      UploadManifestEntry.parse({ ...validEntry, preservedPath: '/etc/survey.pdf' }),
    ).toThrow();
  });
});
