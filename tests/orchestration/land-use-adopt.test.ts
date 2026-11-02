import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import {
  adoptLandUseResult,
  listLandUseAssessments,
  readLandUseAssessments,
} from '../../src/orchestration/land-use-adopt.js';
import { buildLandUseAssignment } from '../../src/orchestration/land-use-assembly.js';
import type { LandUseAssignment } from '../../src/orchestration/land-use.js';
import {
  NEIGHBORTON,
  assignmentOptions,
  cleanupLookupWorkspaces,
  prepareLookupWorkspace,
  runLaw,
  runZoning,
  syntheticResult,
  type LookupWorkspace,
} from '../helpers/land-use-fixtures.js';

afterEach(cleanupLookupWorkspaces);

const FIELD = 'land_use.base_zoning_code';
const RECORDED_AT = '2026-11-01T06:00:00Z';

function transactions(w: LookupWorkspace): string[] {
  const dir = join(w.ws, 'evidence', 'store-1', 'transactions');
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
}

async function stageOutcomes(taskId: string) {
  const w = await prepareLookupWorkspace(taskId, {
    requestedFieldIds: [FIELD, 'standards.max_height'],
  });
  const zoning = await runZoning(w);
  const law = await runLaw(w, { mode: 'related', relatedJurisdictions: [NEIGHBORTON] });
  const built = buildLandUseAssignment({ zoning, law }, assignmentOptions(w, FIELD));
  if (built.kind !== 'assignment') throw new Error(built.reason);
  return { w, zoning, law, assignment: built.assignment as LandUseAssignment };
}

describe('PB-032 explicit PB-021 adoption', () => {
  it('appends the packet, reuses the stages’ evidence unchanged, and publishes the assessments', async () => {
    const { w, zoning, law, assignment } = await stageOutcomes('adopt-reuse');
    // The driver adopts the stage proposals first, as scripts/demo-fixture-run.mjs does.
    appendEvidence(w.ws, zoning.proposals);
    appendEvidence(w.ws, law.proposals);
    const before = readEvidenceStore(w.ws, w.taskId);
    const result = syntheticResult(assignment, { value: 'R-1' });

    const adoption = adoptLandUseResult(w.ws, w.taskId, assignment, result, {
      recordedAt: RECORDED_AT,
    });
    expect(adoption.evidence.repeated).toBe(false);
    expect(adoption.assessments.repeated).toBe(false);
    expect(adoption.evidenceIds).toEqual(assignment.evidence.map((i) => i.assessment.evidenceId));
    expect(adoption.reusedEvidenceIds).toEqual(adoption.evidenceIds);

    const after = readEvidenceStore(w.ws, w.taskId);
    expect(after.evidence).toEqual(before.evidence); // nothing rewritten, nothing duplicated
    expect(after.packets.map((p) => p.packetId)).toEqual([assignment.packetId]);
    expect(after.assignments).toContainEqual(assignment.task);
    expect(after.packets[0]!.value).toBe('R-1');
    expect(after.packets[0]!.supportingPassages).toHaveLength(2);

    const sidecar = readLandUseAssessments(w.ws, w.taskId, adoption.assessments.relativePath);
    expect(sidecar).toMatchObject({
      formatVersion: 'land-use-assessments-1',
      taskId: w.taskId,
      packetId: assignment.packetId,
      catalogRowId: FIELD,
      assignmentSha256: result.assignmentSha256,
      requiresLegalCounsel: false,
      recordedAt: RECORDED_AT,
    });
    expect(sidecar.assessments).toEqual(result.assessments);
    expect(sidecar.assessments.map((a) => a.treatment)).toEqual([
      'binding-requirement',
      'binding-requirement',
    ]);

    // Adopting the same result again writes nothing new.
    const count = transactions(w).length;
    const again = adoptLandUseResult(w.ws, w.taskId, assignment, result, {
      recordedAt: RECORDED_AT,
    });
    expect(again.evidence.repeated).toBe(true);
    expect(again.assessments.repeated).toBe(true);
    expect(transactions(w)).toHaveLength(count);

    // Export and verification find every assessment for the task through the listing.
    const listed = listLandUseAssessments(w.ws, w.taskId);
    expect(listed.artifacts.map((entry) => entry.relativePath)).toEqual([
      adoption.assessments.relativePath,
    ]);
    for (const assessment of result.assessments) {
      expect(listed.byEvidenceId.get(assessment.evidenceId)).toEqual(assessment);
    }
  });

  it('lists nothing for a task with no adopted land-use result', async () => {
    const { w } = await stageOutcomes('adopt-empty-list');
    const listed = listLandUseAssessments(w.ws, w.taskId);
    expect(listed.artifacts).toEqual([]);
    expect(listed.byEvidenceId.size).toBe(0);
  });

  it('creates the evidence it lacks, after which the stage’s own append of the same ID collides', async () => {
    const { w, zoning, assignment } = await stageOutcomes('adopt-create');
    const result = syntheticResult(assignment, { value: 'R-1' });
    const adoption = adoptLandUseResult(w.ws, w.taskId, assignment, result, {
      recordedAt: RECORDED_AT,
    });
    expect(adoption.reusedEvidenceIds).toEqual([]);
    const state = readEvidenceStore(w.ws, w.taskId);
    expect(state.evidence.map((item) => item.subjectId)).toEqual([FIELD, FIELD]);
    for (const item of state.evidence) {
      expect(item.confidenceRationale).toContain('per the PB-032 assignment');
      expect(item.recordedAt).toBe(RECORDED_AT);
    }
    // Same evidence ID, different rationale and recordedAt: the store refuses to overwrite.
    expect(() => appendEvidence(w.ws, zoning.proposals)).toThrow('record identity collision');
  });

  it('rejects a tampered result or a missing recordedAt before any write', async () => {
    const { w, assignment } = await stageOutcomes('adopt-reject');
    const tampered = syntheticResult(assignment, { value: 'R-2' });
    expect(() =>
      adoptLandUseResult(w.ws, w.taskId, assignment, tampered, { recordedAt: RECORDED_AT }),
    ).toThrow('agreeing supplied candidate');
    const good = syntheticResult(assignment, { value: 'R-1' });
    expect(() => adoptLandUseResult(w.ws, w.taskId, assignment, good, { recordedAt: '' })).toThrow(
      'recordedAt',
    );
    expect(transactions(w)).toEqual([]);
    expect(existsSync(join(w.ws, 'research', 'land-use'))).toBe(false);
  });
});
