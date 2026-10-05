import { describe, expect, it } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCatalog } from '../../src/schemas/index.js';

const fixturePath = join(import.meta.dirname, '../fixtures/catalog-dev-fixture.json');

describe('catalog loader', () => {
  it('refuses the development fixture by default', () => {
    expect(() => loadCatalog(fixturePath)).toThrow(/development fixture/);
  });

  it('loads the development fixture when explicitly allowed', () => {
    const doc = loadCatalog(fixturePath, { allowDevelopmentFixture: true });
    expect(doc.isDevelopmentFixture).toBe(true);
    expect(doc.rows.length).toBe(2);
    expect(doc.expectedRowCount).toBe(139);
  });

  it('fails clearly when the catalog file is missing', () => {
    expect(() =>
      loadCatalog(join(import.meta.dirname, 'does-not-exist.json'), {
        allowDevelopmentFixture: true,
      }),
    ).toThrow(/unavailable/);
  });

  it('rejects a production catalog whose row count mismatches', () => {
    // The fixture declares 139 expected rows; a "production" copy with the
    // same two rows must fail the count check.
    const doc = loadCatalog(fixturePath, { allowDevelopmentFixture: true });
    const fakeProduction = JSON.parse(JSON.stringify(doc)) as typeof doc;
    fakeProduction.isDevelopmentFixture = false;
    const path = join(import.meta.dirname, 'fake-production-catalog.tmp.json');
    writeFileSync(path, JSON.stringify(fakeProduction));
    try {
      expect(() => loadCatalog(path)).toThrow(/declares 139 rows but contains 2/);
    } finally {
      rmSync(path);
    }
  });
});
