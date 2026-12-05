import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readCodeStatuteSearch,
  searchCodesAndStatutes,
  statusProblem,
  treatmentFor,
  type CodeStatuteOptions,
  type CodeStatuteQuery,
  type CodeStatuteResolver,
  type CodeStatuteResult,
  type LawProvision,
} from '../../src/orchestration/code-statute-search.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureCodeStatuteResolver } from '../../scripts/fixture-code-statute.mjs';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const roots: string[] = [];
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-law-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CLOCK = {
  now: () => new Date('2026-10-29T12:00:00Z'),
  retrievedOn: '2026-10-29' as const,
};

const FIELDS = [
  'standards.max_height',
  'standards.min_lot_area',
  'standards.parking',
  'standards.design_review',
  'land_use.base_zoning_code',
];

async function setup(
  taskId: string,
  options: {
    requestedFieldIds?: string[];
    subject?: Record<string, unknown>;
    jurisdictionMode?: string;
  } = {},
) {
  const bundle = root();
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic code and statute search fixture',
    subject: options.subject ?? {
      apn: '0123-456-789',
      address: '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: { developmentIntent: 'Four single-family homes' },
    requestedFieldIds: options.requestedFieldIds ?? FIELDS,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(request, built.manifest, bundle);
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  const location = await normalizeSubjectLocation(ws.workspacePath, taskId, {
    resolver: fixtureJurisdictionResolver({ mode: options.jurisdictionMode ?? 'resolved' }),
    retrievedOn: CLOCK.retrievedOn,
    now: CLOCK.now,
  });
  return { ws: ws.workspacePath, locationPath: location.relativePath };
}

function opts(
  locationPath: string,
  extra: Partial<CodeStatuteOptions> & { mode?: string; calls?: CodeStatuteQuery[] } = {},
): CodeStatuteOptions {
  const { mode, calls, ...rest } = extra;
  return {
    resolver: fixtureCodeStatuteResolver({ mode, calls }) as CodeStatuteResolver,
    locationPath,
    retrievedOn: CLOCK.retrievedOn,
    now: CLOCK.now,
    ...rest,
  };
}

function found(result: CodeStatuteResult) {
  if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);
  return result;
}

function provisionAt(result: ReturnType<typeof found>, locator: string) {
  const entry = result.provisions.find((p) => p.provision.locator === locator);
  if (!entry) throw new Error(`no provision ${locator}`);
  return entry;
}

// ─── Checklist ①: local codes and relevant state law ────────────────────────

describe('PB-029 ① local codes and state law', () => {
  it('sends the governing jurisdictions, requested law fields, and caller context', async () => {
    const calls: CodeStatuteQuery[] = [];
    const { ws, locationPath } = await setup('l-query', {
      requestedFieldIds: [...FIELDS, 'parcel.apn', 'history.permits'],
    });
    await searchCodesAndStatutes(
      ws,
      'l-query',
      opts(locationPath, {
        calls,
        zoningDistricts: ['R-1'],
        topics: ['by-right lot splits'],
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      jurisdiction: 'Example',
      jurisdictionLevel: 'city',
      county: 'Example County',
      state: 'CA',
      relatedJurisdictions: [],
      zoningDistricts: ['R-1'],
      requestedFieldIds: FIELDS,
      topics: ['by-right lot splits'],
      developmentIntent: 'Four single-family homes',
    });
  });

  it('returns provisions from both the city code and the state statute', async () => {
    const { ws, locationPath } = await setup('l-found');
    const out = await searchCodesAndStatutes(ws, 'l-found', opts(locationPath));
    const result = found(out.result);
    const minLot = out.proposals.evidence
      .filter((e) => e.subjectId === 'standards.min_lot_area')
      .map((e) => e.fact.supportingLocator);
    expect(minLot).toEqual(
      expect.arrayContaining(['Sec. 17.20.050', 'Gov. Code § 66411.7(a)', 'Paragraph 4']),
    );
    const statute = provisionAt(result, 'Gov. Code § 66411.7(a)');
    const exportSource = out.proposals.exportSources.find((s) => s.sourceId === statute.sourceId);
    expect(exportSource?.authorityLevel).toBe('state');
  });

  it('accepts the related jurisdictions the caller names, and only those', async () => {
    const { ws, locationPath } = await setup('l-related');
    const without = await searchCodesAndStatutes(
      ws,
      'l-related',
      opts(locationPath, { mode: 'related' }),
    );
    expect(found(without.result).rejected.map((r) => r.locator)).toEqual(['Sec. 90.10']);

    const withRelated = await searchCodesAndStatutes(
      ws,
      'l-related',
      opts(locationPath, {
        mode: 'related',
        relatedJurisdictions: [
          { name: 'City of Neighborton', level: 'city', reason: 'sphere-of-influence city' },
        ],
      }),
    );
    expect(found(withRelated.result).rejected).toEqual([]);
    expect(withRelated.proposals.evidence.map((e) => e.subjectId)).toContain(
      'land_use.base_zoning_code',
    );
  });

  // Code review fix: equivalent spellings match; a city and a county of one name do not.
  function relatedSourceAs(jurisdiction: { name: string; level: string }): CodeStatuteResolver {
    const base = fixtureCodeStatuteResolver({ mode: 'related' }) as CodeStatuteResolver;
    return {
      name: 'spelling',
      version: '1',
      resolve: async (query) => {
        const out = (await base.resolve(query)) as { sources: Record<string, unknown>[] };
        out.sources[1] = { ...out.sources[1], jurisdiction };
        return out;
      },
    };
  }

  it('accepts "Example Co." and "County of Example" as the county "Example County"', async () => {
    const { ws, locationPath } = await setup('l-county-spelling');
    for (const name of ['Example Co.', 'County of Example', 'example county, ca']) {
      const out = await searchCodesAndStatutes(
        ws,
        'l-county-spelling',
        opts(locationPath, { resolver: relatedSourceAs({ name, level: 'county' }) }),
      );
      expect(found(out.result).rejected, name).toEqual([]);
    }
  });

  it('does not accept a county for a related city of the same name', async () => {
    const { ws, locationPath } = await setup('l-related-level');
    const out = await searchCodesAndStatutes(
      ws,
      'l-related-level',
      opts(locationPath, {
        resolver: relatedSourceAs({ name: 'Neighborton', level: 'county' }),
        relatedJurisdictions: [
          { name: 'City of Neighborton', level: 'city', reason: 'sphere-of-influence city' },
        ],
      }),
    );
    expect(found(out.result).rejected.map((r) => r.locator)).toEqual(['Sec. 90.10']);
  });

  it('rejects another city’s code and another state’s statute', async () => {
    const { ws, locationPath } = await setup('l-mixed');
    const out = await searchCodesAndStatutes(
      ws,
      'l-mixed',
      opts(locationPath, { mode: 'mixed-jurisdiction' }),
    );
    const result = found(out.result);
    expect(result.rejected.map((r) => r.reason)).toEqual([
      expect.stringContaining('"Elsewhere" (city)'),
      expect.stringContaining('"Nevada" does not match the subject\'s state "CA"'),
    ]);
    expect(out.proposals.evidence.map((e) => e.fact.value)).toEqual([
      expect.stringContaining('thirty-five (35) feet'),
    ]);
    // A rejected source's searches are not recorded as places the engine looked.
    expect(result.searches).toEqual([]);
  });

  it('keeps searches, including empty ones, with their source IDs', async () => {
    const { ws, locationPath } = await setup('l-searches');
    const out = await searchCodesAndStatutes(ws, 'l-searches', opts(locationPath));
    const result = found(out.result);
    expect(result.searches.map((s) => [s.terms, s.resultCount])).toEqual([
      ['inclusionary housing R-1', 0],
      ['urban lot split ministerial', 1],
    ]);
    const ids = new Set(out.proposals.sources.map((s) => s.sourceId));
    for (const s of result.searches) expect(ids.has(s.sourceId)).toBe(true);
  });

  it('reports fields outside land_use/standards or the request as out of scope', async () => {
    const { ws, locationPath } = await setup('l-scope', {
      requestedFieldIds: ['standards.max_height', 'standards.min_lot_area'],
    });
    const out = await searchCodesAndStatutes(ws, 'l-scope', opts(locationPath));
    const reasons = found(out.result).outOfScope.map((o) => `${o.fieldId}: ${o.reason}`);
    expect(reasons).toEqual(
      expect.arrayContaining([
        'standards.max_stories: not requested',
        'parcel.gross_acres: not a land_use or standards field',
        'land_use.existing_entitlements: not requested',
        'standards.design_review: not requested',
      ]),
    );
    expect(new Set(out.proposals.evidence.map((e) => e.subjectId))).toEqual(
      new Set(['standards.max_height', 'standards.min_lot_area']),
    );
  });

  it('stores the proposals through PB-021 without conflicts', async () => {
    const { ws, locationPath } = await setup('l-store');
    const out = await searchCodesAndStatutes(ws, 'l-store', opts(locationPath));
    appendEvidence(ws, out.proposals);
    const state = readEvidenceStore(ws, 'l-store');
    expect(state.evidence).toHaveLength(out.proposals.evidence.length);
    expect(state.conflicts).toEqual([]);
  });
});

// ─── Checklist ②: exact supporting provisions ────────────────────────────────

describe('PB-029 ② exact supporting provisions', () => {
  it('quotes each provision verbatim with its exact locator', async () => {
    const { ws, locationPath } = await setup('l-quote');
    const out = await searchCodesAndStatutes(ws, 'l-quote', opts(locationPath));
    const height = out.proposals.evidence.find((e) => e.subjectId === 'standards.max_height')!;
    expect(height.fact).toMatchObject({
      value:
        'No main building in the R-1 district shall exceed thirty-five (35) feet in height (fictional).',
      supportingPassage:
        'No main building in the R-1 district shall exceed thirty-five (35) feet in height (fictional).',
      supportingLocator: 'Sec. 17.20.040.A',
      claimType: 'regulatory-standard',
      derivation: 'direct-source-quotation',
    });
  });

  it('shares one fact across the fields a provision bears on', async () => {
    const { ws, locationPath } = await setup('l-shared', {
      requestedFieldIds: ['standards.max_height', 'standards.max_stories'],
    });
    const out = await searchCodesAndStatutes(ws, 'l-shared', opts(locationPath));
    const items = out.proposals.evidence.filter(
      (e) => e.fact.supportingLocator === 'Sec. 17.20.040.A',
    );
    expect(items.map((e) => e.subjectId).sort()).toEqual([
      'standards.max_height',
      'standards.max_stories',
    ]);
    expect(new Set(items.map((e) => e.fact.factId)).size).toBe(1);
    expect(out.proposals.facts).toHaveLength(1);
  });

  it('flags two sources quoting the same section differently', async () => {
    const { ws, locationPath } = await setup('l-text');
    const out = await searchCodesAndStatutes(
      ws,
      'l-text',
      opts(locationPath, { mode: 'text-disagreement' }),
    );
    const result = found(out.result);
    expect(result.textDisagreements).toHaveLength(1);
    expect(result.textDisagreements[0]!.sourceIds).toHaveLength(2);
    expect(
      out.proposals.evidence.filter((e) => e.subjectId === 'standards.max_height'),
    ).toHaveLength(2);
  });

  it('does not flag the same text quoted twice', async () => {
    const { ws, locationPath } = await setup('l-same');
    const out = await searchCodesAndStatutes(ws, 'l-same', opts(locationPath));
    expect(found(out.result).textDisagreements).toEqual([]);
  });
});

// ─── Checklist ③: amendment and effective dates ──────────────────────────────

describe('PB-029 ③ amendment and effective dates', () => {
  it('keeps the amendment history and effective date of each provision', async () => {
    const { ws, locationPath } = await setup('l-dates');
    const out = await searchCodesAndStatutes(ws, 'l-dates', opts(locationPath));
    const height = provisionAt(found(out.result), 'Sec. 17.20.040.A');
    expect(height.provision.effectiveOn).toBe('2024-03-01');
    expect(height.provision.history.map((h) => [h.action, h.reference])).toEqual([
      ['enacted', 'Ord. 1998-02'],
      ['amended', 'Ord. 2024-01'],
    ]);
  });

  it('carries effective dates into assessments only when the provision states one', async () => {
    const { ws, locationPath } = await setup('l-effective');
    const out = await searchCodesAndStatutes(ws, 'l-effective', opts(locationPath));
    const result = found(out.result);
    const byLocator = (locator: string) =>
      provisionAt(result, locator).evidenceIds.map((id) =>
        result.assessments.find((a) => a.evidenceId === id)!,
      );
    expect(byLocator('Sec. 17.20.040.A')[0]!.effectiveOn).toBe('2024-03-01');
    expect(byLocator('Sec. 17.20.050')[0]!.effectiveOn).toBeUndefined();
  });

  it('never sets source dates from provision dates', async () => {
    const { ws, locationPath } = await setup('l-source-dates');
    const out = await searchCodesAndStatutes(ws, 'l-source-dates', opts(locationPath));
    const summary = out.proposals.sources.find((s) => s.authority === 'secondary-source')!;
    expect(summary.asOf).toBeUndefined();
    expect(summary.publishedOn).toBeUndefined();
    const city = out.proposals.sources.find((s) => s.authority === 'municipal-code')!;
    expect(city.asOf).toBe('2026-08-01');
  });
});

// ─── Checklist ④: binding authority vs guidance and summaries ───────────────

describe('PB-029 ④ binding authority, guidance, and summaries', () => {
  it('classifies treatment from the source authority', () => {
    expect(treatmentFor('statute')).toBe('binding');
    expect(treatmentFor('regulation')).toBe('binding');
    expect(treatmentFor('municipal-code')).toBe('binding');
    expect(treatmentFor('standard-of-practice')).toBe('guidance');
    expect(treatmentFor('primary-document')).toBe('guidance');
    expect(treatmentFor('agency-database')).toBe('guidance');
    expect(treatmentFor('secondary-source')).toBe('summary');
    expect(treatmentFor('commercial-database')).toBe('summary');
  });

  it('labels each proposed provision binding, guidance, or summary', async () => {
    const { ws, locationPath } = await setup('l-treatment');
    const out = await searchCodesAndStatutes(ws, 'l-treatment', opts(locationPath));
    const result = found(out.result);
    expect(provisionAt(result, 'Sec. 17.20.040.A').treatment).toBe('binding');
    expect(provisionAt(result, 'Gov. Code § 66411.7(a)').treatment).toBe('binding');
    expect(provisionAt(result, 'Memo p. 3').treatment).toBe('guidance');
    expect(provisionAt(result, 'Paragraph 4').treatment).toBe('summary');
    const treatments = new Map(result.assessments.map((a) => [a.evidenceId, a.treatment]));
    for (const item of out.proposals.evidence) {
      expect(treatments.has(item.evidenceId)).toBe(true);
      expect(item.confidenceRationale).toContain(treatments.get(item.evidenceId)!);
    }
  });
});

// ─── Verification: superseded vs current ─────────────────────────────────────

describe('PB-029 superseded and current authorities', () => {
  it('proposes only current provisions and keeps the others visible', async () => {
    const { ws, locationPath } = await setup('l-status');
    const out = await searchCodesAndStatutes(ws, 'l-status', opts(locationPath));
    const result = found(out.result);
    const former = provisionAt(result, 'Former Sec. 17.20.040.A');
    expect(former.provision.status).toBe('superseded');
    expect(former.provision.supersededBy).toBe('Sec. 17.20.040.A');
    expect(former.evidenceIds).toEqual([]);
    const pending = provisionAt(result, 'Sec. 17.20.060');
    expect(pending.provision.status).toBe('not-yet-effective');
    expect(pending.evidenceIds).toEqual([]);
    const values = out.proposals.evidence.map((e) => e.fact.value).join('\n');
    expect(values).not.toContain('thirty (30) feet');
    expect(out.proposals.evidence.some((e) => e.subjectId === 'standards.parking')).toBe(false);
  });

  it('rejects provisions whose status contradicts their dates', async () => {
    const { ws, locationPath } = await setup('l-bad-status');
    const out = await searchCodesAndStatutes(
      ws,
      'l-bad-status',
      opts(locationPath, { mode: 'bad-status' }),
    );
    const result = found(out.result);
    expect(result.rejected.map((r) => r.locator)).toEqual(['Sec. A', 'Sec. B', 'Sec. C']);
    expect(result.provisions.map((p) => p.provision.locator)).toEqual(['Sec. D']);
  });

  it('checks status against the retrieval date', () => {
    const base: LawProvision = {
      sourceIndex: 0,
      locator: 'Sec. 1',
      text: 'x',
      fieldIds: [],
      status: 'not-yet-effective',
      effectiveOn: '2027-01-01',
      history: [],
    };
    expect(statusProblem(base, '2026-12-31')).toBeNull();
    expect(statusProblem(base, '2027-01-01')).toContain('not yet effective');
    expect(statusProblem({ ...base, status: 'current' }, '2027-01-01')).toBeNull();
    expect(statusProblem({ ...base, status: 'current' }, '2026-06-01T00:00:00Z')).toContain(
      'marked current',
    );
  });
});

// ─── Non-found outcomes and contract guards ──────────────────────────────────

describe('PB-029 non-found outcomes', () => {
  it.each([
    ['not-found', 'not-found'],
    ['unavailable', 'unavailable'],
    ['throws', 'unavailable'],
    ['bad-index', 'unavailable'],
  ])('%s publishes %s with no proposals', async (mode, kind) => {
    const taskId = `l-${mode}`;
    const { ws, locationPath } = await setup(taskId);
    const out = await searchCodesAndStatutes(ws, taskId, opts(locationPath, { mode }));
    expect(out.result.kind).toBe(kind);
    expect(out.proposals.evidence).toEqual([]);
    expect(out.proposals.sources).toEqual([]);
    expect(readCodeStatuteSearch(ws, taskId, out.relativePath).result).toEqual(out.result);
  });

  it('does not call the resolver when PB-024 left the jurisdiction unresolved', async () => {
    const calls: CodeStatuteQuery[] = [];
    const { ws, locationPath } = await setup('l-no-jurisdiction', {
      subject: { apn: '0123-456-789', address: '1 Nowhere Road, Nowhere, ZZ' },
      jurisdictionMode: 'unavailable',
    });
    const out = await searchCodesAndStatutes(
      ws,
      'l-no-jurisdiction',
      opts(locationPath, { calls }),
    );
    expect(out.result.kind).toBe('unavailable');
    expect(calls).toEqual([]);
  });
});

describe('PB-029 stage contract', () => {
  it('requires retrievedOn', async () => {
    const { ws, locationPath } = await setup('l-retrieved');
    await expect(
      searchCodesAndStatutes(ws, 'l-retrieved', { ...opts(locationPath), retrievedOn: '' }),
    ).rejects.toThrow('retrievedOn');
  });

  it('refuses to run with nothing to search', async () => {
    const { ws, locationPath } = await setup('l-nothing', { requestedFieldIds: ['parcel.apn'] });
    await expect(searchCodesAndStatutes(ws, 'l-nothing', opts(locationPath))).rejects.toThrow(
      'land_use or standards field',
    );
  });

  it('runs a topic-only search', async () => {
    const { ws, locationPath } = await setup('l-topic', { requestedFieldIds: ['parcel.apn'] });
    const out = await searchCodesAndStatutes(
      ws,
      'l-topic',
      opts(locationPath, { topics: ['by-right lot splits'] }),
    );
    const result = found(out.result);
    expect(out.proposals.evidence).toEqual([]);
    expect(result.provisions.length).toBeGreaterThan(0);
  });

  it('validates caller inputs', async () => {
    const { ws, locationPath } = await setup('l-inputs');
    await expect(
      searchCodesAndStatutes(ws, 'l-inputs', opts(locationPath, { topics: [''] })),
    ).rejects.toThrow();
  });

  it('is repeat-safe: the same run republishes the same artifact', async () => {
    const { ws, locationPath } = await setup('l-repeat');
    const first = await searchCodesAndStatutes(ws, 'l-repeat', opts(locationPath));
    const second = await searchCodesAndStatutes(ws, 'l-repeat', opts(locationPath));
    expect(first.repeated).toBe(false);
    expect(second.repeated).toBe(true);
    expect(second.relativePath).toBe(first.relativePath);
    expect(second.proposals).toEqual(first.proposals);
  });

  it('reads back a verified artifact and rejects tampering', async () => {
    const { ws, locationPath } = await setup('l-read');
    const out = await searchCodesAndStatutes(ws, 'l-read', opts(locationPath));
    expect(readCodeStatuteSearch(ws, 'l-read', out.relativePath).result).toEqual(out.result);
    expect(() =>
      readCodeStatuteSearch(ws, 'l-read', 'research/code-statute-search/x.json'),
    ).toThrow('invalid artifact path');
    writeFileSync(out.path, '{}');
    expect(() => readCodeStatuteSearch(ws, 'l-read', out.relativePath)).toThrow('hash mismatch');
  });
});
