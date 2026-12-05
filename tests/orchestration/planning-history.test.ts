import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HISTORY_FIELDS,
  lookupPlanningHistory,
  readPlanningHistory,
  summarizeCase,
  type PlanningHistoryOptions,
  type PlanningHistoryQuery,
  type PlanningHistoryResolver,
  type PlanningHistoryResult,
  type SiteCaseRecord,
} from '../../src/orchestration/planning-history.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { fieldCatalog } from '../../src/schemas/field-catalog.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixturePlanningHistoryResolver } from '../../scripts/fixture-planning-history.mjs';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const roots: string[] = [];
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-history-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CLOCK = {
  now: () => new Date('2026-10-28T12:00:00Z'),
  retrievedOn: '2026-10-28' as const,
};

const ALL_HISTORY_FIELDS = [...HISTORY_FIELDS];

type Subject = Record<string, unknown>;

function buildWorkspace(
  taskId: string,
  options: {
    apn?: string | null;
    requestedFieldIds?: string[];
    subject?: Subject;
    developmentIntent?: string;
  } = {},
) {
  const bundle = root();
  const apn = options.apn === undefined ? '0123-456-789' : options.apn;
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic planning-history lookup fixture',
    subject: options.subject ?? {
      ...(apn !== null ? { apn } : {}),
      address: '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext:
      options.developmentIntent !== undefined
        ? { developmentIntent: options.developmentIntent }
        : {},
    requestedFieldIds: options.requestedFieldIds ?? ALL_HISTORY_FIELDS,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(request, built.manifest, bundle);
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return ws.workspacePath;
}

async function setup(
  taskId: string,
  options: Parameters<typeof buildWorkspace>[1] & { jurisdictionMode?: string } = {},
) {
  const ws = buildWorkspace(taskId, options);
  const location = await normalizeSubjectLocation(ws, taskId, {
    resolver: fixtureJurisdictionResolver({ mode: options.jurisdictionMode ?? 'resolved' }),
    retrievedOn: CLOCK.retrievedOn,
    now: CLOCK.now,
  });
  return { ws, locationPath: location.relativePath };
}

function opts(
  locationPath: string,
  extra: Partial<PlanningHistoryOptions> & { calls?: PlanningHistoryQuery[] } = {},
): PlanningHistoryOptions {
  const { calls, ...rest } = extra;
  return {
    resolver: fixturePlanningHistoryResolver({ calls }) as PlanningHistoryResolver,
    locationPath,
    retrievedOn: CLOCK.retrievedOn,
    now: CLOCK.now,
    ...rest,
  };
}

function found(result: PlanningHistoryResult) {
  if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);
  return result;
}

function staticResolver(output: unknown): PlanningHistoryResolver {
  return { name: 'static', version: '1', resolve: () => Promise.resolve(output) };
}

// ─── Checklist ①: prior site cases, approvals, denials, permits, … ──────────

describe('PB-030 ① site planning history', () => {
  it('covers the whole history catalog domain', () => {
    const domain = fieldCatalog.fields.filter((f) => f.domain === 'history').map((f) => f.id);
    expect([...HISTORY_FIELDS].sort()).toEqual(domain.sort());
  });

  it('proposes one list-item fact per case under its requested field', async () => {
    const { ws, locationPath } = await setup('h-found');
    const out = await lookupPlanningHistory(ws, 'h-found', opts(locationPath));
    const result = found(out.result);
    const byField = new Map<string, number>();
    for (const e of out.proposals.evidence)
      byField.set(e.subjectId, (byField.get(e.subjectId) ?? 0) + 1);
    expect(Object.fromEntries(byField)).toEqual({
      'history.entitlement_cases': 2,
      'history.approvals_denials': 1,
      'history.prior_projects': 1,
      'history.permits': 1,
      'history.environmental_filings': 1,
    });
    expect(result.records).toHaveLength(6);
    for (const item of out.proposals.evidence) {
      expect(item.fact.claimType).toBe('document-extract');
      expect(out.proposals.sources.map((s) => s.sourceId)).toContain(item.fact.sourceId);
    }
  });

  it('accepts state-level sources without a jurisdiction name check', async () => {
    const { ws, locationPath } = await setup('h-state');
    const out = await lookupPlanningHistory(ws, 'h-state', opts(locationPath));
    const env = out.proposals.evidence.find((e) => e.subjectId === 'history.environmental_filings');
    expect(env?.fact.value).toContain('SCH-2019010101');
    const exportSource = out.proposals.exportSources.find((s) => s.sourceId === env?.fact.sourceId);
    expect(exportSource?.authorityLevel).toBe('state');
  });

  it('only sends requested history fields to the resolver', async () => {
    const calls: PlanningHistoryQuery[] = [];
    const { ws, locationPath } = await setup('h-query', {
      requestedFieldIds: ['history.permits', 'parcel.apn'],
    });
    await lookupPlanningHistory(ws, 'h-query', opts(locationPath, { calls }));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.requestedFieldIds).toEqual(['history.permits']);
    expect(calls[0]!.jurisdiction).toBe('Example');
    expect(calls[0]!.county).toBe('Example County');
    expect(calls[0]!.comparables).toBeNull();
  });

  it('reports unrequested and non-history fields as out of scope', async () => {
    const { ws, locationPath } = await setup('h-scope', {
      requestedFieldIds: ['history.permits'],
    });
    const out = await lookupPlanningHistory(ws, 'h-scope', opts(locationPath));
    const result = found(out.result);
    const reasons = Object.fromEntries(result.outOfScope.map((o) => [o.fieldId, o.reason]));
    expect(reasons['land_use.existing_entitlements']).toBe('not a PB-030 field');
    expect(reasons['history.entitlement_cases']).toBe('not requested');
    expect(reasons['history.code_enforcement']).toBe('not requested');
    expect(new Set(out.proposals.evidence.map((e) => e.subjectId))).toEqual(
      new Set(['history.permits']),
    );
  });

  it('rejects records from an unrelated city and keeps them visible', async () => {
    const { ws, locationPath } = await setup('h-mixed', { apn: 'history-mixed' });
    const out = await lookupPlanningHistory(ws, 'h-mixed', opts(locationPath));
    const result = found(out.result);
    expect(out.proposals.evidence.map((e) => e.fact.value)).toEqual([
      expect.stringContaining('BLD-2020-5531'),
    ]);
    expect(result.rejected.map((r) => [r.kind, r.caseRef])).toEqual([
      ['record', 'ELS-99-1'],
      ['empty-search', null],
    ]);
    expect(result.rejected[0]!.reason).toContain('Elsewhere');
    expect(result.emptySearches).toEqual([]);
  });

  it('keeps empty searches with their sources, without proposing a value', async () => {
    const { ws, locationPath } = await setup('h-empty');
    const out = await lookupPlanningHistory(ws, 'h-empty', opts(locationPath));
    const result = found(out.result);
    expect(result.emptySearches).toHaveLength(1);
    const search = result.emptySearches[0]!;
    expect(search.fieldId).toBe('history.code_enforcement');
    expect(out.proposals.sources.map((s) => s.sourceId)).toContain(search.sourceId);
    expect(out.proposals.evidence.some((e) => e.subjectId === 'history.code_enforcement')).toBe(
      false,
    );
  });

  it('stores the proposals through PB-021', async () => {
    const { ws, locationPath } = await setup('h-store');
    const out = await lookupPlanningHistory(ws, 'h-store', opts(locationPath));
    appendEvidence(ws, out.proposals);
    const state = readEvidenceStore(ws, 'h-store');
    expect(state.evidence).toHaveLength(out.proposals.evidence.length);
    expect(state.exportSources).toHaveLength(out.proposals.sources.length);
  });
});

// ─── Checklist ③ / ④: outcomes, conditions, timelines, retained units ───────

describe('PB-030 ③ outcomes, conditions, timelines, retained units', () => {
  it('captures a confirmed outcome with conditions, timeline, and retained units', async () => {
    const { ws, locationPath } = await setup('h-outcome');
    const out = await lookupPlanningHistory(ws, 'h-outcome', opts(locationPath));
    const result = found(out.result);
    const cup = result.records.find(
      (r) =>
        r.record.caseRef === 'CUP-2019-004' && r.record.fieldId === 'history.entitlement_cases',
    )!;
    expect(cup.outcomeLabel).toBe('confirmed');
    expect(cup.record.conditions).toHaveLength(2);
    expect(cup.record.timeline.map((e) => e.event)).toEqual(['filed', 'hearing', 'decision']);
    expect(cup.record.retainedUnits?.count).toBe(4);

    const item = out.proposals.evidence.find((e) => e.evidenceId === cup.evidenceId)!;
    expect(item.fact.value).toBe(
      'CUP-2019-004: Conditional use permit for a 24-unit apartment building | ' +
        'Outcome: Approved with conditions (conditionally-approved, on 2019-06-12, by Planning Commission, vote 4-1) | ' +
        'Retained units: 4 | ' +
        'Conditions (2): Provide 36 on-site parking spaces; Retain the existing four-unit building at the rear of the lot | ' +
        'Timeline: filed 2019-01-15; hearing 2019-06-12; decision 2019-06-12',
    );
    // Record, outcome, and retained-unit passages all support the fact.
    expect(item.fact.supportingPassage).toContain('24-unit multifamily');
    expect(item.fact.supportingPassage).toContain('carried 4-1');
    expect(item.fact.supportingPassage).toContain(
      'four-unit building at the rear shall be retained',
    );
    expect(item.fact.supportingLocator).toBe('case index row 3; minutes item 5B');
  });

  it('collapses long conditions to a count while the artifact keeps them', async () => {
    const { ws, locationPath } = await setup('h-long', { apn: 'history-long' });
    const out = await lookupPlanningHistory(ws, 'h-long', opts(locationPath));
    const value = out.proposals.evidence[0]!.fact.value;
    expect(value.length).toBeLessThanOrEqual(4096);
    expect(value).toContain('Conditions: 12 recorded');
    expect(value).toContain('Timeline: filed 2019-01-15');
    const saved = found(readPlanningHistory(ws, 'h-long', out.relativePath).result);
    expect(saved.records[0]!.record.conditions).toHaveLength(12);
  });

  it('never sets source dates from case dates', async () => {
    const { ws, locationPath } = await setup('h-dates');
    const out = await lookupPlanningHistory(ws, 'h-dates', opts(locationPath));
    const ceqa = out.proposals.sources.find((s) => s.publisher.startsWith('State Clearinghouse'))!;
    expect(ceqa.asOf).toBeUndefined();
    expect(ceqa.publishedOn).toBeUndefined();
    expect(ceqa.retrievedOn).toBe(CLOCK.retrievedOn);
  });
});

// ─── Checklist ④: descriptions without confirmed outcomes ───────────────────

describe('PB-030 ④ project descriptions without confirmed outcomes', () => {
  it('labels unstated and pending outcomes in the artifact and the list item', async () => {
    const { ws, locationPath } = await setup('h-labels');
    const out = await lookupPlanningHistory(ws, 'h-labels', opts(locationPath));
    const result = found(out.result);
    const label = (ref: string) => result.records.find((r) => r.record.caseRef === ref)!;
    expect(label('TPM-2008-12').outcomeLabel).toBe('not-stated');
    expect(label('PA-2026-031').outcomeLabel).toBe('pending');
    const value = (ref: string) =>
      out.proposals.evidence.find((e) => e.evidenceId === label(ref).evidenceId)!.fact.value;
    expect(value('TPM-2008-12')).toContain('Outcome: not stated by the source');
    expect(value('PA-2026-031')).toContain('Outcome: pending, not yet decided (Under review)');
  });

  it('keeps approvals_denials to confirmed approvals or denials only', async () => {
    const { ws, locationPath } = await setup('h-unresolved', { apn: 'history-unresolved' });
    const out = await lookupPlanningHistory(ws, 'h-unresolved', opts(locationPath));
    const result = found(out.result);
    expect(out.proposals.evidence.map((e) => e.fact.value)).toEqual([
      expect.stringContaining('DR-2015-044'),
    ]);
    expect(result.unresolved.map((u) => u.caseRef)).toEqual(['CUP-2023-010', 'CUP-2024-001']);
    expect(result.unresolved[0]!.reason).toContain('states no outcome');
    expect(result.unresolved[1]!.reason).toContain('Withdrawn by applicant');
  });
});

// ─── Conflicts ────────────────────────────────────────────────────────────────

describe('PB-030 conflicting records', () => {
  it('records a conflict when sources disagree on one case and keeps both', async () => {
    const { ws, locationPath } = await setup('h-conflict', { apn: 'history-conflict' });
    const out = await lookupPlanningHistory(ws, 'h-conflict', opts(locationPath));
    const result = found(out.result);
    expect(out.proposals.conflicts).toHaveLength(1);
    const conflict = out.proposals.conflicts[0]!;
    expect(conflict.subjectId).toBe('history.entitlement_cases');
    expect(conflict.description).toContain('CUP-2019-004');
    expect(conflict.description).toContain('"Denied"');
    expect(conflict.description).toContain('"Approved with conditions"');
    const cupIds = result.records
      .filter((r) => r.record.caseRef === 'CUP-2019-004')
      .map((r) => r.evidenceId)
      .sort();
    expect(conflict.evidenceIds).toEqual(cupIds);
    expect(result.conflicts[0]!.authorities.sort()).toEqual([
      'agency-database',
      'primary-document',
    ]);
    appendEvidence(ws, out.proposals);
    expect(readEvidenceStore(ws, 'h-conflict').conflicts).toHaveLength(1);
  });

  it('does not treat a silent source as disagreeing, across case-number spellings', async () => {
    const { ws, locationPath } = await setup('h-silent', { apn: 'history-conflict' });
    const out = await lookupPlanningHistory(ws, 'h-silent', opts(locationPath));
    const variance = out.proposals.evidence.filter((e) => e.fact.value.startsWith('VAR'));
    expect(variance).toHaveLength(2);
    for (const c of out.proposals.conflicts)
      for (const item of variance) expect(c.evidenceIds).not.toContain(item.evidenceId);
  });

  it('does not conflict different cases from different sources', async () => {
    const { ws, locationPath } = await setup('h-distinct');
    const out = await lookupPlanningHistory(ws, 'h-distinct', opts(locationPath));
    expect(out.proposals.conflicts).toEqual([]);
  });
});

// ─── Checklist ②: comparables ────────────────────────────────────────────────

describe('PB-030 ② comparable cases', () => {
  it('asks for comparables only when requested, with the development intent', async () => {
    const calls: PlanningHistoryQuery[] = [];
    const { ws, locationPath } = await setup('h-comp-query', {
      developmentIntent: '30-unit apartment building',
    });
    await lookupPlanningHistory(
      ws,
      'h-comp-query',
      opts(locationPath, { calls, comparables: { maxResults: 5 } }),
    );
    expect(calls[0]!.comparables).toEqual({
      developmentIntent: '30-unit apartment building',
      maxResults: 5,
    });
  });

  it('keeps comparable references, jurisdictions, and evidence-backed outcomes', async () => {
    const { ws, locationPath } = await setup('h-comp');
    const out = await lookupPlanningHistory(
      ws,
      'h-comp',
      opts(locationPath, { comparables: { maxResults: 10 } }),
    );
    const result = found(out.result);
    expect(result.comparables.map((c) => [c.record.caseRef, c.outcomeLabel])).toEqual([
      ['DR-2021-117', 'confirmed'],
      ['SP-2024-002', 'not-stated'],
    ]);
    const approved = result.comparables[0]!;
    expect(approved.record.jurisdiction).toEqual({ name: 'Neighborton', level: 'city' });
    expect(approved.record.outcome?.supportingPassage).toContain('Council approved');
    expect(out.proposals.sources.map((s) => s.sourceId)).toContain(approved.sourceId);
    expect(result.rejected).toEqual([
      expect.objectContaining({ kind: 'comparable', caseRef: 'MISFILED-1' }),
    ]);
  });

  it('never turns comparables into field evidence', async () => {
    const { ws, locationPath } = await setup('h-comp-evidence');
    const out = await lookupPlanningHistory(
      ws,
      'h-comp-evidence',
      opts(locationPath, { comparables: { maxResults: 10 } }),
    );
    const values = out.proposals.evidence.map((e) => e.fact.value).join('\n');
    expect(values).not.toContain('DR-2021-117');
    expect(values).not.toContain('SP-2024-002');
  });

  it('caps comparables at maxResults and counts the rest', async () => {
    const { ws, locationPath } = await setup('h-comp-cap');
    const out = await lookupPlanningHistory(
      ws,
      'h-comp-cap',
      opts(locationPath, { comparables: { maxResults: 1 } }),
    );
    const result = found(out.result);
    expect(result.comparables).toHaveLength(1);
    expect(result.ignoredComparables).toBe(2);
  });

  it('runs a comparables-only search when no history field is requested', async () => {
    const { ws, locationPath } = await setup('h-comp-only', { requestedFieldIds: ['parcel.apn'] });
    const out = await lookupPlanningHistory(
      ws,
      'h-comp-only',
      opts(locationPath, { comparables: { maxResults: 10 } }),
    );
    const result = found(out.result);
    expect(out.proposals.evidence).toEqual([]);
    expect(result.comparables).toHaveLength(2);
  });

  it('rejects an out-of-range comparables limit', async () => {
    const { ws, locationPath } = await setup('h-comp-limit');
    for (const maxResults of [0, 51, 2.5])
      await expect(
        lookupPlanningHistory(
          ws,
          'h-comp-limit',
          opts(locationPath, { comparables: { maxResults } }),
        ),
      ).rejects.toThrow('comparables.maxResults');
  });
});

// ─── Non-found outcomes ───────────────────────────────────────────────────────

describe('PB-030 non-found outcomes', () => {
  it.each([
    ['history-ambiguous', 'ambiguous'],
    ['history-not-found', 'not-found'],
    ['history-unavailable', 'unavailable'],
    ['history-throws', 'unavailable'],
    ['history-bad-index', 'unavailable'],
    ['history-wrong-apn', 'wrong-jurisdiction'],
  ])('%s publishes %s with no proposals', async (apn, kind) => {
    const taskId = `h-${apn}`;
    const { ws, locationPath } = await setup(taskId, { apn });
    const out = await lookupPlanningHistory(ws, taskId, opts(locationPath));
    expect(out.result.kind).toBe(kind);
    expect(out.proposals.evidence).toEqual([]);
    expect(out.proposals.sources).toEqual([]);
    expect(readPlanningHistory(ws, taskId, out.relativePath).result).toEqual(out.result);
  });

  it('reports the resolver error message', async () => {
    const { ws, locationPath } = await setup('h-throw-msg', { apn: 'history-throws' });
    const out = await lookupPlanningHistory(ws, 'h-throw-msg', opts(locationPath));
    expect(out.result).toEqual({
      kind: 'unavailable',
      reason: 'planning records system timed out',
    });
  });

  it('treats malformed resolver output as unavailable', async () => {
    const { ws, locationPath } = await setup('h-malformed');
    const out = await lookupPlanningHistory(
      ws,
      'h-malformed',
      opts(locationPath, { resolver: staticResolver({ kind: 'found', records: 'nope' }) }),
    );
    expect(out.result.kind).toBe('unavailable');
  });

  it('rejects an outcome without its own supporting passage', async () => {
    const { ws, locationPath } = await setup('h-no-passage');
    const output = {
      kind: 'found',
      echoApn: '0123-456-789',
      echoAddress: null,
      sources: [
        {
          citation: 'Synthetic (fictional)',
          publisher: 'Example City Planning Division',
          authority: 'agency-database',
          jurisdiction: { name: 'Example', level: 'city' },
          outputSource: { sourceType: 't', title: 't', locator: 'fixture://x', primary: true },
        },
      ],
      records: [
        {
          fieldId: 'history.approvals_denials',
          sourceIndex: 0,
          caseRef: 'X-1',
          description: 'x',
          supportingPassage: 'X-1 (fictional).',
          outcome: { disposition: 'approved', statedAs: 'Approved' },
        },
      ],
    };
    const out = await lookupPlanningHistory(
      ws,
      'h-no-passage',
      opts(locationPath, { resolver: staticResolver(output) }),
    );
    expect(out.result.kind).toBe('unavailable');
  });

  // Code review fix: one parcel or jurisdiction spelled differently.
  function spellingOutput(echoApn: string, jurisdiction: { name: string; level: string }) {
    return {
      kind: 'found',
      echoApn,
      echoAddress: null,
      sources: [
        {
          citation: 'Synthetic (fictional)',
          publisher: 'p',
          authority: 'agency-database',
          jurisdiction,
          outputSource: { sourceType: 't', title: 't', locator: 'fixture://x', primary: true },
        },
      ],
      records: [
        {
          fieldId: 'history.permits',
          sourceIndex: 0,
          caseRef: 'BLD-1',
          description: 'Permit (fictional)',
          supportingPassage: 'BLD-1 issued (fictional).',
        },
      ],
    };
  }

  it('accepts an echoed APN with other separators, never a dropped leading zero', async () => {
    const { ws, locationPath } = await setup('h-apn-spelling');
    const city = { name: 'City of Example', level: 'city' };
    for (const [echo, kind] of [
      ['0123.456.789', 'found'],
      ['012-345-6789', 'found'],
      ['123456789', 'wrong-jurisdiction'],
    ] as const) {
      const out = await lookupPlanningHistory(
        ws,
        'h-apn-spelling',
        opts(locationPath, { resolver: staticResolver(spellingOutput(echo, city)) }),
      );
      expect(out.result.kind, echo).toBe(kind);
    }
  });

  it('accepts county spellings of the county aspect "Example County"', async () => {
    const { ws, locationPath } = await setup('h-county-spelling');
    for (const [jurisdiction, accepted] of [
      [{ name: 'County of Example', level: 'county' }, true],
      [{ name: 'example co., ca', level: 'county' }, true],
      [{ name: 'Fresno County', level: 'county' }, false],
    ] as const) {
      const out = await lookupPlanningHistory(
        ws,
        'h-county-spelling',
        opts(locationPath, {
          resolver: staticResolver(spellingOutput('0123-456-789', jurisdiction)),
        }),
      );
      expect(out.proposals.evidence.length > 0, jurisdiction.name).toBe(accepted);
    }
  });

  it('checks an address-only subject by its echoed address', async () => {
    const { ws, locationPath } = await setup('h-address', { apn: null });
    const ok = await lookupPlanningHistory(ws, 'h-address', opts(locationPath));
    expect(ok.result.kind).toBe('found');

    const wrong = await lookupPlanningHistory(
      ws,
      'h-address',
      opts(locationPath, {
        resolver: staticResolver({
          kind: 'found',
          echoApn: null,
          echoAddress: '200 Other Street, Example, CA 90000',
          sources: [
            {
              citation: 'Synthetic (fictional)',
              publisher: 'p',
              authority: 'agency-database',
              jurisdiction: { name: 'Example', level: 'city' },
              outputSource: { sourceType: 't', title: 't', locator: 'fixture://x', primary: true },
            },
          ],
        }),
      }),
    );
    expect(wrong.result.kind).toBe('wrong-jurisdiction');
  });

  it('does not call the resolver when PB-024 left the jurisdiction unresolved', async () => {
    const calls: PlanningHistoryQuery[] = [];
    const { ws, locationPath } = await setup('h-no-jurisdiction', {
      subject: { apn: '0123-456-789', address: '1 Nowhere Road, Nowhere, ZZ' },
      jurisdictionMode: 'unavailable',
    });
    const out = await lookupPlanningHistory(ws, 'h-no-jurisdiction', opts(locationPath, { calls }));
    expect(out.result.kind).toBe('unavailable');
    expect(calls).toEqual([]);
  });
});

// ─── Contract guards, idempotency, and the verified reader ───────────────────

describe('PB-030 stage contract', () => {
  it('requires retrievedOn', async () => {
    const { ws, locationPath } = await setup('h-retrieved');
    await expect(
      lookupPlanningHistory(ws, 'h-retrieved', { ...opts(locationPath), retrievedOn: '' }),
    ).rejects.toThrow('retrievedOn');
  });

  it('refuses to run with nothing to search', async () => {
    const { ws, locationPath } = await setup('h-nothing', { requestedFieldIds: ['parcel.apn'] });
    await expect(lookupPlanningHistory(ws, 'h-nothing', opts(locationPath))).rejects.toThrow(
      'requested history field',
    );
  });

  it('is repeat-safe: the same run republishes the same artifact', async () => {
    const { ws, locationPath } = await setup('h-repeat');
    const first = await lookupPlanningHistory(ws, 'h-repeat', opts(locationPath));
    const second = await lookupPlanningHistory(ws, 'h-repeat', opts(locationPath));
    expect(first.repeated).toBe(false);
    expect(second.repeated).toBe(true);
    expect(second.relativePath).toBe(first.relativePath);
    expect(second.proposals).toEqual(first.proposals);
  });

  it('reads back a verified artifact and rejects tampering', async () => {
    const { ws, locationPath } = await setup('h-read');
    const out = await lookupPlanningHistory(ws, 'h-read', opts(locationPath));
    expect(readPlanningHistory(ws, 'h-read', out.relativePath).result).toEqual(out.result);
    expect(() => readPlanningHistory(ws, 'h-read', 'research/planning-history/x.json')).toThrow(
      'invalid artifact path',
    );
    writeFileSync(out.path, '{}');
    expect(() => readPlanningHistory(ws, 'h-read', out.relativePath)).toThrow('hash mismatch');
  });
});

// ─── List-item summary ────────────────────────────────────────────────────────

describe('summarizeCase', () => {
  const base: SiteCaseRecord = {
    fieldId: 'history.permits',
    caseRef: 'B-1',
    description: 'Demolition permit',
    sourceIndex: 0,
    supportingPassage: 'B-1 (fictional).',
    conditions: [],
    timeline: [],
  };

  it('omits empty sections', () => {
    expect(summarizeCase(base)).toBe('B-1: Demolition permit | Outcome: not stated by the source');
  });

  it('is deterministic for the same record', () => {
    const record = { ...base, conditions: ['a', 'b'] };
    expect(summarizeCase(record)).toBe(summarizeCase({ ...record }));
  });
});
