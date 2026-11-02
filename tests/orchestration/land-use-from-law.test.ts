import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAND_USE_ROLE } from '../../src/agents/land-use.js';
import {
  searchCodesAndStatutes,
  type CodeStatuteOptions,
  type CodeStatuteOutcome,
  type CodeStatuteResolver,
} from '../../src/orchestration/code-statute-search.js';
import { LAW_TREATMENT_TO_ASSESSMENT } from '../../src/orchestration/land-use-from-law.js';
import {
  buildLandUseAssignmentFromLaw,
  type LandUseAssembly,
} from '../../src/orchestration/land-use-assembly.js';
import {
  buildLandUseRequest,
  landUseAssignmentHash,
  landUseTaskId,
} from '../../src/orchestration/land-use.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureCodeStatuteResolver } from '../../scripts/fixture-code-statute.mjs';

// ─── Helpers: drive the real PB-029 stage over its fictional fixture ─────────

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RETRIEVED_ON = '2026-10-29' as const;
const FIELDS = [
  'standards.max_height',
  'standards.min_lot_area',
  'standards.parking',
  'standards.design_review',
  'land_use.base_zoning_code',
];

async function lawOutcome(taskId: string, mode = 'found'): Promise<CodeStatuteOutcome> {
  const bundle = mkdtempSync(join(tmpdir(), 'prebreak-law-bridge-'));
  roots.push(bundle);
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic PB-029 to PB-032 bridge fixture',
    subject: {
      apn: '0123-456-789',
      address: '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: { developmentIntent: 'Four single-family homes' },
    requestedFieldIds: FIELDS,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(request, built.manifest, bundle);
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  const location = await normalizeSubjectLocation(ws.workspacePath, taskId, {
    resolver: fixtureJurisdictionResolver({ mode: 'resolved' }),
    retrievedOn: RETRIEVED_ON,
    now: () => new Date(`${RETRIEVED_ON}T12:00:00Z`),
  });
  const options: CodeStatuteOptions = {
    resolver: fixtureCodeStatuteResolver({ mode }) as CodeStatuteResolver,
    locationPath: location.relativePath,
    retrievedOn: RETRIEVED_ON,
    now: () => new Date(`${RETRIEVED_ON}T12:00:00Z`),
  };
  return searchCodesAndStatutes(ws.workspacePath, taskId, options);
}

function options(taskId: string, fieldId: string, extra: Record<string, unknown> = {}) {
  return {
    fieldId,
    packetId: `packet-${fieldId}`,
    producedAt: '2026-11-01',
    task: {
      taskId,
      question: `What does the governing law provide for ${fieldId}?`,
      createdAt: '2026-11-01',
    },
    ...extra,
  };
}

function assigned(result: LandUseAssembly) {
  if (result.kind !== 'assignment') throw new Error(`expected an assignment, got ${result.reason}`);
  return result;
}
function refused(result: LandUseAssembly) {
  if (result.kind !== 'refused') throw new Error('expected a refusal, got an assignment');
  return result;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('PB-032 assignment from PB-029 provisions', () => {
  it('maps binding to binding-requirement and guidance to guidance; summary has no mapping', () => {
    expect(LAW_TREATMENT_TO_ASSESSMENT).toEqual({
      binding: 'binding-requirement',
      guidance: 'guidance',
    });
  });

  it('turns one current provision into one evidence item with PB-029 IDs, text, locator, and date', async () => {
    const taskId = 'bridge-one';
    const outcome = await lawOutcome(taskId);
    const { assignment, excluded } = assigned(
      buildLandUseAssignmentFromLaw(outcome, options(taskId, 'standards.max_height')),
    );
    expect(assignment.task).toMatchObject({
      taskId: landUseTaskId(taskId, 'standards.max_height'),
      catalogRowId: 'standards.max_height',
      assignedRole: LAND_USE_ROLE,
      jurisdictions: ['Example'],
    });
    expect(assignment.evidence).toHaveLength(1);
    const [item] = assignment.evidence;
    expect(item!.fact.supportingLocator).toBe('Sec. 17.20.040.A');
    expect(item!.fact.value).toContain('thirty-five (35) feet');
    expect(item!.fact.supportingPassage).toBe(item!.fact.value);
    expect(item!.fact.derivation).toBe('direct-source-quotation');
    expect(item!.assessment).toEqual({
      evidenceId: item!.assessment.evidenceId,
      treatment: 'binding-requirement',
      effectiveOn: '2024-03-01',
    });
    // IDs are PB-029's own, so PB-021 adoption can refer to the same records.
    const pb029 = outcome.proposals.evidence.find((e) => e.subjectId === 'standards.max_height');
    expect(pb029).toBeDefined();
    expect(item!.assessment.evidenceId).toBe(pb029!.evidenceId);
    expect(item!.fact.factId).toBe(pb029!.fact.factId);
    expect(item!.source.sourceId).toBe(pb029!.fact.sourceId);
    expect(outcome.proposals.sources).toContainEqual(item!.source);
    // The superseded version bears on the field but is not law in force.
    expect(excluded).toEqual([
      expect.objectContaining({
        locator: 'Former Sec. 17.20.040.A',
        reason: expect.stringContaining('superseded'),
      }),
    ]);
    expect(assignment.lookupLimitations).toEqual([
      expect.stringContaining('Former Sec. 17.20.040.A'),
    ]);
  });

  it('keeps several complementary provisions, excludes the summary, and leaves other fields out', async () => {
    const taskId = 'bridge-many';
    const outcome = await lawOutcome(taskId);
    const { assignment, excluded } = assigned(
      buildLandUseAssignmentFromLaw(
        outcome,
        options(taskId, 'standards.min_lot_area', {
          task: {
            taskId,
            question: 'What is the minimum lot area?',
            jurisdictions: ['US-CA'],
            createdAt: '2026-11-01',
          },
          lookupLimitations: ['PB-028 zoning proposals were not supplied.'],
        }),
      ),
    );
    expect(assignment.evidence.map((item) => item.fact.supportingLocator)).toEqual([
      'Sec. 17.20.050',
      'Gov. Code § 66411.7(a)',
    ]);
    expect(assignment.evidence.map((item) => item.assessment.treatment)).toEqual([
      'binding-requirement',
      'binding-requirement',
    ]);
    expect(assignment.evidence[0]!.assessment.effectiveOn).toBeUndefined();
    expect(assignment.evidence[1]!.assessment.effectiveOn).toBe('2022-01-01');
    expect(assignment.evidence.map((item) => item.source.jurisdiction)).toEqual([
      'Example',
      'California',
    ]);
    expect(assignment.task.jurisdictions).toEqual(['US-CA', 'Example', 'California']);
    // The secondary-source summary ("Paragraph 4") is not evidence of the law.
    expect(excluded).toEqual([
      expect.objectContaining({
        locator: 'Paragraph 4',
        reason: expect.stringContaining('summary'),
      }),
    ]);
    expect(assignment.lookupLimitations).toEqual([
      'PB-028 zoning proposals were not supplied.',
      expect.stringContaining('Paragraph 4'),
    ]);
    expect(assignment.requiresLegalCounsel).toBe(false);
    // The assignment is accepted by the request builder unchanged.
    const request = buildLandUseRequest(assignment, { maxElapsedMs: 1000, maxOutputTokens: 1000 });
    expect(JSON.parse(request.task)).toMatchObject({
      assignmentSha256: landUseAssignmentHash(assignment),
    });
  });

  it('maps an agency guidance memo to guidance', async () => {
    const taskId = 'bridge-guidance';
    const { assignment } = assigned(
      buildLandUseAssignmentFromLaw(
        await lawOutcome(taskId),
        options(taskId, 'standards.design_review'),
      ),
    );
    expect(assignment.evidence).toHaveLength(1);
    expect(assignment.evidence[0]!.assessment.treatment).toBe('guidance');
    expect(assignment.evidence[0]!.source.authority).toBe('standard-of-practice');
    expect(assignment.evidence[0]!.fact.supportingLocator).toBe('Memo p. 3');
  });

  it('refuses a field whose only provision is not yet in force', async () => {
    const taskId = 'bridge-pending';
    const result = refused(
      buildLandUseAssignmentFromLaw(await lawOutcome(taskId), options(taskId, 'standards.parking')),
    );
    expect(result.fieldId).toBe('standards.parking');
    expect(result.reason).toContain('Sec. 17.20.060');
    expect(result.excluded).toEqual([
      expect.objectContaining({
        locator: 'Sec. 17.20.060',
        reason: expect.stringContaining('not-yet-effective'),
      }),
    ]);
  });

  it('refuses a field no provision bears on, so it stays in remainingFieldIds', async () => {
    const taskId = 'bridge-none';
    const result = refused(
      buildLandUseAssignmentFromLaw(
        await lawOutcome(taskId),
        options(taskId, 'land_use.base_zoning_code'),
      ),
    );
    expect(result.reason).toContain('no provision bearing on land_use.base_zoning_code');
    expect(result.excluded).toEqual([]);
  });

  it('rejects a request for a field outside land_use and standards, even one a provision names', async () => {
    const taskId = 'bridge-wrong-field';
    const outcome = await lawOutcome(taskId);
    // Sec. 17.20.050 lists parcel.gross_acres in its fieldIds; PB-032 still may not take it.
    expect(() =>
      buildLandUseAssignmentFromLaw(outcome, options(taskId, 'parcel.gross_acres')),
    ).toThrow('not a known land_use or standards field');
    expect(() =>
      buildLandUseAssignmentFromLaw(outcome, options(taskId, 'land_use.not_a_real_field')),
    ).toThrow('not a known land_use or standards field');
    expect(() =>
      buildLandUseAssignmentFromLaw(outcome, options('another-task', 'standards.max_height')),
    ).toThrow('belong to task');
  });

  it('refuses when PB-029 found nothing or could not search, quoting its reason', async () => {
    const notFound = refused(
      buildLandUseAssignmentFromLaw(
        await lawOutcome('bridge-not-found', 'not-found'),
        options('bridge-not-found', 'standards.max_height'),
      ),
    );
    expect(notFound.reason).toContain('No code is indexed for this jurisdiction.');
    const unavailable = refused(
      buildLandUseAssignmentFromLaw(
        await lawOutcome('bridge-unavailable', 'unavailable'),
        options('bridge-unavailable', 'standards.max_height'),
      ),
    );
    expect(unavailable.reason).toContain('Code host offline for maintenance.');
  });

  it('carries a PB-029 text disagreement forward as a limitation', async () => {
    const taskId = 'bridge-disagreement';
    const { assignment, excluded } = assigned(
      buildLandUseAssignmentFromLaw(
        await lawOutcome(taskId, 'text-disagreement'),
        options(taskId, 'standards.max_height'),
      ),
    );
    // The commercial copy is a summary source, so only the official code is evidence.
    expect(assignment.evidence).toHaveLength(1);
    expect(assignment.evidence[0]!.source.authority).toBe('municipal-code');
    expect(excluded.map((e) => e.locator)).toEqual(['Section 17.20.040(A)']);
    expect(assignment.lookupLimitations).toEqual([
      expect.stringContaining('secondary-source summary'),
      expect.stringContaining('text disagreement at Sec. 17.20.040.A'),
    ]);
  });
});
