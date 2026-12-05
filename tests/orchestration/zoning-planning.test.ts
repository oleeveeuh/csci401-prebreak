import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ASSESSOR_ZONING_FIELD,
  HOUSING_ELEMENT_FIELDS,
  lookupZoningPlanning,
  OUT_OF_SCOPE_FIELDS,
  PROPOSED_FIELDS,
  readZoningPlanning,
  type ZoningPlanningOptions,
  type ZoningPlanningResolver,
} from '../../src/orchestration/zoning-planning.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { appendEvidence } from '../../src/evidence/store.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureZoningResolver } from '../../scripts/fixture-zoning.mjs';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const roots: string[] = [];
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-zoning-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CLOCK = {
  now: () => new Date('2026-10-25T12:00:00Z'),
  retrievedOn: '2026-10-25' as const,
};

const ALL_ZONING_FIELDS = [
  'land_use.assessor_zoning',
  'land_use.base_zoning_code',
  'land_use.base_zoning_name',
  'land_use.general_plan_designation',
  'land_use.gp_density_min',
  'land_use.gp_density_max',
  'land_use.specific_plan',
  'land_use.planning_area',
  'land_use.overlay_zones',
  'land_use.housing_element_site',
  'land_use.housing_element_capacity',
];

function buildWorkspace(
  taskId: string,
  apn: string | null = '0123-456-789',
  addressOverride?: string,
  requestedFieldIds: string[] = ALL_ZONING_FIELDS,
  subjectOverrides: Record<string, unknown> = {},
) {
  const bundle = root();
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic zoning lookup fixture',
    subject: {
      ...(apn !== null ? { apn } : {}),
      address: addressOverride ?? '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: {},
    requestedFieldIds,
    existingFindings: [],
    documents: [],
  };
  // An explicit `undefined` override deletes the key (e.g. omitting address);
  // any other override is spread onto the subject.
  for (const [key, value] of Object.entries(subjectOverrides)) {
    if (value === undefined) delete (request.subject as Record<string, unknown>)[key];
    else (request.subject as Record<string, unknown>)[key] = value;
  }
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const wsResult = initializeStakeholderWorkspace(request, built.manifest, bundle);
  if (!wsResult.ok) throw new Error(JSON.stringify(wsResult));
  return wsResult.workspacePath;
}

async function setupLocation(
  ws: string,
  taskId: string,
  _apn: string | null = '0123-456-789',
): Promise<string> {
  const loc = await normalizeSubjectLocation(ws, taskId, {
    resolver: fixtureJurisdictionResolver(),
    retrievedOn: CLOCK.retrievedOn,
    now: CLOCK.now,
  });
  return loc.relativePath;
}

function defaultOptions(
  locationPath: string,
  resolverOverride?: ZoningPlanningResolver,
): ZoningPlanningOptions {
  return {
    resolver:
      (resolverOverride as ZoningPlanningResolver) ??
      (fixtureZoningResolver() as ZoningPlanningResolver),
    locationPath,
    retrievedOn: CLOCK.retrievedOn,
    now: CLOCK.now,
  };
}

// ─── Checklist line ①: base and assessor zoning ──────────────────────────────

describe('PB-028 ① base and assessor zoning', () => {
  it('proposes assessor_zoning, base_zoning_code, base_zoning_name', async () => {
    const ws = buildWorkspace('z-checklist-1');
    const loc = await setupLocation(ws, 'z-checklist-1');
    const out = await lookupZoningPlanning(ws, 'z-checklist-1', defaultOptions(loc));
    expect(out.result.kind).toBe('found');
    const proposed = new Set(out.proposals.evidence.map((e) => e.subjectId));
    expect(proposed.has('land_use.assessor_zoning')).toBe(true);
    expect(proposed.has('land_use.base_zoning_code')).toBe(true);
    expect(proposed.has('land_use.base_zoning_name')).toBe(true);
  });

  it('stores correct value for base_zoning_code', async () => {
    const ws = buildWorkspace('z-base-value');
    const loc = await setupLocation(ws, 'z-base-value');
    const out = await lookupZoningPlanning(ws, 'z-base-value', defaultOptions(loc));
    const item = out.proposals.evidence.find((e) => e.subjectId === 'land_use.base_zoning_code');
    expect(item?.fact.value).toBe('R-1');
  });
});

// ─── Checklist line ②: general plans, specific plans, overlays ───────────────

describe('PB-028 ② general plans, specific plans, overlays, planning areas', () => {
  it('proposes all GP, specific plan, planning area, and overlay fields', async () => {
    const ws = buildWorkspace('z-checklist-2');
    const loc = await setupLocation(ws, 'z-checklist-2');
    const out = await lookupZoningPlanning(ws, 'z-checklist-2', defaultOptions(loc));
    const proposed = new Set(out.proposals.evidence.map((e) => e.subjectId));
    for (const fid of [
      'land_use.general_plan_designation',
      'land_use.gp_density_min',
      'land_use.gp_density_max',
      'land_use.specific_plan',
      'land_use.planning_area',
      'land_use.overlay_zones',
    ]) {
      expect(proposed.has(fid), `missing: ${fid}`).toBe(true);
    }
  });

  it('stores overlay_zones as sorted, deduped JSON array', async () => {
    const ws = buildWorkspace('z-overlay-canonical');
    const loc = await setupLocation(ws, 'z-overlay-canonical');
    const out = await lookupZoningPlanning(ws, 'z-overlay-canonical', defaultOptions(loc));
    const item = out.proposals.evidence.find((e) => e.subjectId === 'land_use.overlay_zones');
    const parsed: unknown = JSON.parse(item!.fact.value);
    expect(Array.isArray(parsed)).toBe(true);
    const arr = parsed as string[];
    expect(arr).toEqual([...arr].sort()); // sorted
    expect(arr.length).toBe(new Set(arr).size); // no duplicates
  });

  it('treats overlay_zones with same members as non-conflicting', async () => {
    // Two sources returning ["A","B"] and ["B","A"] must not produce a ConflictRecord.
    const ws = buildWorkspace('z-overlay-setequal', 'zoning-conflict');
    const loc = await setupLocation(ws, 'z-overlay-setequal', 'zoning-conflict');

    const resolver: ZoningPlanningResolver = {
      name: 'overlay-set-test',
      version: '1',
      resolve: async (_q) => ({
        kind: 'found',
        echoApn: 'zoning-conflict',
        echoAddress: null,
        sources: [
          {
            citation: 'Src A (fictional)',
            publisher: 'Source A',
            authority: 'municipal-code',
            jurisdiction: { name: 'Example', level: 'city' },
            outputSource: { sourceType: 's', title: 't', locator: 'l', primary: true },
          },
          {
            citation: 'Src B (fictional)',
            publisher: 'Source B',
            authority: 'agency-database',
            jurisdiction: { name: 'Example', level: 'city' },
            outputSource: { sourceType: 's', title: 't', locator: 'l', primary: false },
          },
        ],
        fields: {
          'land_use.overlay_zones': [
            {
              value: '["Flood Zone","Hillside"]',
              sourceIndex: 0,
              supportingPassage: 'Source A overlay table',
            },
            {
              value: '["Hillside","Flood Zone"]',
              sourceIndex: 1,
              supportingPassage: 'Source B overlay table',
            },
          ],
        },
      }),
    };
    const out = await lookupZoningPlanning(ws, 'z-overlay-setequal', defaultOptions(loc, resolver));
    const conflicts = out.proposals.conflicts.filter(
      (c) => c.subjectId === 'land_use.overlay_zones',
    );
    expect(conflicts).toHaveLength(0);
    // Both evidence items stored
    const items = out.proposals.evidence.filter((e) => e.subjectId === 'land_use.overlay_zones');
    expect(items).toHaveLength(2);
  });
});

// ─── Checklist line ③: housing-element fields ────────────────────────────────

describe('PB-028 ③ housing-element status when requested', () => {
  it('proposes housing fields when they are in requestedFieldIds', async () => {
    const ws = buildWorkspace('z-housing-yes', '0123-456-789', undefined, ALL_ZONING_FIELDS);
    const loc = await setupLocation(ws, 'z-housing-yes');
    const out = await lookupZoningPlanning(ws, 'z-housing-yes', defaultOptions(loc));
    const proposed = new Set(out.proposals.evidence.map((e) => e.subjectId));
    expect(proposed.has('land_use.housing_element_site')).toBe(true);
    expect(proposed.has('land_use.housing_element_capacity')).toBe(true);
  });

  it('does not propose housing fields when absent from requestedFieldIds', async () => {
    const noHousingFields = ALL_ZONING_FIELDS.filter((f) => !HOUSING_ELEMENT_FIELDS.has(f));
    const ws = buildWorkspace('z-housing-no', '0123-456-789', undefined, noHousingFields);
    const loc = await setupLocation(ws, 'z-housing-no');
    const out = await lookupZoningPlanning(ws, 'z-housing-no', defaultOptions(loc));
    const proposed = out.proposals.evidence.map((e) => e.subjectId);
    expect(proposed).not.toContain('land_use.housing_element_site');
    expect(proposed).not.toContain('land_use.housing_element_capacity');
    // Should appear in outOfScope with reason "not requested"
    if (out.result.kind === 'found') {
      const oosIds = out.result.outOfScope.map((e) => e.fieldId);
      expect(oosIds).toContain('land_use.housing_element_site');
      expect(oosIds).toContain('land_use.housing_element_capacity');
    }
  });

  it('never produces a false proposal when resolver omits housing_element_site', async () => {
    // Fixture mode 'zoning-no-housing': resolver returns found but omits housing fields.
    const ws = buildWorkspace('z-housing-absent', 'zoning-no-housing');
    const loc = await setupLocation(ws, 'z-housing-absent', 'zoning-no-housing');
    const out = await lookupZoningPlanning(ws, 'z-housing-absent', defaultOptions(loc));
    const siteEvidence = out.proposals.evidence.filter(
      (e) => e.subjectId === 'land_use.housing_element_site',
    );
    // No proposal at all — absence is not the same as "false"
    expect(siteEvidence).toHaveLength(0);
    // No fact with value "false"
    const falseFact = out.proposals.facts.find(
      (f) =>
        f.value === 'false' &&
        out.proposals.evidence.some(
          (e) => e.fact.factId === f.factId && e.subjectId === 'land_use.housing_element_site',
        ),
    );
    expect(falseFact).toBeUndefined();
  });

  it('accepts an explicit false value when the source affirmatively states it', async () => {
    const ws = buildWorkspace('z-housing-explicit-false', '0123-456-789');
    const loc = await setupLocation(ws, 'z-housing-explicit-false');
    const resolver: ZoningPlanningResolver = {
      name: 'explicit-false-test',
      version: '1',
      resolve: async (_q) => ({
        kind: 'found',
        echoApn: '0123-456-789',
        echoAddress: null,
        sources: [
          {
            citation: 'Src A (fictional)',
            publisher: 'City of Example Planning',
            authority: 'municipal-code',
            jurisdiction: { name: 'Example', level: 'city' },
            outputSource: {
              sourceType: 'zoning',
              title: 'City Zoning',
              locator: 'l',
              primary: true,
            },
          },
        ],
        fields: {
          'land_use.housing_element_site': [
            {
              value: 'false',
              sourceIndex: 0,
              supportingPassage: 'Parcel not listed in housing element inventory.',
            },
          ],
        },
      }),
    };
    const out = await lookupZoningPlanning(
      ws,
      'z-housing-explicit-false',
      defaultOptions(loc, resolver),
    );
    const siteEvidence = out.proposals.evidence.filter(
      (e) => e.subjectId === 'land_use.housing_element_site',
    );
    expect(siteEvidence).toHaveLength(1);
    expect(siteEvidence[0]!.fact.value).toBe('false');
  });
});

// ─── Checklist line ④: governing source, effective date ──────────────────────

describe('PB-028 ④ governing source and effective date', () => {
  it('governing source name, citation, locator, and passage survive into evidence batch', async () => {
    const ws = buildWorkspace('z-provenance');
    const loc = await setupLocation(ws, 'z-provenance');
    const out = await lookupZoningPlanning(ws, 'z-provenance', defaultOptions(loc));

    const item = out.proposals.evidence.find((e) => e.subjectId === 'land_use.base_zoning_code');
    expect(item).toBeDefined();

    // Passage is present
    expect(item!.fact.supportingPassage).toMatch(/base zoning code: R-1/);
    // Locator is present
    expect(item!.fact.supportingLocator).toBeDefined();

    // Source record carries citation and publisher
    const source = out.proposals.sources.find((s) => s.sourceId === item!.fact.sourceId);
    expect(source).toBeDefined();
    expect(source!.citation).toMatch(/City of Example Zoning Code/);
    expect(source!.publisher).toMatch(/Example City Planning/);

    // Authority is set per source (not a constant)
    expect(source!.authority).toBe('municipal-code');
  });

  it('sets SourceRecord.asOf when source spec has an asOf date', async () => {
    const ws = buildWorkspace('z-asof-present');
    const loc = await setupLocation(ws, 'z-asof-present');
    const out = await lookupZoningPlanning(ws, 'z-asof-present', defaultOptions(loc));

    const source = out.proposals.sources[0];
    expect(source?.asOf).toBe('2025-03-01');
  });

  it('does not set SourceRecord.asOf when source spec omits it', async () => {
    const ws = buildWorkspace('z-asof-absent', 'zoning-conflict');
    const loc = await setupLocation(ws, 'z-asof-absent', 'zoning-conflict');
    const resolver: ZoningPlanningResolver = {
      name: 'no-asof-test',
      version: '1',
      resolve: async (_q) => ({
        kind: 'found',
        echoApn: 'zoning-conflict',
        echoAddress: null,
        sources: [
          {
            citation: 'Src no asOf (fictional)',
            publisher: 'No-Date Source',
            authority: 'agency-database',
            jurisdiction: { name: 'Example', level: 'city' },
            outputSource: { sourceType: 's', title: 't', locator: 'l', primary: true },
            // intentionally no asOf
          },
        ],
        fields: {
          'land_use.base_zoning_code': [
            { value: 'R-1', sourceIndex: 0, supportingPassage: 'base code R-1' },
          ],
        },
      }),
    };
    const out = await lookupZoningPlanning(ws, 'z-asof-absent', defaultOptions(loc, resolver));
    const source = out.proposals.sources[0];
    expect(source?.asOf).toBeUndefined();
  });

  it('candidate date and dateKind survive into the artifact but do not set SourceRecord.asOf by themselves', async () => {
    const ws = buildWorkspace('z-candidate-date');
    const loc = await setupLocation(ws, 'z-candidate-date');
    const resolver: ZoningPlanningResolver = {
      name: 'candidate-date-test',
      version: '1',
      resolve: async (_q) => ({
        kind: 'found',
        echoApn: '0123-456-789',
        echoAddress: null,
        sources: [
          {
            citation: 'Src no asOf (fictional)',
            publisher: 'Date Source',
            authority: 'municipal-code',
            jurisdiction: { name: 'Example', level: 'city' },
            outputSource: { sourceType: 's', title: 't', locator: 'l', primary: true },
            // no asOf on the source spec
          },
        ],
        fields: {
          'land_use.base_zoning_code': [
            {
              value: 'R-1',
              sourceIndex: 0,
              supportingPassage: 'base code R-1',
              date: '2020-06-15',
              dateKind: 'effective' as const,
            },
          ],
        },
      }),
    };
    const out = await lookupZoningPlanning(ws, 'z-candidate-date', defaultOptions(loc, resolver));

    // Source has no asOf (date was only on the candidate)
    const src = out.proposals.sources[0];
    expect(src?.asOf).toBeUndefined();

    // But artifact preserves the candidate date
    expect(out.result.kind).toBe('found');
    if (out.result.kind === 'found') {
      const cands = out.result.fields['land_use.base_zoning_code'];
      expect(cands?.[0]?.date).toBe('2020-06-15');
      expect(cands?.[0]?.dateKind).toBe('effective');
    }
  });

  it('exportSources carry PROVISIONAL authorityLevel derived from jurisdiction.level', async () => {
    const ws = buildWorkspace('z-authority-level');
    const loc = await setupLocation(ws, 'z-authority-level');
    const out = await lookupZoningPlanning(ws, 'z-authority-level', defaultOptions(loc));
    const exp = out.proposals.exportSources[0];
    // city source → 'municipal'
    expect(exp?.authorityLevel).toBe('municipal');
  });
});

// ─── Checklist line ⑤: tied to correct parcel and jurisdiction ───────────────

describe('PB-028 ⑤ tied to correct parcel and jurisdiction', () => {
  it('rejects when echoApn does not match query APN', async () => {
    const ws = buildWorkspace('z-wrong-apn', 'zoning-wrong-jurisdiction');
    const loc = await setupLocation(ws, 'z-wrong-apn', 'zoning-wrong-jurisdiction');
    const out = await lookupZoningPlanning(ws, 'z-wrong-apn', defaultOptions(loc));
    expect(out.result.kind).toBe('wrong-jurisdiction');
    expect(out.proposals.evidence).toHaveLength(0);
  });

  it('rejects when echoApn is null and APN was supplied', async () => {
    const ws = buildWorkspace('z-null-echo', 'zoning-apn-null-echo');
    const loc = await setupLocation(ws, 'z-null-echo', 'zoning-apn-null-echo');
    const out = await lookupZoningPlanning(ws, 'z-null-echo', defaultOptions(loc));
    expect(out.result.kind).toBe('wrong-jurisdiction');
    expect(out.proposals.evidence).toHaveLength(0);
  });

  it('accepts correct echoApn after normalizing dashes', async () => {
    const ws = buildWorkspace('z-apn-norm');
    const loc = await setupLocation(ws, 'z-apn-norm');
    // Default fixture echoes '0123-456-789' which matches '0123-456-789' after normalization
    const out = await lookupZoningPlanning(ws, 'z-apn-norm', defaultOptions(loc));
    expect(out.result.kind).toBe('found');
  });

  it('rejects address-only when echoed address does not match', async () => {
    // Address-only workspace: query.apn is null, so the stage must verify the
    // echoed address. The fixture echoes a different address.
    const ws = buildWorkspace('z-addr-mismatch', null);
    const loc = await setupLocation(ws, 'z-addr-mismatch', null);
    const out = await lookupZoningPlanning(ws, 'z-addr-mismatch', {
      ...defaultOptions(loc),
      resolver: fixtureZoningResolver({ addressEcho: 'wrong' }) as ZoningPlanningResolver,
    });
    expect(out.result.kind).toBe('wrong-jurisdiction');
    if (out.result.kind !== 'wrong-jurisdiction') return;
    expect(out.result.received).toBe('300 Different Avenue, Example, CA 90000');
  });

  it('accepts address-only when the echoed address matches after normalization', async () => {
    const ws = buildWorkspace('z-addr-match', null);
    const loc = await setupLocation(ws, 'z-addr-match', null);
    const out = await lookupZoningPlanning(ws, 'z-addr-match', {
      ...defaultOptions(loc),
      resolver: fixtureZoningResolver({ addressEcho: 'faithful' }) as ZoningPlanningResolver,
    });
    expect(out.result.kind).toBe('found');
    expect(out.proposals.evidence.map((e) => e.subjectId)).toContain('land_use.base_zoning_code');
  });

  it('publishes unavailable for a coordinates-only subject (no APN, no address)', async () => {
    const ws = buildWorkspace('z-coords-only', null, undefined, ALL_ZONING_FIELDS, {
      address: undefined,
      coordinates: { lat: 34.05, lon: -117.18 },
    });
    const loc = await setupLocation(ws, 'z-coords-only', null);
    const out = await lookupZoningPlanning(ws, 'z-coords-only', defaultOptions(loc));
    expect(out.result).toMatchObject({ kind: 'unavailable' });
    if (out.result.kind !== 'unavailable') return;
    expect(out.result.reason).toContain('no APN and no normalized address');
  });

  it('accepts county-level source for assessor_zoning (amendment 2)', async () => {
    const ws = buildWorkspace('z-county-assessor', 'zoning-county-assessor');
    const loc = await setupLocation(ws, 'z-county-assessor', 'zoning-county-assessor');
    const out = await lookupZoningPlanning(ws, 'z-county-assessor', defaultOptions(loc));
    expect(out.result.kind).toBe('found');
    const proposed = new Set(out.proposals.evidence.map((e) => e.subjectId));
    expect(proposed.has(ASSESSOR_ZONING_FIELD)).toBe(true);
    expect(proposed.has('land_use.base_zoning_code')).toBe(true);
  });

  it('rejects candidate from unrelated jurisdiction (amendment 2)', async () => {
    const ws = buildWorkspace('z-mixed-juris', 'zoning-mixed-jurisdiction');
    const loc = await setupLocation(ws, 'z-mixed-juris', 'zoning-mixed-jurisdiction');
    const out = await lookupZoningPlanning(ws, 'z-mixed-juris', defaultOptions(loc));
    expect(out.result.kind).toBe('found');

    // Only the valid city source's candidate is proposed
    const items = out.proposals.evidence.filter((e) => e.subjectId === 'land_use.base_zoning_code');
    expect(items).toHaveLength(1);
    expect(items[0]!.fact.value).toBe('R-1');

    // Rejected candidate recorded in artifact
    if (out.result.kind === 'found') {
      const rejected = out.result.rejectedCandidates.filter(
        (r) => r.fieldId === 'land_use.base_zoning_code',
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toMatch(/does not match permitting jurisdiction/i);
    }
  });

  // Code review fix: the same parcel or jurisdiction spelled differently.
  function oneSourceResolver(
    echoApn: string,
    jurisdiction: { name: string; level: 'city' | 'county' | 'other' },
    fieldId = 'land_use.base_zoning_code',
  ): ZoningPlanningResolver {
    return {
      name: 'spelling-test',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        echoApn,
        echoAddress: null,
        sources: [
          {
            citation: 'Src (fictional)',
            publisher: 'Example Planning',
            authority: 'municipal-code',
            jurisdiction,
            outputSource: { sourceType: 'zoning', title: 'Zoning', locator: 'l', primary: true },
          },
        ],
        fields: { [fieldId]: [{ value: 'R-1', sourceIndex: 0, supportingPassage: 'Zone R-1.' }] },
      }),
    };
  }

  it('accepts an echoed APN with other separators; refuses a dropped leading zero', async () => {
    const city = { name: 'City of Example', level: 'city' as const };
    for (const [taskId, echo, kind] of [
      ['z-apn-dots', '0123.456.789', 'found'],
      ['z-apn-shift', '012-345-6789', 'found'],
      ['z-apn-zero', '123-456-789', 'wrong-jurisdiction'],
    ] as const) {
      const ws = buildWorkspace(taskId);
      const loc = await setupLocation(ws, taskId);
      const out = await lookupZoningPlanning(
        ws,
        taskId,
        defaultOptions(loc, oneSourceResolver(echo, city)),
      );
      expect(out.result.kind, echo).toBe(kind);
    }
  });

  it('accepts "County of Example" / "Example Co." for the county aspect "Example County"', async () => {
    for (const [taskId, name] of [
      ['z-county-of', 'County of Example'],
      ['z-county-co', 'Example Co.'],
    ] as const) {
      const ws = buildWorkspace(taskId);
      const loc = await setupLocation(ws, taskId);
      const out = await lookupZoningPlanning(
        ws,
        taskId,
        defaultOptions(
          loc,
          oneSourceResolver('0123-456-789', { name, level: 'county' }, ASSESSOR_ZONING_FIELD),
        ),
      );
      expect(out.result.kind).toBe('found');
      expect(
        out.proposals.evidence.map((e) => e.subjectId),
        name,
      ).toContain(ASSESSOR_ZONING_FIELD);
    }
  });

  it('refuses a county-level source named like the city permitting jurisdiction', async () => {
    const ws = buildWorkspace('z-county-named-city');
    const loc = await setupLocation(ws, 'z-county-named-city');
    const out = await lookupZoningPlanning(
      ws,
      'z-county-named-city',
      defaultOptions(loc, oneSourceResolver('0123-456-789', { name: 'Example', level: 'county' })),
    );
    expect(out.result.kind).toBe('found');
    expect(out.proposals.evidence).toHaveLength(0);
    if (out.result.kind !== 'found') return;
    expect(out.result.rejectedCandidates.map((r) => r.fieldId)).toEqual([
      'land_use.base_zoning_code',
    ]);
  });

  it('publishes unavailable artifact when permittingJurisdiction not resolved', async () => {
    const ws = buildWorkspace('z-no-jurisdiction');
    // Use unavailable mode in jurisdiction resolver so permittingJurisdiction is unresolved
    const locResult = await normalizeSubjectLocation(ws, 'z-no-jurisdiction', {
      resolver: fixtureJurisdictionResolver({ mode: 'unavailable' }),
      retrievedOn: CLOCK.retrievedOn,
      now: CLOCK.now,
    });
    const out = await lookupZoningPlanning(
      ws,
      'z-no-jurisdiction',
      defaultOptions(locResult.relativePath),
    );
    expect(out.result.kind).toBe('unavailable');
    expect(out.proposals.evidence).toHaveLength(0);
  });
});

// ─── Checklist line ⑥: conflicting designations preserved ────────────────────

describe('PB-028 ⑥ conflicting designations and source classifications preserved', () => {
  it('two sources disagreeing on base_zoning_code → ConflictRecord with authority per side', async () => {
    const ws = buildWorkspace('z-conflict', 'zoning-conflict');
    const loc = await setupLocation(ws, 'z-conflict', 'zoning-conflict');
    const out = await lookupZoningPlanning(ws, 'z-conflict', defaultOptions(loc));
    expect(out.result.kind).toBe('found');

    const conflict = out.proposals.conflicts.find(
      (c) => c.subjectId === 'land_use.base_zoning_code',
    );
    expect(conflict).toBeDefined();
    // Description includes both authority classes
    expect(conflict!.description).toMatch(/municipal-code/);
    expect(conflict!.description).toMatch(/agency-database/);
    // Both evidence items in the store
    expect(conflict!.evidenceIds).toHaveLength(2);

    // Artifact conflict preserves authorities array
    if (out.result.kind === 'found') {
      const artConflict = out.result.conflicts.find(
        (c) => c.fieldId === 'land_use.base_zoning_code',
      );
      expect(artConflict?.authorities).toContain('municipal-code');
      expect(artConflict?.authorities).toContain('agency-database');
      expect(artConflict?.inStore).toBe(true);
    }
  });

  it('agreeing values from sources with different authority classes → no ConflictRecord, both stored', async () => {
    const ws = buildWorkspace('z-agree-diff-auth', 'zoning-conflict');
    const loc = await setupLocation(ws, 'z-agree-diff-auth', 'zoning-conflict');

    const resolver: ZoningPlanningResolver = {
      name: 'agree-diff-auth-test',
      version: '1',
      resolve: async (_q) => ({
        kind: 'found',
        echoApn: 'zoning-conflict',
        echoAddress: null,
        sources: [
          {
            citation: 'City src (fictional)',
            publisher: 'City Planning',
            authority: 'municipal-code',
            jurisdiction: { name: 'Example', level: 'city' },
            outputSource: { sourceType: 'zoning', title: 't', locator: 'l', primary: true },
          },
          {
            citation: 'GIS src (fictional)',
            publisher: 'City GIS',
            authority: 'agency-database',
            jurisdiction: { name: 'Example', level: 'city' },
            outputSource: { sourceType: 'gis', title: 't', locator: 'l', primary: false },
          },
        ],
        fields: {
          'land_use.base_zoning_code': [
            { value: 'R-1', sourceIndex: 0, supportingPassage: 'R-1 from ordinance' },
            { value: 'R-1', sourceIndex: 1, supportingPassage: 'R-1 from GIS layer' },
          ],
        },
      }),
    };
    const out = await lookupZoningPlanning(ws, 'z-agree-diff-auth', defaultOptions(loc, resolver));
    // No ConflictRecord (values agree)
    const conflicts = out.proposals.conflicts.filter(
      (c) => c.subjectId === 'land_use.base_zoning_code',
    );
    expect(conflicts).toHaveLength(0);
    // Both evidence items still stored
    const items = out.proposals.evidence.filter((e) => e.subjectId === 'land_use.base_zoning_code');
    expect(items).toHaveLength(2);
  });

  it('split-zoned parcel → split-zoned artifact, no proposals', async () => {
    const ws = buildWorkspace('z-split', 'zoning-split-zoned');
    const loc = await setupLocation(ws, 'z-split', 'zoning-split-zoned');
    const out = await lookupZoningPlanning(ws, 'z-split', defaultOptions(loc));
    expect(out.result.kind).toBe('split-zoned');
    expect(out.proposals.evidence).toHaveLength(0);
    if (out.result.kind === 'split-zoned') {
      expect(out.result.zones.length).toBeGreaterThanOrEqual(2);
    }
  });
});

// ─── Outcome / infrastructure tests ──────────────────────────────────────────

describe('PB-028 infrastructure', () => {
  it('publishes unavailable when resolver throws', async () => {
    const ws = buildWorkspace('z-throws');
    const loc = await setupLocation(ws, 'z-throws');
    const resolver: ZoningPlanningResolver = {
      name: 'throws-test',
      version: '1',
      resolve: async () => {
        throw new Error('simulated network error');
      },
    };
    const out = await lookupZoningPlanning(ws, 'z-throws', defaultOptions(loc, resolver));
    expect(out.result.kind).toBe('unavailable');
    if (out.result.kind === 'unavailable') {
      expect(out.result.reason).toMatch(/simulated network error/);
    }
  });

  it('publishes unavailable when resolver output fails validation', async () => {
    const ws = buildWorkspace('z-bad-output');
    const loc = await setupLocation(ws, 'z-bad-output');
    const resolver: ZoningPlanningResolver = {
      name: 'bad-output-test',
      version: '1',
      resolve: async () => ({ kind: 'found', notAValidShape: true }),
    };
    const out = await lookupZoningPlanning(ws, 'z-bad-output', defaultOptions(loc, resolver));
    expect(out.result.kind).toBe('unavailable');
  });

  it('publishes not-found artifact', async () => {
    const ws = buildWorkspace('z-notfound', 'zoning-not-found');
    const loc = await setupLocation(ws, 'z-notfound', 'zoning-not-found');
    const out = await lookupZoningPlanning(ws, 'z-notfound', defaultOptions(loc));
    expect(out.result.kind).toBe('not-found');
    expect(out.proposals.evidence).toHaveLength(0);
  });

  it('publishes ambiguous artifact with candidates', async () => {
    const ws = buildWorkspace('z-ambig', 'zoning-ambiguous');
    const loc = await setupLocation(ws, 'z-ambig', 'zoning-ambiguous');
    const out = await lookupZoningPlanning(ws, 'z-ambig', defaultOptions(loc));
    expect(out.result.kind).toBe('ambiguous');
    if (out.result.kind === 'ambiguous') {
      expect(out.result.candidates.length).toBeGreaterThanOrEqual(2);
    }
    expect(out.proposals.evidence).toHaveLength(0);
  });

  it('publishes unavailable when resolver reports unavailable', async () => {
    const ws = buildWorkspace('z-unavail', 'zoning-unavailable');
    const loc = await setupLocation(ws, 'z-unavail', 'zoning-unavailable');
    const out = await lookupZoningPlanning(ws, 'z-unavail', defaultOptions(loc));
    expect(out.result.kind).toBe('unavailable');
    expect(out.proposals.evidence).toHaveLength(0);
  });

  it('readZoningPlanning verifies hash and taskId binding', async () => {
    const ws = buildWorkspace('z-reader');
    const loc = await setupLocation(ws, 'z-reader');
    const out = await lookupZoningPlanning(ws, 'z-reader', defaultOptions(loc));
    const read = readZoningPlanning(ws, 'z-reader', out.relativePath);
    expect(read.taskId).toBe('z-reader');
    expect(read.result.kind).toBe(out.result.kind);
  });

  it('readZoningPlanning rejects wrong taskId', async () => {
    const ws = buildWorkspace('z-reader-mismatch');
    const loc = await setupLocation(ws, 'z-reader-mismatch');
    const out = await lookupZoningPlanning(ws, 'z-reader-mismatch', defaultOptions(loc));
    expect(() => readZoningPlanning(ws, 'wrong-task-id', out.relativePath)).toThrow();
  });

  it('identical inputs produce identical artifact path (idempotent)', async () => {
    const ws = buildWorkspace('z-idempotent');
    const loc = await setupLocation(ws, 'z-idempotent');
    const out1 = await lookupZoningPlanning(ws, 'z-idempotent', defaultOptions(loc));
    const out2 = await lookupZoningPlanning(ws, 'z-idempotent', defaultOptions(loc));
    expect(out1.relativePath).toBe(out2.relativePath);
    expect(out2.repeated).toBe(true);
  });

  it('proposals pass appendEvidence validation', async () => {
    const ws = buildWorkspace('z-append');
    const loc = await setupLocation(ws, 'z-append');
    const out = await lookupZoningPlanning(ws, 'z-append', defaultOptions(loc));
    expect(out.proposals.evidence.length).toBeGreaterThan(0);
    expect(() => appendEvidence(ws, out.proposals)).not.toThrow();
  });

  it('requiresOptions.retrievedOn; throws when missing', async () => {
    const ws = buildWorkspace('z-no-retrieved');
    const loc = await setupLocation(ws, 'z-no-retrieved');
    await expect(
      lookupZoningPlanning(ws, 'z-no-retrieved', {
        resolver: fixtureZoningResolver() as ZoningPlanningResolver,
        locationPath: loc,
        retrievedOn: '' as IsoDate,
      }),
    ).rejects.toThrow(/retrievedOn/);
  });
});

// ─── Out-of-scope field tests ─────────────────────────────────────────────────

describe('PB-028 out-of-scope fields', () => {
  it('deferred land_use.* fields get "not in the PB-028 checklist; owner unconfirmed"', async () => {
    const deferredLandUse = [
      'land_use.growth_management_rule',
      'land_use.coastal_status',
      'land_use.airport_influence',
      'land_use.tribal_jurisdiction',
    ];
    const ws = buildWorkspace('z-oos-land-use', '0123-456-789', undefined, [
      ...ALL_ZONING_FIELDS,
      ...deferredLandUse,
    ]);
    const loc = await setupLocation(ws, 'z-oos-land-use');
    const resolver: ZoningPlanningResolver = {
      name: 'oos-test',
      version: '1',
      resolve: async (_q) => ({
        kind: 'found',
        echoApn: '0123-456-789',
        echoAddress: null,
        sources: [
          {
            citation: 'Src (fictional)',
            publisher: 'City Planning',
            authority: 'municipal-code',
            jurisdiction: { name: 'Example', level: 'city' },
            outputSource: { sourceType: 's', title: 't', locator: 'l', primary: true },
          },
        ],
        fields: {
          'land_use.base_zoning_code': [
            { value: 'R-1', sourceIndex: 0, supportingPassage: 'base code' },
          ],
          'land_use.airport_influence': [
            { value: 'Outside influence area', sourceIndex: 0, supportingPassage: 'ALUC map' },
          ],
          'land_use.tribal_jurisdiction': [
            { value: 'No listed tribe', sourceIndex: 0, supportingPassage: 'NAHC list' },
          ],
          'land_use.growth_management_rule': [
            { value: 'No cap', sourceIndex: 0, supportingPassage: 'GMR text' },
          ],
          'land_use.coastal_status': [
            { value: 'Not in Coastal Zone', sourceIndex: 0, supportingPassage: 'coastal' },
          ],
        },
      }),
    };
    const out = await lookupZoningPlanning(ws, 'z-oos-land-use', defaultOptions(loc, resolver));
    if (out.result.kind !== 'found') throw new Error('expected found');
    for (const fieldId of deferredLandUse) {
      const entry = out.result.outOfScope.find((e) => e.fieldId === fieldId);
      expect(entry, fieldId).toBeDefined();
      expect(entry?.reason, fieldId).toBe('not in the PB-028 checklist; owner unconfirmed');
    }
  });

  it('standards.* fields in resolver output go to outOfScope', async () => {
    const ws = buildWorkspace('z-oos-standards', '0123-456-789', undefined, ALL_ZONING_FIELDS);
    const loc = await setupLocation(ws, 'z-oos-standards');
    const resolver: ZoningPlanningResolver = {
      name: 'standards-oos-test',
      version: '1',
      resolve: async (_q) => ({
        kind: 'found',
        echoApn: '0123-456-789',
        echoAddress: null,
        sources: [
          {
            citation: 'Src (fictional)',
            publisher: 'City Planning',
            authority: 'municipal-code',
            jurisdiction: { name: 'Example', level: 'city' },
            outputSource: { sourceType: 's', title: 't', locator: 'l', primary: true },
          },
        ],
        fields: {
          'land_use.base_zoning_code': [
            { value: 'R-1', sourceIndex: 0, supportingPassage: 'base code' },
          ],
          'standards.max_height': [
            { value: '35', sourceIndex: 0, supportingPassage: 'max height 35 ft' },
          ],
          'standards.parking': [
            { value: '2 spaces per unit', sourceIndex: 0, supportingPassage: 'parking' },
          ],
        },
      }),
    };
    const out = await lookupZoningPlanning(ws, 'z-oos-standards', defaultOptions(loc, resolver));
    if (out.result.kind !== 'found') throw new Error('expected found');
    const oosIds = out.result.outOfScope.map((e) => e.fieldId);
    expect(oosIds).toContain('standards.max_height');
    expect(oosIds).toContain('standards.parking');
  });

  it('OUT_OF_SCOPE_FIELDS set contains exactly 27 entries', () => {
    expect(OUT_OF_SCOPE_FIELDS.size).toBe(27);
  });

  it('PROPOSED_FIELDS set contains exactly 11 entries', () => {
    expect(PROPOSED_FIELDS.size).toBe(11);
  });
});

// TypeScript import for IsoDate used in the test
type IsoDate = string;

describe('review fix: number fields compare as whole numbers', () => {
  function densityResolver(a: string, b: string): ZoningPlanningResolver {
    const source = (name: string, primary: boolean) => ({
      citation: `${name} (fictional)`,
      publisher: name,
      authority: 'municipal-code' as const,
      jurisdiction: { name: 'Example', level: 'city' as const },
      outputSource: { sourceType: 's', title: name, locator: `l-${name}`, primary },
    });
    return {
      name: 'density-compare-test',
      version: '1',
      resolve: async () => ({
        kind: 'found',
        echoApn: 'zoning-conflict',
        echoAddress: null,
        sources: [source('A', true), source('B', false)],
        fields: {
          'land_use.gp_density_max': [
            { value: a, sourceIndex: 0, supportingPassage: 'Source A density table' },
            { value: b, sourceIndex: 1, supportingPassage: 'Source B density table' },
          ],
        },
      }),
    };
  }

  async function conflictsFor(taskId: string, a: string, b: string) {
    const ws = buildWorkspace(taskId, 'zoning-conflict');
    const loc = await setupLocation(ws, taskId, 'zoning-conflict');
    const out = await lookupZoningPlanning(ws, taskId, defaultOptions(loc, densityResolver(a, b)));
    expect(
      out.proposals.evidence.filter((e) => e.subjectId === 'land_use.gp_density_max'),
    ).toHaveLength(2);
    return out.proposals.conflicts.filter((c) => c.subjectId === 'land_use.gp_density_max');
  }

  it('sees "1,200" and "1200" as the same value', async () => {
    expect(await conflictsFor('z-review-num-same', '1,200', '1200')).toHaveLength(0);
  });

  it('sees "1,200" and "1" as different values (parseFloat read both as 1)', async () => {
    expect(await conflictsFor('z-review-num-diff', '1,200', '1')).toHaveLength(1);
  });
});
