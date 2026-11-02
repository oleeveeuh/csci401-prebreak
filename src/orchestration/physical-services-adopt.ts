/**
 * PB-034: explicit PB-021 adoption of a validated physical-services result.
 *
 * The specialist never writes canonical evidence. After the caller has
 * validated its result against the assignment (validatePhysicalServicesResult),
 * this helper appends to the PB-021 store, in one transaction: the per-field
 * task assignment, every supplied source (the candidates' sources and any
 * holding source), the facts, one evidence item per candidate, and the
 * packet itself (its conflicts are lifted by the store).
 *
 * Decisions (the PB-032 rules, applied here):
 *
 *   - Evidence IDs are PB-027's own. When the store already holds an item
 *     with that ID (the driver adopted PB-027's proposals first, as the
 *     fixture run does), that stored item is reused unchanged after checking
 *     it carries the same fact for the same field; only an item the store
 *     lacks is created here. Adopt PB-027's proposals BEFORE the agent
 *     result: an item created here carries this helper's rationale and
 *     recordedAt, and a later append of the stage's version of the same ID
 *     would collide.
 *   - A holding source (an `unavailable` packet's source) is stored as a
 *     source record with no fact; the packet cites it, which is what the
 *     export schema and claim verification need.
 *   - `recordedAt` is required and never defaulted to the wall clock.
 *   - The result is validated again here, so a tampered or mismatched result
 *     is rejected before any write. A repeat adoption writes nothing.
 *   - No assessments sidecar: these are site facts, not legal controls.
 */
import { EvidenceItem } from '../schemas/evidence.js';
import { IsoDate } from '../schemas/project-input.js';
import { appendEvidence, readEvidenceStore } from '../evidence/store.js';
import { canonicalJson } from './task-artifacts.js';
import {
  PhysicalServicesAssignment,
  physicalServicesSources,
  validatePhysicalServicesResult,
} from './physical-services.js';

export interface AdoptPhysicalServicesOptions {
  /** Required; never defaulted to wall clock. Stamped on evidence created here. */
  recordedAt: IsoDate;
}

export type PhysicalServicesAdoption = {
  evidence: { relativePath: string; batchId: string; repeated: boolean };
  /** Every evidence ID the packet now rests on, in assignment order. */
  evidenceIds: string[];
  /** The subset that already existed in the store and was reused unchanged. */
  reusedEvidenceIds: string[];
};

/**
 * Append a validated physical-services result to the PB-021 store. Throws
 * before any write when the result does not validate against the assignment
 * or disagrees with evidence already stored.
 */
export function adoptPhysicalServicesResult(
  workspacePath: string,
  /** The workspace task; the assignment's task ID is the per-field one. */
  taskId: string,
  assignmentInput: unknown,
  resultInput: unknown,
  options: AdoptPhysicalServicesOptions,
): PhysicalServicesAdoption {
  if (!options || typeof options.recordedAt !== 'string' || options.recordedAt.trim() === '') {
    throw new Error(
      'adoptPhysicalServicesResult requires options with a non-empty recordedAt date.',
    );
  }
  const recordedAt = IsoDate.parse(options.recordedAt);
  const assignment = PhysicalServicesAssignment.parse(assignmentInput);
  const result = validatePhysicalServicesResult(assignment, resultInput);
  const fieldId = assignment.task.catalogRowId!;

  const stored = readEvidenceStore(workspacePath, taskId);
  const storedEvidence = new Map(stored.evidence.map((item) => [item.evidenceId, item]));
  const evidence: EvidenceItem[] = [];
  const reusedEvidenceIds: string[] = [];
  for (const item of assignment.evidence) {
    const prior = storedEvidence.get(item.evidenceId);
    if (prior !== undefined) {
      if (prior.subjectId !== fieldId || canonicalJson(prior.fact) !== canonicalJson(item.fact)) {
        throw new Error(
          `Physical-services adoption rejected: stored evidence ${item.evidenceId} does not carry the assignment's fact for ${fieldId}`,
        );
      }
      evidence.push(prior);
      reusedEvidenceIds.push(item.evidenceId);
      continue;
    }
    evidence.push(
      EvidenceItem.parse({
        evidenceId: item.evidenceId,
        subjectId: fieldId,
        fact: item.fact,
        confidence: 'medium',
        confidenceRationale:
          `${item.source.authority} source per the PB-027 outcome; adopted from the validated ` +
          'physical-services packet. Proposals are unverified assertions.',
        recordedAt,
      }),
    );
  }

  const appended = appendEvidence(workspacePath, {
    taskId,
    assignments: [assignment.task],
    sources: physicalServicesSources(assignment),
    facts: assignment.evidence.map((item) => item.fact),
    evidence,
    packets: [result.packet],
  });
  return {
    evidence: {
      relativePath: appended.relativePath,
      batchId: appended.batchId,
      repeated: appended.repeated,
    },
    evidenceIds: evidence.map((item) => item.evidenceId),
    reusedEvidenceIds,
  };
}
