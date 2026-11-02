import { afterEach, describe, expect, it } from 'vitest';
import { isValueCandidate, validateLandUseResult } from '../../src/orchestration/land-use.js';
import { landUseEvidenceFromZoning } from '../../src/orchestration/land-use-from-zoning.js';
import { buildLandUseAssignment } from '../../src/orchestration/land-use-assembly.js';
import {
  assignmentOptions,
  cleanupLookupWorkspaces,
  prepareLookupWorkspace,
  runZoning,
  syntheticResult,
} from '../helpers/land-use-fixtures.js';

afterEach(cleanupLookupWorkspaces);

const FIELD = 'land_use.base_zoning_code';

describe('PB-032 value candidates from PB-028 zoning proposals', () => {
  it('turns a PB-028 candidate into a value candidate with its IDs, source weight, and effective date', async () => {
    const w = await prepareLookupWorkspace('zoning-one');
    const outcome = await runZoning(w);
    const parts = landUseEvidenceFromZoning(outcome, FIELD);
    expect(parts).toMatchObject({
      stage: 'PB-028',
      taskId: 'zoning-one',
      excluded: [],
      limitations: [],
    });
    expect(parts.refusal).toBeUndefined();
    expect(parts.evidence).toHaveLength(1);
    const [item] = parts.evidence;
    expect(item!.fact.value).toBe('R-1');
    expect(item!.fact.derivation).toBe('source-extracted-value');
    expect(isValueCandidate(item!.fact)).toBe(true);
    // The fixture's city zoning code is a municipal-code source: binding, effective 2025-03-01.
    expect(item!.source.authority).toBe('municipal-code');
    expect(item!.assessment).toEqual({
      evidenceId: item!.assessment.evidenceId,
      treatment: 'binding-requirement',
      effectiveOn: '2025-03-01',
    });
    const pb028 = outcome.proposals.evidence.find((e) => e.subjectId === FIELD);
    expect(item!.assessment.evidenceId).toBe(pb028!.evidenceId);
    expect(item!.fact).toEqual(pb028!.fact);
    expect(outcome.proposals.sources).toContainEqual(item!.source);
  });

  it('promotes only an explicit effective date and keeps the stored overlay form', async () => {
    const w = await prepareLookupWorkspace('zoning-overlay');
    const parts = landUseEvidenceFromZoning(await runZoning(w), 'land_use.overlay_zones');
    expect(parts.evidence).toHaveLength(1);
    expect(parts.evidence[0]!.fact.value).toBe('["Flood Zone","Hillside Management"]');
    expect(parts.evidence[0]!.assessment.effectiveOn).toBeUndefined();
  });

  it('keeps both sides of a PB-028 conflict and carries its description as a limitation', async () => {
    const w = await prepareLookupWorkspace('zoning-conflict', { apn: 'zoning-conflict' });
    const outcome = await runZoning(w);
    const parts = landUseEvidenceFromZoning(outcome, FIELD);
    expect(parts.evidence.map((item) => item.fact.value)).toEqual(['R-1', 'R-2']);
    expect(parts.evidence.map((item) => item.assessment.treatment)).toEqual([
      'binding-requirement',
      'guidance', // the GIS portal is an agency-database source: it reports the law
    ]);
    expect(parts.evidence[0]!.assessment.effectiveOn).toBe('2025-03-01');
    expect(parts.evidence[1]!.assessment.effectiveOn).toBeUndefined(); // data-as-of is not effective
    expect(parts.limitations).toEqual([expect.stringContaining('PB-028 recorded a conflict')]);

    // The validator then requires the packet to stay conflicting with both IDs cited.
    const built = buildLandUseAssignment({ zoning: outcome }, assignmentOptions(w, FIELD));
    if (built.kind !== 'assignment') throw new Error(built.reason);
    const ids = built.assignment.evidence.map((item) => item.assessment.evidenceId);
    const conflicting = syntheticResult(built.assignment, {
      resolutionStatus: 'conflicting',
      conflicts: [
        {
          conflictId: 'conflict-zoning',
          subjectId: FIELD,
          evidenceIds: ids,
          description: 'R-1 and R-2 disagree',
          recordedAt: built.assignment.producedAt,
        },
      ],
    });
    expect(validateLandUseResult(built.assignment, conflicting).packet.conflicts).toHaveLength(1);
    const winner = syntheticResult(built.assignment, { value: 'R-1' });
    expect(() => validateLandUseResult(built.assignment, winner)).toThrow('winner');
  });

  it.each([
    ['zoning-ambiguous', 'could not choose'],
    ['zoning-split-zoned', 'split-zoned'],
    ['zoning-wrong-jurisdiction', 'wrong jurisdiction'],
    ['zoning-not-found', 'no zoning record'],
    ['zoning-unavailable', 'could not reach'],
  ])('supplies nothing for the %s outcome and says why', async (apn, reason) => {
    const w = await prepareLookupWorkspace(`zoning-${apn}`, { apn });
    const parts = landUseEvidenceFromZoning(await runZoning(w), FIELD);
    expect(parts.evidence).toEqual([]);
    expect(parts.refusal).toContain(reason);
    const built = buildLandUseAssignment(
      { zoning: await runZoning(w) },
      assignmentOptions(w, FIELD),
    );
    expect(built.kind).toBe('refused');
  });

  it('supplies nothing for a field PB-028 does not propose, and rejects a wrong field', async () => {
    const w = await prepareLookupWorkspace('zoning-scope');
    const outcome = await runZoning(w);
    const parts = landUseEvidenceFromZoning(outcome, 'standards.max_height');
    expect(parts.evidence).toEqual([]);
    expect(parts.refusal).toContain('standards.max_height');
    expect(() => landUseEvidenceFromZoning(outcome, 'parcel.apn')).toThrow(
      'not a known land_use or standards field',
    );
  });
});
