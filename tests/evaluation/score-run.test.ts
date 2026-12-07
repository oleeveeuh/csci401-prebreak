/**
 * PB-044 phase 1 tests. Offline: unit tests score the sponsor's example
 * output against hand-written fictional references; one end-to-end test
 * scores a real saved fixture run, verified by PB-038.
 */
import { getField } from '../../src/schemas/field-catalog.js';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  renderComparisonTable,
  scoreRun,
  scoreSavedRun,
  valuesAgree,
  metersBetween,
  EXACT_NUMBER_FIELDS,
  type ScoreRunInput,
} from '../../src/evaluation/score-run.js';
import { RunReference, type ReferenceEntry } from '../../src/schemas/run-scoring.js';
import type { EvidenceState } from '../../src/evidence/store.js';
import type { ClaimVerificationRecord } from '../../src/schemas/verification.js';
import { decideFindings, limitToRequested } from '../../src/evidence/finding-rules.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { prepareEvidenceOutput } from '../../src/evidence/prepare-output.js';
import { verifyTaskClaims } from '../../src/evidence/verify-claims.js';
import { extractWorkspaceDocuments } from '../../src/documents/extraction.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { lookupParcelAssessor } from '../../src/orchestration/parcel-assessor.js';
import { lookupSiteGis } from '../../src/orchestration/site-gis.js';
import {
  initializeFieldCoverage,
  markUnfinishedRemaining,
  saveFieldCoverage,
  transitionField,
} from '../../src/orchestration/field-coverage.js';
import { saveResearchResult } from '../../src/output/research-result.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureAssessorResolver } from '../../scripts/fixture-assessor.mjs';
// @ts-expect-error plain ESM
import { fixtureGisResolver } from '../../scripts/fixture-gis.mjs';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The sponsor example: apn evidenced, zoning conflicting (R-4 vs MU-2),
// pending applications not-found, easements requires-document, water
// capacity remaining.
const EXAMPLE = JSON.parse(readFileSync('examples/sponsor/output.example.json', 'utf8'));
const REQUESTED = [...EXAMPLE.attemptedFieldIds, ...EXAMPLE.remainingFieldIds] as string[];
const text = (value: string) => ({ kind: 'text' as const, value });
const entry = (fieldId: string, outcome: ReferenceEntry['outcome'], values: string[] = []) => ({
  fieldId,
  outcome,
  // A list field's reference value is a one-item list (the reference format
  // checks each value's kind against the catalog).
  values: values.map((value) =>
    getField(fieldId)?.valueKind === 'list'
      ? { kind: 'list' as const, value: [value] }
      : text(value),
  ),
  referenceLocator: `Fictional report, row ${fieldId}`,
});
const reference = (entries: ReturnType<typeof entry>[], referenceAsOf = '2026-09-01') =>
  RunReference.parse({
    formatVersion: 'run-reference-1',
    caseId: 'sponsor-example',
    description: 'Fictional reference for the sponsor example output',
    referenceAsOf,
    fictional: true,
    entries,
  });

/** A store and PB-038 record where each source's evidence has the given verdict. */
function verified(verdicts: Record<string, string>, asOf: Record<string, string> = {}) {
  const evidence = Object.keys(verdicts).map((key) => {
    const [subjectId, sourceId] = key.split('@') as [string, string];
    return { evidenceId: `ev-${key}`, subjectId, fact: { sourceId } };
  });
  const sources = [...new Set(evidence.map((e) => e.fact.sourceId))].map((sourceId) => ({
    sourceId,
    authority: sourceId === 'county-assessor' ? 'agency-database' : 'municipal-code',
    ...(asOf[sourceId] ? { asOf: asOf[sourceId] } : {}),
  }));
  const state = { evidence, sources, conflicts: [] } as unknown as EvidenceState;
  const verification = {
    subjects: [
      {
        candidates: Object.entries(verdicts).map(([key, verdict]) => ({
          evidenceId: `ev-${key}`,
          verdict,
        })),
      },
    ],
  } as unknown as ClaimVerificationRecord;
  return { state, verification };
}

const score = (ref: RunReference, extra: Partial<ScoreRunInput> = {}) =>
  scoreRun({ requestedFieldIds: REQUESTED, output: EXAMPLE, reference: ref, ...extra });
const row = (card: ReturnType<typeof scoreRun>, fieldId: string) =>
  card.fields!.find((f) => f.fieldId === fieldId)!;

describe('PB-044: contract compliance is a separate gate', () => {
  it('passes a valid output and scores it', () => {
    const card = score(reference([entry('parcel.apn', 'value', ['0123-456-789'])]));
    expect(card.gate).toEqual({ passed: true, issues: [] });
    expect(card.scores!.accuracy).toMatchObject({ compared: 1, agree: 1 });
  });

  it('fails the gate on a cross-field error but still scores the run', () => {
    const broken = structuredClone(EXAMPLE);
    broken.remainingFieldIds.push('parcel.apn'); // both attempted and remaining
    const card = score(reference([entry('parcel.apn', 'value', ['0123-456-789'])]), {
      output: broken,
    });
    expect(card.gate.passed).toBe(false);
    expect(card.gate.issues.join(' ')).toMatch(/both attempted and remaining/);
    expect(card.scores!.accuracy.agree).toBe(1);
  });

  it('fails the gate and scores nothing when the shape is unreadable', () => {
    const card = score(reference([]), { output: { summary: 'not an output' } });
    expect(card).toMatchObject({ gate: { passed: false }, fields: null, scores: null });
    expect(renderComparisonTable(card)).toMatch(/Contract gate failed/);
  });
});

describe('PB-044: accuracy is scored separately from support', () => {
  it('separates supported-but-wrong, correct-but-uncited, unsupported, and unverifiable', () => {
    // apn is verified but the reference disagrees: supported but wrong.
    const wrong = score(reference([entry('parcel.apn', 'value', ['9999-000-111'])]), {
      ...verified({ 'parcel.apn@county-assessor': 'verified' }),
    });
    expect(row(wrong, 'parcel.apn')).toMatchObject({
      accuracy: 'disagree',
      support: 'verified',
      claimClass: 'supported-but-wrong',
    });

    // The same correct value, with support unsupported, then unverifiable.
    const ref = reference([entry('parcel.apn', 'value', ['0123-456-789'])]);
    expect(
      row(score(ref, verified({ 'parcel.apn@county-assessor': 'unsupported' })), 'parcel.apn')
        .claimClass,
    ).toBe('unsupported');
    expect(
      row(score(ref, verified({ 'parcel.apn@county-assessor': 'unverifiable' })), 'parcel.apn')
        .claimClass,
    ).toBe('unverifiable');
    expect(
      row(score(ref, verified({ 'parcel.apn@county-assessor': 'verified' })), 'parcel.apn')
        .claimClass,
    ).toBe('supported-and-correct');

    // Correct but citing nothing.
    const uncited = structuredClone(EXAMPLE);
    const apn = uncited.dossierPatches[0].facts[0];
    Object.assign(apn, {
      status: 'derived',
      sourceIds: [],
      inputFactIds: ['parcel.apn'],
      method: 'copied',
    });
    const card = score(ref, { output: uncited, ...verified({}) });
    expect(row(card, 'parcel.apn').claimClass).toBe('correct-but-uncited');
  });

  it('reports support as not checked when no verification is supplied', () => {
    const card = score(reference([entry('parcel.apn', 'value', ['0123-456-789'])]));
    expect(row(card, 'parcel.apn')).toMatchObject({
      support: 'not-checked',
      claimClass: 'support-not-checked',
    });
    expect(card.scores!.citations.accuracy).toBeNull();
  });

  it('compares typed values with tolerance and normalization', () => {
    expect(valuesAgree(text(' R-4 '), text('r-4'))).toBe(true);
    expect(valuesAgree({ kind: 'number', value: 187 }, { kind: 'number', value: 188.5 })).toBe(
      true,
    );
    expect(valuesAgree({ kind: 'number', value: 187 }, { kind: 'number', value: 195 })).toBe(false);
    expect(
      valuesAgree({ kind: 'list', value: ['A', 'b'] }, { kind: 'list', value: ['B', 'a'] }),
    ).toBe(true);
    expect(valuesAgree(text('187'), { kind: 'number', value: 187 })).toBe(false);
  });
});

describe('PB-044: conflicts, unavailable sources, requires-document, and unknowns', () => {
  it('credits a run that keeps a conflict the reference also records', () => {
    const card = score(
      reference([entry('land_use.base_zoning_code', 'conflicting', ['R-4', 'MU-2'])]),
    );
    expect(row(card, 'land_use.base_zoning_code').accuracy).toBe('agree');
    expect(card.scores!.uncertainty.expected.conflicting).toEqual({ expected: 1, matched: 1 });
  });

  it('flags a conflict that includes the reference value, and one that misses it', () => {
    expect(
      row(
        score(reference([entry('land_use.base_zoning_code', 'value', ['MU-2'])])),
        'land_use.base_zoning_code',
      ).accuracy,
    ).toBe('conflict-includes-reference');
    expect(
      row(
        score(reference([entry('land_use.base_zoning_code', 'value', ['C-1'])])),
        'land_use.base_zoning_code',
      ).accuracy,
    ).toBe('disagree');
  });

  it('matches explicit limitations, and counts a missed value as recoverable', () => {
    const card = score(
      reference([
        entry('land_use.pending_applications', 'not-found'),
        entry('title.easements', 'value', ['Utility easement, north 10 ft']),
        entry('services.water_capacity', 'value', ['Adequate']),
      ]),
    );
    expect(row(card, 'land_use.pending_applications').accuracy).toBe('agree');
    expect(row(card, 'title.easements').accuracy).toBe('missed');
    expect(row(card, 'services.water_capacity').accuracy).toBe('not-attempted');
    expect(card.scores!.recoverable).toEqual({
      count: 2,
      fieldIds: ['title.easements', 'services.water_capacity'],
    });
    expect(card.scores!.uncertainty.reported).toEqual({
      conflicting: 1,
      'not-found': 1,
      'requires-document': 1,
    });
  });

  it('counts a different limitation as a disagreement', () => {
    const card = score(
      reference([
        entry('land_use.pending_applications', 'unavailable'),
        entry('title.easements', 'requires-document'),
      ]),
    );
    expect(row(card, 'land_use.pending_applications').accuracy).toBe('disagree');
    expect(row(card, 'title.easements').accuracy).toBe('agree');
    expect(card.scores!.uncertainty.expected).toEqual({
      unavailable: { expected: 1, matched: 0 },
      'requires-document': { expected: 1, matched: 1 },
    });
  });

  it('treats a field the reference does not address as unscored', () => {
    const card = score(reference([entry('parcel.apn', 'not-addressed')]));
    expect(row(card, 'parcel.apn').accuracy).toBe('no-reference');
    expect(card.scores!.accuracy.compared).toBe(0);
    expect(card.scores!.accuracy.agreementRate).toBeNull();
  });
});

describe('PB-044: coverage, citations, and authority', () => {
  it('scores attempted and remaining fields and citation quality', () => {
    const card = score(
      reference([]),
      verified({
        'parcel.apn@county-assessor': 'verified',
        'land_use.base_zoning_code@city-zoning-map': 'verified',
        'land_use.base_zoning_code@city-parcel-lookup': 'unverifiable',
      }),
    );
    expect(card.scores!.coverage).toEqual({
      requested: 5,
      attempted: 4,
      remaining: 1,
      notReported: 0,
      attemptedRate: 0.8,
    });
    expect(card.scores!.citations).toEqual({
      valueClaims: 2,
      citedClaims: 2,
      coverage: 1,
      citedSources: 3,
      verifiedSources: 2,
      accuracy: 2 / 3,
      authorities: { 'agency-database': 1, 'municipal-code': 2 },
    });
  });
});

describe('PB-044: first-run disagreement table', () => {
  it('suggests a category only where a rule decides, and a person classifies the rest', () => {
    const ref = reference([
      entry('parcel.apn', 'value', ['9999-000-111']),
      entry('land_use.base_zoning_code', 'value', ['C-1']),
      entry('physical.flood_zone', 'value', ['Zone AE']),
      entry('title.easements', 'value', ['Utility easement']),
    ]);
    const card = score(ref, {
      ...verified({
        'parcel.apn@county-assessor': 'verified',
        'land_use.base_zoning_code@city-zoning-map': 'contradicted',
      }),
      classifications: [
        {
          fieldId: 'title.easements',
          category: 'project-assumption',
          note: 'report assumed a title report',
        },
        {
          fieldId: 'parcel.apn',
          category: 'possible-report-error',
          note: 'confirmed against the roll',
        },
      ],
    });
    expect(row(card, 'parcel.apn')).toMatchObject({
      suggestedCategory: 'possible-report-error',
      classification: { category: 'possible-report-error' },
    });
    expect(row(card, 'land_use.base_zoning_code').suggestedCategory).toBe('our-error');
    expect(row(card, 'physical.flood_zone')).toMatchObject({
      requested: false,
      suggestedCategory: 'scope',
    });
    expect(row(card, 'title.easements')).toMatchObject({
      accuracy: 'missed',
      suggestedCategory: null,
      classification: { category: 'project-assumption' },
    });
    const table = renderComparisonTable(card);
    expect(table.split('\n')[2]).toMatch(/disagree/); // disagreements first
    expect(table).toMatch(/\*\*project-assumption\*\*/);
  });

  it('suggests a date difference when a cited source is newer than the reference', () => {
    const card = score(reference([entry('parcel.apn', 'value', ['9999-000-111'])], '2026-01-01'), {
      ...verified(
        { 'parcel.apn@county-assessor': 'unverifiable' },
        { 'county-assessor': '2026-06-30' },
      ),
    });
    expect(row(card, 'parcel.apn').suggestedCategory).toBe('date');
  });

  it('reports a classification for a field that has no disagreement', () => {
    const card = score(reference([entry('parcel.apn', 'value', ['0123-456-789'])]), {
      classifications: [{ fieldId: 'parcel.apn', category: 'our-error', note: 'stale' }],
    });
    expect(row(card, 'parcel.apn').classification).toBeNull();
    expect(card.unusedClassifications).toEqual(['parcel.apn']);
  });
});

describe('PB-044: reference format', () => {
  it('rejects entries whose values do not fit their outcome, unknown fields, and duplicates', () => {
    const parse = (entries: unknown[]) =>
      RunReference.safeParse({
        formatVersion: 'run-reference-1',
        caseId: 'c',
        description: 'd',
        referenceAsOf: '2026-01-01',
        fictional: true,
        entries,
      }).success;
    expect(parse([entry('parcel.apn', 'value')])).toBe(false);
    expect(parse([entry('parcel.apn', 'conflicting', ['a'])])).toBe(false);
    expect(parse([entry('parcel.apn', 'not-found', ['a'])])).toBe(false);
    expect(parse([entry('parcel.not_a_field', 'not-found')])).toBe(false);
    expect(parse([entry('parcel.apn', 'not-found'), entry('parcel.apn', 'not-found')])).toBe(false);
    expect(parse([entry('parcel.apn', 'value', ['x'])])).toBe(true);
  });

  it('accepts the committed fictional fixture reference', () => {
    const fixture = RunReference.parse(
      JSON.parse(readFileSync('examples/evaluation/fixture-reference.json', 'utf8')),
    );
    expect(fixture.fictional).toBe(true);
  });
});

describe('PB-044: scoring a saved run end to end', () => {
  it('scores a real fixture run, verified by PB-038, without changing it', async () => {
    const TASK = '22222222-2222-4222-8222-222222222222';
    const bundle = mkdtempSync(join(tmpdir(), 'pb044-'));
    roots.push(bundle);
    const requestedFieldIds = [
      'parcel.apn',
      'parcel.gross_acres',
      'physical.flood_zone',
      'title.easements',
    ];
    const built = buildDocumentManifestFromDocuments({ taskId: TASK, documents: [] }, bundle);
    if (!built.ok) throw new Error(JSON.stringify(built));
    const init = initializeStakeholderWorkspace(
      {
        version: 1,
        taskId: TASK,
        objective: 'PB-044 scoring test',
        subject: {
          apn: '0123-456-789',
          address: '100 Main Street, Example, CA 90000',
          jurisdiction: 'City of Example',
          county: 'Example County',
          state: 'CA',
        },
        projectContext: {},
        requestedFieldIds,
        existingFindings: [],
        documents: [],
      },
      built.manifest,
      bundle,
    );
    if (!init.ok) throw new Error(JSON.stringify(init));
    const ws = init.workspacePath;
    const retrievedOn = '2026-11-01' as const;
    const location = await normalizeSubjectLocation(ws, TASK, {
      resolver: fixtureJurisdictionResolver(),
      retrievedOn,
    });
    const common = { locationPath: location.relativePath, retrievedOn };
    for (const outcome of [
      location,
      await lookupParcelAssessor(ws, TASK, { ...common, resolver: fixtureAssessorResolver() }),
      await lookupSiteGis(ws, TASK, { ...common, resolver: fixtureGisResolver() }),
    ]) {
      const scoped = limitToRequested(outcome.proposals, requestedFieldIds);
      if (scoped.batch.sources.length) appendEvidence(ws, scoped.batch);
    }
    const { decisions } = decideFindings(readEvidenceStore(ws, TASK), requestedFieldIds);
    const prepared = prepareEvidenceOutput(ws, TASK, { patchId: 'chain', decisions });
    const coverageInit = initializeFieldCoverage(ws);
    if (!coverageInit.ok) throw new Error(JSON.stringify(coverageInit));
    let coverage = coverageInit.coverage;
    for (const { finding } of decisions) {
      coverage = transitionField(coverage, finding.fieldId, 'assigned');
      coverage = transitionField(coverage, finding.fieldId, 'attempted');
      coverage = transitionField(coverage, finding.fieldId, 'completed', finding.status);
    }
    saveFieldCoverage(ws, markUnfinishedRemaining(coverage));
    const saved = saveResearchResult(ws, { ...prepared, summary: 'PB-044 scoring test.' });
    const extraction = await extractWorkspaceDocuments(ws, TASK, bundle);
    const verification = verifyTaskClaims(ws, {
      taskId: TASK,
      extractionPath: extraction.relativePath,
      verifiedOn: retrievedOn,
    });
    const storeBefore = JSON.stringify(readEvidenceStore(ws, TASK));

    const card = scoreSavedRun(ws, TASK, {
      resultPath: saved.relativePath,
      verificationPath: verification.recordRelativePath,
      reference: RunReference.parse(
        JSON.parse(readFileSync('examples/evaluation/fixture-reference.json', 'utf8')),
      ),
    });
    expect(card.gate.passed).toBe(true);
    expect(row(card, 'parcel.apn')).toMatchObject({ accuracy: 'agree', support: 'unverifiable' });
    expect(row(card, 'parcel.gross_acres').accuracy).toBe('conflict-includes-reference');
    expect(row(card, 'title.easements')).toMatchObject({
      accuracy: 'not-attempted',
      suggestedCategory: null,
      suggestionReason: expect.stringMatching(/no stage produced it/),
    });
    // Lookup sources are outside the saved documents, so nothing is verified yet (PB-039).
    expect(card.scores!.support.verified).toBe(0);
    expect(JSON.stringify(readEvidenceStore(ws, TASK))).toBe(storeBefore);
  });
});

describe('review fix: tolerances that fit the value', () => {
  /** The sponsor example plus evidenced numeric findings from its assessor source. */
  function withFindings(findings: { fieldId: string; value: unknown }[]) {
    const output = JSON.parse(JSON.stringify(EXAMPLE)) as {
      dossierPatches: { facts: unknown[] }[];
      attemptedFieldIds: string[];
    };
    for (const { fieldId, value } of findings) {
      output.dossierPatches[0]!.facts.push({
        fieldId,
        status: 'evidenced',
        value,
        sourceIds: ['county-assessor'],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      });
      output.attemptedFieldIds.push(fieldId);
    }
    return output;
  }
  const valueEntry = (fieldId: string, value: unknown) => ({
    fieldId,
    outcome: 'value' as const,
    values: [value],
    referenceLocator: `Fictional report, row ${fieldId}`,
  });
  const scoreWith = (findings: { fieldId: string; value: unknown }[], entries: unknown[]) => {
    const output = withFindings(findings);
    return scoreRun({
      requestedFieldIds: [...output.attemptedFieldIds, ...EXAMPLE.remainingFieldIds],
      output,
      reference: RunReference.parse({
        formatVersion: 'run-reference-1',
        caseId: 'sponsor-example',
        description: 'Fictional reference for the tolerance fixes',
        referenceAsOf: '2026-09-01',
        fictional: true,
        entries,
      }),
    });
  };

  it('compares locations by distance: about 46 km apart disagree, 30 m apart agree', () => {
    const here = { lat: 34.05, lon: -118.25 };
    // 0.5° of longitude at 34°N is about 46 km; 1% of 118.25° allowed it.
    const far = { lat: 34.05, lon: -118.75 };
    const near = { lat: 34.0502, lon: -118.2502 };
    const location = (value: { lat: number; lon: number }) => ({
      kind: 'location' as const,
      value,
    });
    expect(metersBetween(here, far)).toBeGreaterThan(45_000);
    expect(valuesAgree(location(here), location(far))).toBe(false);
    expect(valuesAgree(location(here), location(near))).toBe(true);
    expect(valuesAgree(location(here), location(near), 0.01, { locationToleranceMeters: 10 })).toBe(
      false,
    );
    const card = scoreWith(
      [{ fieldId: 'parcel.location', value: location(here) }],
      [valueEntry('parcel.location', location(far))],
    );
    expect(row(card, 'parcel.location').accuracy).toBe('disagree');
  });

  it('requires counts and years to be equal, and keeps 1% for measures', () => {
    const number = (value: number) => ({ kind: 'number' as const, value });
    const card = scoreWith(
      [
        { fieldId: 'standards.max_units', value: number(101) },
        { fieldId: 'assessment.year', value: number(2024) },
        { fieldId: 'parcel.gross_acres', value: number(10.05) },
      ],
      [
        valueEntry('standards.max_units', number(100)),
        valueEntry('assessment.year', number(2023)),
        valueEntry('parcel.gross_acres', number(10)),
      ],
    );
    expect(row(card, 'standards.max_units').accuracy).toBe('disagree');
    expect(row(card, 'assessment.year').accuracy).toBe('disagree');
    expect(row(card, 'parcel.gross_acres').accuracy).toBe('agree');
    expect(EXACT_NUMBER_FIELDS.has('standards.max_units')).toBe(true);
  });

  it('refuses a reference value of the wrong kind for its field', () => {
    const parsed = RunReference.safeParse({
      formatVersion: 'run-reference-1',
      caseId: 'sponsor-example',
      description: 'Fictional',
      referenceAsOf: '2026-09-01',
      fictional: true,
      entries: [valueEntry('title.easements', { kind: 'text', value: 'Utility easement' })],
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toBe('title.easements takes list values, not text');
  });

  it('refuses a conflicting entry whose values are the same value', () => {
    const parsed = RunReference.safeParse({
      formatVersion: 'run-reference-1',
      caseId: 'sponsor-example',
      description: 'Fictional',
      referenceAsOf: '2026-09-01',
      fictional: true,
      entries: [
        {
          fieldId: 'land_use.base_zoning_code',
          outcome: 'conflicting',
          values: [text('R-4'), text(' r-4 ')],
          referenceLocator: 'Fictional report',
        },
      ],
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toBe(
      'a conflicting entry needs at least 2 different values',
    );
  });
});

describe('PB-075 fix: support counts the adopted evidence, and the worst verdict wins', () => {
  const ref = reference([entry('land_use.base_zoning_code', 'conflicting', ['R-4', 'MU-2'])]);
  const zoning = (verdicts: Record<string, string>) =>
    row(score(ref, verified(verdicts)), 'land_use.base_zoning_code');

  it('lets a contradicted or unsupported claim outrank a verified one', () => {
    for (const worse of ['contradicted', 'unsupported'] as const)
      expect(
        zoning({
          'land_use.base_zoning_code@city-zoning-map': 'verified',
          'land_use.base_zoning_code@city-parcel-lookup': worse,
        }),
      ).toMatchObject({ support: worse, claimClass: 'unsupported' });
    // Contradicted is the worse of the two.
    expect(
      zoning({
        'land_use.base_zoning_code@city-zoning-map': 'unsupported',
        'land_use.base_zoning_code@city-parcel-lookup': 'contradicted',
      }).support,
    ).toBe('contradicted');
    // An unchecked claim does not count against a verified one.
    expect(
      zoning({
        'land_use.base_zoning_code@city-zoning-map': 'verified',
        'land_use.base_zoning_code@city-parcel-lookup': 'unverifiable',
      }),
    ).toMatchObject({ support: 'verified', claimClass: 'supported-and-correct' });
  });

  /** apn from one source, in a superseded packet and the packet that replaced it. */
  function retried(supersededPacketIds: string[]) {
    const packet = (packetId: string, factId: string) => ({
      packetId,
      catalogRowId: 'parcel.apn',
      proposedFacts: [{ factId, sourceId: 'county-assessor' }],
    });
    const evidence = (evidenceId: string, factId: string) => ({
      evidenceId,
      subjectId: 'parcel.apn',
      fact: { factId, sourceId: 'county-assessor' },
    });
    const state = {
      packets: [packet('pkt-old', 'f-old'), packet('pkt-new', 'f-new')],
      evidence: [evidence('ev-old', 'f-old'), evidence('ev-new', 'f-new')],
      sources: [{ sourceId: 'county-assessor', authority: 'agency-database' }],
      conflicts: [],
    } as unknown as EvidenceState;
    const verification = {
      supersededPacketIds,
      subjects: [
        {
          verdict: 'verified',
          candidates: [
            { evidenceId: 'ev-old', verdict: 'contradicted' },
            { evidenceId: 'ev-new', verdict: 'verified' },
          ],
        },
      ],
    } as unknown as ClaimVerificationRecord;
    const apnRef = reference([entry('parcel.apn', 'value', ['0123-456-789'])]);
    return row(score(apnRef, { state, verification }), 'parcel.apn');
  }

  it('leaves out evidence from a packet a later attempt superseded', () => {
    expect(retried(['pkt-old'])).toMatchObject({
      support: 'verified',
      claimClass: 'supported-and-correct',
    });
    // Without the record naming it superseded, the old claim still counts.
    expect(retried([]).support).toBe('contradicted');
    // Every packet named superseded: verification set none aside, and neither does scoring.
    expect(retried(['pkt-old', 'pkt-new']).support).toBe('contradicted');
  });

  it('ignores a candidate that does not set its subject verdict', () => {
    const { state, verification } = verified({
      'parcel.apn@county-assessor': 'verified',
      'parcel.apn@city-planning-portal': 'unsupported',
    });
    const subject = verification.subjects[0]!;
    Object.assign(subject, { verdict: 'verified' });
    Object.assign(subject.candidates[0]!, { basis: 'document-passage' });
    // An unverified request basis beside a verified fact does not set the verdict.
    Object.assign(subject.candidates[1]!, { basis: 'request' });
    const output = structuredClone(EXAMPLE);
    output.dossierPatches[0].facts[0].sourceIds = ['county-assessor', 'city-planning-portal'];
    const apnRef = reference([entry('parcel.apn', 'value', ['0123-456-789'])]);
    expect(row(score(apnRef, { output, state, verification }), 'parcel.apn').support).toBe(
      'verified',
    );
  });
});
