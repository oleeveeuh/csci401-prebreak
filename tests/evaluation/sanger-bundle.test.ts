import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDocumentManifestFromRequest } from '../../src/orchestration/document-manifest.js';
import { parseResearchRequest } from '../../src/schemas/index.js';

const BUNDLE = resolve('examples/evaluation/sanger-run-01');
const APNS = ['332-080-39', '332-100-04', '332-100-22', '332-100-23'];

type ManifestEntry = {
  id: string;
  file: string;
  url: string;
  retrievedAt: string;
  publisher: string;
  sha256: string;
  bytes: number;
  asOf: { value: string | null; basis: string };
  licence: string;
  inGit: boolean;
};

const manifest = JSON.parse(readFileSync(join(BUNDLE, 'sources.manifest.json'), 'utf8')) as {
  sources: ManifestEntry[];
};
const readRequest = (name: string) =>
  parseResearchRequest(JSON.parse(readFileSync(join(BUNDLE, 'requests', name), 'utf8')));

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
  );

describe('PB-046 Sanger bundle', () => {
  it('has a site request and three parcel-identity requests that pass intake', () => {
    const site = readRequest('request-site.json');
    expect(site.subject).toMatchObject({
      apn: '332-100-04',
      jurisdiction: 'Fresno County',
      county: 'Fresno County',
      state: 'CA',
    });
    const parcels = ['request-p1.json', 'request-p2.json', 'request-p3.json'].map(readRequest);
    expect([site, ...parcels].map((r) => r.subject.apn).sort()).toEqual(APNS);
    expect(new Set([site, ...parcels].map((r) => r.taskId)).size).toBe(4);
  });

  it('records every source with its provenance, and lists every saved file', () => {
    for (const entry of manifest.sources) {
      expect(entry.url).toMatch(/^https:\/\//);
      expect(Number.isNaN(Date.parse(entry.retrievedAt))).toBe(false);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.publisher.length).toBeGreaterThan(0);
      expect(entry.asOf.basis.length).toBeGreaterThan(0);
      expect(entry.licence.length).toBeGreaterThan(0);
    }
    const listed = new Set(manifest.sources.map((e) => e.file));
    expect(listed.size).toBe(manifest.sources.length);
    const saved = filesUnder(join(BUNDLE, 'sources')).map((p) =>
      relative(BUNDLE, p).replaceAll('\\', '/'),
    );
    expect(saved.filter((file) => !listed.has(file))).toEqual([]);
  });

  it('matches the recorded SHA-256 for every file present in this checkout', () => {
    for (const entry of manifest.sources) {
      const path = join(BUNDLE, entry.file);
      if (!existsSync(path)) {
        // Only files kept out of git may be absent.
        expect(entry.inGit, entry.id).toBe(false);
        continue;
      }
      const bytes = readFileSync(path);
      expect(bytes.length, entry.id).toBe(entry.bytes);
      expect(createHash('sha256').update(bytes).digest('hex'), entry.id).toBe(entry.sha256);
    }
  });

  it.skipIf(!existsSync(join(BUNDLE, 'sources/fresno-county/county-parcels.geojson')))(
    'finds all four APNs in the County parcel export',
    () => {
      const parcels = JSON.parse(
        readFileSync(join(BUNDLE, 'sources/fresno-county/county-parcels.geojson'), 'utf8'),
      ) as { features: Array<{ properties: { APN: string } }> };
      expect(parcels.features.map((f) => f.properties.APN).sort()).toEqual(
        APNS.map((apn) => apn.replaceAll('-', '')),
      );
    },
  );

  it('keeps an explicit not-found note for the Williamson Act APNs', () => {
    const notes = readFileSync(join(BUNDLE, 'sources.md'), 'utf8');
    expect(notes).toContain('Williamson Act 2025, all four APNs: not found');
  });

  it.skipIf(
    !existsSync(join(BUNDLE, 'sources/fresno-county/fresno-county-zoning-ordinance-article-2.pdf')),
  )('hashes the site request document the same way the PB-009 manifest does', () => {
    const result = buildDocumentManifestFromRequest(readRequest('request-site.json'), BUNDLE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ordinance = manifest.sources.find((e) => e.id === 'county-zoning-ordinance-article-2');
    expect(result.manifest.entries[0]).toMatchObject({
      status: 'available',
      sha256: ordinance?.sha256,
    });
  });
});
