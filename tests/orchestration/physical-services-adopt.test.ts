import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { adoptPhysicalServicesResult } from '../../src/orchestration/physical-services-adopt.js';
import { buildPhysicalServicesAssignment } from '../../src/orchestration/physical-services-from-services.js';
import type { PhysicalServicesAssignment } from '../../src/orchestration/physical-services.js';
import {
  assignmentOptions,
  cleanupServicesWorkspaces,
  prepareServicesWorkspace,
  runServices,
  syntheticResult,
  type ServicesWorkspace,
} from '../helpers/physical-services-fixtures.js';

afterEach(cleanupServicesWorkspaces);

const WATER = 'services.water_provider';
const RECORDED_AT = '2026-11-02T06:00:00Z';

function transactions(w: ServicesWorkspace): string[] {
  const dir = join(w.ws, 'evidence', 'store-1', 'transactions');
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
}

async function prepared(taskId: string, fieldId = WATER, mode = 'found') {
  const w = await prepareServicesWorkspace(taskId);
  const services = await runServices(w, { mode });
  const built = buildPhysicalServicesAssignment(
    w.ws,
    w.taskId,
    services,
    assignmentOptions(w, fieldId),
  );
  if (built.kind !== 'assignment') throw new Error(built.reason);
  return { w, services, assignment: built.assignment as PhysicalServicesAssignment };
}

describe('PB-034 explicit PB-021 adoption', () => {
  it("appends the packet on PB-027's own stored evidence, and a repeat writes nothing", async () => {
    const { w, services, assignment } = await prepared('adopt-reuse');
    appendEvidence(w.ws, services.proposals); // the driver adopts the stage first
    const before = readEvidenceStore(w.ws, w.taskId);
    const result = syntheticResult(assignment);

    const adoption = adoptPhysicalServicesResult(w.ws, w.taskId, assignment, result, {
      recordedAt: RECORDED_AT,
    });
    expect(adoption.evidence.repeated).toBe(false);
    expect(adoption.evidenceIds).toEqual(assignment.evidence.map((item) => item.evidenceId));
    expect(adoption.reusedEvidenceIds).toEqual(adoption.evidenceIds);

    const after = readEvidenceStore(w.ws, w.taskId);
    expect(after.evidence).toEqual(before.evidence); // nothing rewritten, nothing duplicated
    expect(after.sources).toEqual(before.sources);
    expect(after.packets.map((p) => p.packetId)).toEqual([assignment.packetId]);
    expect(after.assignments).toContainEqual(assignment.task);
    expect(after.packets[0]).toMatchObject({
      catalogRowId: WATER,
      resolutionStatus: 'evidenced',
      value: 'Example Water District',
    });

    const count = transactions(w).length;
    const again = adoptPhysicalServicesResult(w.ws, w.taskId, assignment, result, {
      recordedAt: RECORDED_AT,
    });
    expect(again.evidence.repeated).toBe(true);
    expect(transactions(w)).toHaveLength(count);
  });

  it('stores a conflicting packet with both candidates and the lifted conflict', async () => {
    const { w, services, assignment } = await prepared('adopt-conflict', WATER, 'conflict');
    appendEvidence(w.ws, services.proposals);
    adoptPhysicalServicesResult(w.ws, w.taskId, assignment, syntheticResult(assignment), {
      recordedAt: RECORDED_AT,
    });
    const state = readEvidenceStore(w.ws, w.taskId);
    expect(state.packets[0]!.resolutionStatus).toBe('conflicting');
    expect(state.conflicts.map((c) => c.subjectId)).toEqual([WATER, WATER]); // PB-027's and the packet's
    expect(state.evidence.filter((e) => e.subjectId === WATER)).toHaveLength(2);
  });

  it('stores an unavailable packet with its holding source and no evidence', async () => {
    const { w, services, assignment } = await prepared(
      'adopt-unavailable',
      'physical.geotechnical',
    );
    appendEvidence(w.ws, services.proposals);
    const adoption = adoptPhysicalServicesResult(
      w.ws,
      w.taskId,
      assignment,
      syntheticResult(assignment),
      { recordedAt: RECORDED_AT },
    );
    expect(adoption.evidenceIds).toEqual([]);
    const state = readEvidenceStore(w.ws, w.taskId);
    const [holding] = assignment.lookup.holdingSources;
    expect(state.sources).toContainEqual(holding);
    expect(state.packets[0]).toMatchObject({
      catalogRowId: 'physical.geotechnical',
      resolutionStatus: 'unavailable',
      sources: [holding],
    });
    expect(state.evidence.some((e) => e.subjectId === 'physical.geotechnical')).toBe(false);
  });

  it('stores not-found and requires-document packets with no value and no evidence', async () => {
    const w = await prepareServicesWorkspace('adopt-no-evidence');
    const services = await runServices(w);
    appendEvidence(w.ws, services.proposals);
    for (const fieldId of ['services.gas', 'services.water_capacity']) {
      const built = buildPhysicalServicesAssignment(
        w.ws,
        w.taskId,
        services,
        assignmentOptions(w, fieldId),
      );
      if (built.kind !== 'assignment') throw new Error(built.reason);
      adoptPhysicalServicesResult(
        w.ws,
        w.taskId,
        built.assignment,
        syntheticResult(built.assignment),
        {
          recordedAt: RECORDED_AT,
        },
      );
    }
    const state = readEvidenceStore(w.ws, w.taskId);
    expect(state.packets.map((p) => [p.catalogRowId, p.resolutionStatus, p.value])).toEqual([
      ['services.gas', 'not-found', undefined],
      ['services.water_capacity', 'requires-document', undefined],
    ]);
    expect(state.packets[1]!.openQuestions[0]!.requestedDocuments).toEqual([
      'will-serve letter or capacity study from the provider',
    ]);
  });

  it("creates the evidence it lacks, after which the stage's own append of the same ID collides", async () => {
    const { w, services, assignment } = await prepared('adopt-create');
    const adoption = adoptPhysicalServicesResult(
      w.ws,
      w.taskId,
      assignment,
      syntheticResult(assignment),
      { recordedAt: RECORDED_AT },
    );
    expect(adoption.reusedEvidenceIds).toEqual([]);
    const state = readEvidenceStore(w.ws, w.taskId);
    expect(state.evidence.map((item) => item.subjectId)).toEqual([WATER]);
    expect(state.evidence[0]!.confidenceRationale).toContain('per the PB-027 outcome');
    expect(state.evidence[0]!.recordedAt).toBe(RECORDED_AT);
    expect(() => appendEvidence(w.ws, services.proposals)).toThrow('record identity collision');
  });

  it('rejects a tampered result or a missing recordedAt before any write', async () => {
    const { w, assignment } = await prepared('adopt-reject');
    const tampered = syntheticResult(assignment, { value: 'Example Regional Water Agency' });
    expect(() =>
      adoptPhysicalServicesResult(w.ws, w.taskId, assignment, tampered, {
        recordedAt: RECORDED_AT,
      }),
    ).toThrow('agreeing supplied candidate');
    expect(() =>
      adoptPhysicalServicesResult(w.ws, w.taskId, assignment, syntheticResult(assignment), {
        recordedAt: '',
      }),
    ).toThrow('recordedAt');
    expect(transactions(w)).toEqual([]);
  });
});
