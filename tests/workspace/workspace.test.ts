import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  REQUIRED_WORKSPACE_FILES,
  WORKSPACE_FORMAT_VERSION,
  developmentCatalogFixture,
  initializeWorkspace,
  inspectWorkspace,
} from '../../src/orchestration/workspace-initializer.js';
import { loadCatalog, ResolvedSiteContext, type ProjectInput } from '../../src/schemas/index.js';

const validInput: ProjectInput = {
  projectId: 'Test Project 1',
  county: 'San Bernardino',
  parcelNumber: '0000-000-00-0000',
  targetUnits: 12,
  projectType: 'multifamily',
  description: 'Synthetic test request for 12 homes.',
};

function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), 'prebreak-ws-test-'));
}

describe('initializeWorkspace', () => {
  it('persists an address-free brief and explicit unresolved site facts', () => {
    const root = makeRoot();
    try {
      const result = initializeWorkspace(validInput, root);
      const writtenInput = JSON.parse(
        readFileSync(join(result.workspacePath, 'inputs/project-input.json'), 'utf8'),
      );
      expect(writtenInput).toEqual(validInput);
      expect(writtenInput).not.toHaveProperty('siteAddress');
      const contextJson = JSON.parse(
        readFileSync(join(result.workspacePath, 'inputs/resolved-site-context.json'), 'utf8'),
      );
      expect(contextJson).toEqual(ResolvedSiteContext.parse({ projectId: validInput.projectId }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('persists normalized partial site context separately from applicant claims', () => {
    const root = makeRoot();
    try {
      const input: ProjectInput = {
        ...validInput,
        siteAddress: '123 Applicant-Stated Street',
        knownAcreage: 1.25,
        tenure: 'rental',
        affordability: { affordableUnitsPercent: 20, amiBand: '80% AMI' },
        claimedApprovalPath: 'Applicant-claimed path, not verified',
      };
      const result = initializeWorkspace(input, root, {
        resolvedSiteContext: {
          projectId: ' Test Project 1 ',
          measuredAcreage: 1.1,
          permittingJurisdiction: { name: ' San Bernardino County ', level: 'county' },
          matchCaveat: 'Applicant acreage differs from supplied measurement.',
        },
      });
      const writtenInput = JSON.parse(
        readFileSync(join(result.workspacePath, 'inputs/project-input.json'), 'utf8'),
      );
      expect(writtenInput).toEqual(input);
      const context = JSON.parse(
        readFileSync(join(result.workspacePath, 'inputs/resolved-site-context.json'), 'utf8'),
      );
      expect(context).toMatchObject({
        projectId: 'Test Project 1',
        situsAddress: null,
        city: null,
        coordinates: null,
        measuredAcreage: 1.1,
        permittingJurisdiction: { name: 'San Bernardino County', level: 'county' },
        matchCaveat: 'Applicant acreage differs from supplied measurement.',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects mismatched or invalid site context before writing a workspace', () => {
    const root = makeRoot();
    try {
      expect(() =>
        initializeWorkspace(validInput, root, {
          resolvedSiteContext: { projectId: 'other-project' },
        }),
      ).toThrow(/does not match/);
      expect(() =>
        initializeWorkspace(validInput, root, {
          resolvedSiteContext: { projectId: validInput.projectId, measuredAcreage: -1 },
        }),
      ).toThrow(/measuredAcreage/);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates the complete workspace structure', () => {
    const root = makeRoot();
    try {
      const result = initializeWorkspace(validInput, root, { now: () => new Date(0) });
      for (const required of REQUIRED_WORKSPACE_FILES) {
        expect(existsSync(join(result.workspacePath, required)), required).toBe(true);
      }
      expect(existsSync(join(result.workspacePath, 'research', 'scouts'))).toBe(true);
      // Directory name is the sanitized project id.
      expect(result.workspacePath).toMatch(/test-project-1$/);
      expect(result.formatVersion).toBe(WORKSPACE_FORMAT_VERSION);
      expect(result.catalogSource).toBe('development-fixture');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes a parseable JSON document into every JSON file', () => {
    const root = makeRoot();
    try {
      const result = initializeWorkspace(validInput, root);
      const jsonFiles = result.files.filter((f) => f.endsWith('.json'));
      expect(jsonFiles.length).toBeGreaterThan(10);
      for (const rel of jsonFiles) {
        const parsed: unknown = JSON.parse(readFileSync(join(result.workspacePath, rel), 'utf8'));
        expect(parsed, rel).toBeTypeOf('object');
      }
      // JSONL evidence files start empty.
      for (const rel of ['evidence/sources.jsonl', 'evidence/conflicts.jsonl']) {
        expect(readFileSync(join(result.workspacePath, rel), 'utf8')).toBe('');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records the workspace format version and creation time', () => {
    const root = makeRoot();
    try {
      const fixed = new Date('2026-09-27T12:00:00.000Z');
      const result = initializeWorkspace(validInput, root, { now: () => fixed });
      const meta = JSON.parse(readFileSync(join(result.workspacePath, 'workspace.json'), 'utf8'));
      expect(meta).toMatchObject({
        formatVersion: WORKSPACE_FORMAT_VERSION,
        createdAt: '2026-09-27T12:00:00.000Z',
        projectId: 'Test Project 1',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite an existing workspace', () => {
    const root = makeRoot();
    try {
      initializeWorkspace(validInput, root);
      expect(() => initializeWorkspace(validInput, root)).toThrow(/refusing to overwrite/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a relative workspace root', () => {
    expect(() => initializeWorkspace(validInput, 'relative/root')).toThrow(/absolute/);
  });

  it('rejects workspace roots with traversal segments', () => {
    // Build the raw string by hand: join()/resolve() would normalize ".." away,
    // and the guard must catch it before that.
    const base = makeRoot();
    try {
      expect(() => initializeWorkspace(validInput, `${base}/safe/../../outside`)).toThrow(/\.\./);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('rejects project ids that sanitize to path-traversal segments', () => {
    const root = makeRoot();
    try {
      expect(() => initializeWorkspace({ ...validInput, projectId: '..' }, root)).toThrow(
        /safe directory name/,
      );
      expect(() => initializeWorkspace({ ...validInput, projectId: '.' }, root)).toThrow(
        /safe directory name/,
      );
      // Slash-bearing ids are sanitized into a single safe segment, never a hierarchy.
      const result = initializeWorkspace({ ...validInput, projectId: '../../etc' }, root);
      expect(result.workspacePath).toMatch(/-etc$/);
      expect(result.workspacePath.startsWith(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects invalid project input before touching the filesystem', () => {
    const root = makeRoot();
    try {
      expect(() => initializeWorkspace({ ...validInput, county: ' ' }, root)).toThrow(/county/);
      expect(readdirSync(root)).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a mismatched upload manifest project id', () => {
    const root = makeRoot();
    try {
      expect(() =>
        initializeWorkspace(validInput, root, {
          uploadManifest: {
            projectId: 'other-project',
            entries: [],
            createdAt: '2026-09-27',
          },
        }),
      ).toThrow(/does not match/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('copies a validated production catalog when supplied', () => {
    const root = makeRoot();
    try {
      // Build a "production" catalog with matching expectedRowCount.
      const fixture = developmentCatalogFixture();
      const production = { ...fixture, isDevelopmentFixture: false, expectedRowCount: 2 };
      const catalogPath = join(root, 'catalog-production.json');
      writeFileSync(catalogPath, JSON.stringify(production));

      const result = initializeWorkspace(validInput, root, { productionCatalogPath: catalogPath });
      expect(result.catalogSource).toBe('production');
      const written = JSON.parse(
        readFileSync(join(result.workspacePath, 'coverage', 'catalog-139.json'), 'utf8'),
      );
      expect(written.isDevelopmentFixture).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a production catalog path that points at a fixture', () => {
    const root = makeRoot();
    try {
      const fixturePath = join(import.meta.dirname, '../fixtures/catalog-dev-fixture.json');
      expect(() =>
        initializeWorkspace(validInput, root, { productionCatalogPath: fixturePath }),
      ).toThrow(/development fixture/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails clearly when no catalog is allowed', () => {
    const root = makeRoot();
    try {
      expect(() =>
        initializeWorkspace(validInput, root, { allowDevelopmentCatalog: false }),
      ).toThrow(/139-row catalog is not available/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves original uploaded files unchanged (never writes inside uploads/originals)', () => {
    const root = makeRoot();
    try {
      const result = initializeWorkspace(validInput, root);
      // Initialization creates no uploads directory of its own; the manifest
      // only records where the caller preserved originals.
      expect(existsSync(join(result.workspacePath, 'uploads'))).toBe(false);
      expect(result.files.every((f) => !f.startsWith('uploads/'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('inspectWorkspace', () => {
  it('validates a freshly initialized workspace', () => {
    const root = makeRoot();
    try {
      const result = initializeWorkspace(validInput, root);
      const inspection = inspectWorkspace(result.workspacePath);
      expect(inspection.valid).toBe(true);
      expect(inspection.missing).toEqual([]);
      expect(inspection.projectId).toBe('Test Project 1');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports missing files and unknown format versions', () => {
    const root = makeRoot();
    try {
      const result = initializeWorkspace(validInput, root);
      rmSync(join(result.workspacePath, 'evidence'), { recursive: true, force: true });
      const inspection = inspectWorkspace(result.workspacePath);
      expect(inspection.valid).toBe(false);
      expect(inspection.missing).toContain('evidence/sources.jsonl');
      // Simulate a future format version.
      const metaPath = join(result.workspacePath, 'workspace.json');
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
      meta['formatVersion'] = '999';
      writeFileSync(metaPath, JSON.stringify(meta));
      expect(inspectWorkspace(result.workspacePath).valid).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a version-1 workspace with the legacy input contract', () => {
    const root = makeRoot();
    try {
      const result = initializeWorkspace(validInput, root);
      const metaPath = join(result.workspacePath, 'workspace.json');
      const metadata = JSON.parse(readFileSync(metaPath, 'utf8'));
      writeFileSync(metaPath, JSON.stringify({ ...metadata, formatVersion: '1' }));
      expect(inspectWorkspace(result.workspacePath).valid).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('loads the fixture the workspace seeded via the schema loader', () => {
    const root = makeRoot();
    try {
      const result = initializeWorkspace(validInput, root);
      const catalog = loadCatalog(join(result.workspacePath, 'coverage', 'catalog-139.json'), {
        allowDevelopmentFixture: true,
      });
      expect(catalog.rows).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
