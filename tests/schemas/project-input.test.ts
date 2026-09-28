import { describe, expect, it } from 'vitest';
import {
  ProjectBrief,
  ProjectInput,
  ResolvedSiteContext,
  UploadManifest,
  UploadManifestEntry,
} from '../../src/schemas/index.js';

// Synthetic parcel and program; not an assertion about an actual property.
const minimalBrief = {
  county: 'San Bernardino',
  parcelNumber: '0000-000-00-0000',
  targetUnits: 12,
  projectType: 'multifamily',
  description: 'Build 12 homes on the identified parcel.',
};

describe('ProjectBrief', () => {
  it('accepts the four core inputs without an address or application metadata', () => {
    expect(ProjectBrief.parse(minimalBrief)).toEqual(minimalBrief);
  });

  it.each(['county', 'parcelNumber', 'targetUnits', 'projectType', 'description'])(
    'rejects a brief missing %s',
    (field) => {
      const candidate: Record<string, unknown> = { ...minimalBrief };
      delete candidate[field];
      expect(ProjectBrief.safeParse(candidate).success).toBe(false);
    },
  );

  it.each(['county', 'parcelNumber', 'projectType', 'description'])(
    'rejects blank required text in %s',
    (field) => {
      expect(ProjectBrief.safeParse({ ...minimalBrief, [field]: '  ' }).success).toBe(false);
    },
  );

  it('trims text without removing APN leading zeros or separators', () => {
    const result = ProjectBrief.parse({
      ...minimalBrief,
      county: ' San Bernardino ',
      parcelNumber: ' 0012-003-04-A ',
    });
    expect(result.county).toBe('San Bernardino');
    expect(result.parcelNumber).toBe('0012-003-04-A');
  });

  it('does not coerce a numeric APN into an identifier with potentially lost zeros', () => {
    expect(ProjectBrief.safeParse({ ...minimalBrief, parcelNumber: 1234 }).success).toBe(false);
  });

  it.each([0, -1, 1.5, '12', Infinity, NaN])('rejects invalid target units: %s', (targetUnits) => {
    expect(ProjectBrief.safeParse({ ...minimalBrief, targetUnits }).success).toBe(false);
  });

  it('preserves every sponsor optional input, including an unverified approval claim', () => {
    const brief = {
      ...minimalBrief,
      siteAddress: '123 Example Street',
      tenure: 'for-sale',
      affordability: { affordableUnitsPercent: 12.5, amiBand: '50–80% AMI' },
      claimedApprovalPath: 'Applicant believes a density bonus may apply; not verified.',
      knownAcreage: 1.25,
    };
    expect(ProjectBrief.parse(brief)).toEqual(brief);
  });

  it.each([0, 100])(
    'accepts the affordability percentage boundary %s',
    (affordableUnitsPercent) => {
      const affordability = { affordableUnitsPercent, amiBand: '80% AMI' };
      expect(ProjectBrief.parse({ ...minimalBrief, affordability }).affordability).toEqual(
        affordability,
      );
    },
  );

  it.each([
    { affordability: { affordableUnitsPercent: -1, amiBand: '80% AMI' } },
    { affordability: { affordableUnitsPercent: 101, amiBand: '80% AMI' } },
    { affordability: { affordableUnitsPercent: 20 } },
    { affordability: { amiBand: '80% AMI' } },
    { affordability: { affordableUnitsPercent: 20, amiBand: ' ' } },
    { tenure: 'other' },
    { knownAcreage: 0 },
    { knownAcreage: -1 },
    { siteAddress: ' ' },
    { claimedApprovalPath: ' ' },
  ])('rejects invalid or incomplete optional fields: %j', (fields) => {
    expect(ProjectBrief.safeParse({ ...minimalBrief, ...fields }).success).toBe(false);
  });

  it('allows development types beyond the examples in the specification', () => {
    const projectType = 'courtyard housing';
    expect(ProjectBrief.parse({ ...minimalBrief, projectType }).projectType).toBe(projectType);
  });

  it('rejects derived facts and metadata submitted as customer brief fields', () => {
    for (const field of ['city', 'postalCode', 'measuredAcreage', 'projectId', 'surprise']) {
      expect(ProjectBrief.safeParse({ ...minimalBrief, [field]: 'value' }).success).toBe(false);
    }
  });
});

describe('ProjectInput', () => {
  const validInput = { ...minimalBrief, projectId: 'project-1' };

  it('accepts the brief with an application ID and no name or timestamp', () => {
    expect(ProjectInput.parse(validInput)).toEqual(validInput);
  });

  it('accepts optional application metadata', () => {
    const input = { ...validInput, name: 'Test Project', suppliedOn: '2026-09-27' };
    expect(ProjectInput.parse(input)).toEqual(input);
  });

  it('rejects an empty application ID and a malformed supplied date', () => {
    expect(ProjectInput.safeParse({ ...validInput, projectId: ' ' }).success).toBe(false);
    expect(ProjectInput.safeParse({ ...validInput, suppliedOn: '09/27/2026' }).success).toBe(false);
  });

  it('rejects the legacy address-only contract instead of silently dropping fields', () => {
    expect(
      ProjectInput.safeParse({
        projectId: 'project-1',
        siteAddress: '123 Main Street',
        city: 'Springfield',
        intendedProgram: '12-unit multifamily',
      }).success,
    ).toBe(false);
  });
});

describe('ResolvedSiteContext', () => {
  const validContext = {
    projectId: 'project-1',
    jurisdictionChain: ['US-CA-San-Bernardino-County', 'US-CA', 'US'],
    parcels: [{ authority: 'county-assessor', parcelId: '0000-000-00-0000' }],
    coordinates: { latitude: 34.1, longitude: -118.2 },
    resolvedAt: '2026-09-27T12:00:00Z',
  };

  it('normalizes an unresolved site to explicit unknowns', () => {
    const context = ResolvedSiteContext.parse({ projectId: 'project-1' });
    const { projectId, ...facts } = context;
    expect(projectId).toBe('project-1');
    expect(Object.values(facts).every((value) => value === null)).toBe(true);
    expect(context).toHaveProperty('situsAddress', null);
    expect(context).toHaveProperty('permittingJurisdiction', null);
  });

  it('accepts a county permitting authority without requiring a city', () => {
    const context = ResolvedSiteContext.parse({
      ...validContext,
      permittingJurisdiction: { name: 'San Bernardino County', level: 'county' },
      matchCaveat: 'Synthetic example of unincorporated land.',
    });
    expect(context.city).toBeNull();
    expect(context.permittingJurisdiction?.level).toBe('county');
  });

  it('retains supplied site facts, provenance, and a provider caveat', () => {
    const context = {
      ...validContext,
      situsAddress: '123 Example Street',
      city: 'Redlands',
      stateOrProvince: 'CA',
      postalCode: '92373',
      parcelBoundary: {
        type: 'Polygon',
        coordinates: [
          [
            [-117.2, 34],
            [-117.1, 34],
            [-117.1, 34.1],
            [-117.2, 34],
          ],
        ],
      },
      measuredAcreage: 1.1,
      permittingJurisdiction: { name: 'Redlands', level: 'city' },
      parcelDataSource: { name: 'Synthetic parcel fixture', url: 'https://example.invalid/parcel' },
      matchConfidence: 'provider-reported approximate match',
      matchCaveat: 'Synthetic data only; not surveyed.',
    };
    expect(ResolvedSiteContext.parse(context)).toEqual(context);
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

  it('rejects empty or invalid supplied facts instead of labeling them resolved', () => {
    for (const fields of [
      { city: ' ' },
      { measuredAcreage: -1 },
      { parcels: [] },
      { parcelBoundary: 'not geometry JSON' },
      { parcelDataSource: { name: ' ' } },
    ]) {
      expect(ResolvedSiteContext.safeParse({ ...validContext, ...fields }).success).toBe(false);
    }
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
