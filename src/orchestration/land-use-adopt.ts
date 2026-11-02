/**
 * PB-032: explicit PB-021 adoption of a validated land-use result.
 *
 * The land-use specialist never writes canonical evidence. After the caller
 * has validated its result against the assignment (validateLandUseResult),
 * this helper appends to the PB-021 store, in one transaction: the task
 * assignment, every supplied source and fact, one evidence item per supplied
 * candidate, and the packet itself (its conflicts are lifted by the store).
 * Then it publishes the assessments (treatment and effective date per
 * evidence ID), which PB-021's EvidenceBatch cannot hold, as a hash-bound
 * sidecar artifact under research/land-use/.
 *
 * Decisions:
 *
 *   - Evidence IDs are the stages' own. When the store already holds an item
 *     with that ID (the driver adopted PB-028's or PB-029's proposals first,
 *     as scripts/demo-fixture-run.mjs does), that stored item is reused
 *     unchanged after checking it carries the same fact for the same field;
 *     only an item the store lacks is created here. Adopt the stage proposals
 *     BEFORE the land-use result: an item created here carries this helper's
 *     rationale and recordedAt, and a later append of the stage's version of
 *     the same ID would collide.
 *   - The evidence transaction is written first, because the store is the
 *     canonical, fail-closed write; the sidecar is deterministic and is
 *     republished unchanged on a repeat. Both report `repeated`.
 *   - `recordedAt` is required and never defaulted to the wall clock, like the
 *     lookup stages' `retrievedOn`.
 *   - The result is validated again here, so a tampered or mismatched result
 *     is rejected before any write.
 */
import { readdirSync } from 'node:fs';
import { z } from 'zod';
import { EvidenceItem } from '../schemas/evidence.js';
import { Id, IsoDate } from '../schemas/project-input.js';
import { RequestId } from '../schemas/research-request.js';
import { appendEvidence, readEvidenceStore } from '../evidence/store.js';
import {
  artifactHash,
  artifactPath,
  canonicalJson,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { LandUseAssessment, LandUseAssignment, validateLandUseResult } from './land-use.js';

export const LAND_USE_ASSESSMENTS_DIR = 'research/land-use';

const LandUseAssessmentsArtifact = z.strictObject({
  formatVersion: z.literal('land-use-assessments-1'),
  taskId: RequestId,
  assignmentTaskId: Id,
  packetId: Id,
  catalogRowId: Id,
  assignmentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  assessments: z.array(LandUseAssessment),
  requiresLegalCounsel: z.boolean(),
  recordedAt: IsoDate,
});
export type LandUseAssessmentsArtifact = z.infer<typeof LandUseAssessmentsArtifact>;

export interface AdoptLandUseOptions {
  /** Required; never defaulted to wall clock. Stamped on evidence created here. */
  recordedAt: IsoDate;
}

export type LandUseAdoption = {
  evidence: { relativePath: string; batchId: string; repeated: boolean };
  assessments: { relativePath: string; path: string; repeated: boolean };
  /** Every evidence ID the packet now rests on, in assignment order. */
  evidenceIds: string[];
  /** The subset that already existed in the store and was reused unchanged. */
  reusedEvidenceIds: string[];
};

/**
 * Append a validated land-use result to the PB-021 store and publish its
 * assessments sidecar. Throws before any write when the result does not
 * validate against the assignment or disagrees with evidence already stored.
 */
export function adoptLandUseResult(
  workspacePath: string,
  /** The workspace task; the assignment's task ID is the per-field one. */
  taskId: string,
  assignmentInput: unknown,
  resultInput: unknown,
  options: AdoptLandUseOptions,
): LandUseAdoption {
  if (!options || typeof options.recordedAt !== 'string' || options.recordedAt.trim() === '') {
    throw new Error('adoptLandUseResult requires options with a non-empty recordedAt date.');
  }
  const recordedAt = IsoDate.parse(options.recordedAt);
  const assignment = LandUseAssignment.parse(assignmentInput);
  const result = validateLandUseResult(assignment, resultInput);
  const fieldId = assignment.task.catalogRowId!;
  const { root } = readTaskContext(workspacePath, taskId);

  const stored = readEvidenceStore(workspacePath, taskId);
  const storedEvidence = new Map(stored.evidence.map((item) => [item.evidenceId, item]));
  const evidence: EvidenceItem[] = [];
  const reusedEvidenceIds: string[] = [];
  for (const item of assignment.evidence) {
    const evidenceId = item.assessment.evidenceId;
    const prior = storedEvidence.get(evidenceId);
    if (prior !== undefined) {
      if (prior.subjectId !== fieldId || canonicalJson(prior.fact) !== canonicalJson(item.fact)) {
        throw new Error(
          `Land-use adoption rejected: stored evidence ${evidenceId} does not carry the assignment's fact for ${fieldId}`,
        );
      }
      evidence.push(prior);
      reusedEvidenceIds.push(evidenceId);
      continue;
    }
    evidence.push(
      EvidenceItem.parse({
        evidenceId,
        subjectId: fieldId,
        fact: item.fact,
        confidence: 'medium',
        confidenceRationale:
          `${item.assessment.treatment} per the PB-032 assignment; adopted from the validated ` +
          'land-use packet. Proposals are unverified assertions.',
        recordedAt,
      }),
    );
  }
  const sources = [
    ...new Map(assignment.evidence.map((item) => [item.source.sourceId, item.source])).values(),
  ];

  const appended = appendEvidence(workspacePath, {
    taskId,
    assignments: [assignment.task],
    sources,
    facts: assignment.evidence.map((item) => item.fact),
    evidence,
    packets: [result.packet],
  });

  const bytes = canonicalJson({
    formatVersion: 'land-use-assessments-1',
    taskId,
    assignmentTaskId: assignment.task.taskId,
    packetId: result.packet.packetId,
    catalogRowId: fieldId,
    assignmentSha256: result.assignmentSha256,
    assessments: result.assessments,
    requiresLegalCounsel: result.requiresLegalCounsel,
    recordedAt,
  } satisfies LandUseAssessmentsArtifact);
  const relativePath = `${LAND_USE_ASSESSMENTS_DIR}/assessments-${artifactHash(bytes)}.json`;
  const published = publishArtifactOnce(root, relativePath, bytes);

  return {
    evidence: {
      relativePath: appended.relativePath,
      batchId: appended.batchId,
      repeated: appended.repeated,
    },
    assessments: { relativePath, path: published.path, repeated: published.repeated },
    evidenceIds: evidence.map((item) => item.evidenceId),
    reusedEvidenceIds,
  };
}

/**
 * Every assessments sidecar for the task, verified, with one map from evidence
 * ID to assessment. Export and verification read treatment and effective date
 * from here; the sidecar is the permanent home (decided November 1), because
 * adoption reuses the stages' stored evidence items unchanged and the store is
 * append-only, so those items can never carry an assessment themselves.
 * Sidecars that disagree about one evidence ID are an error.
 */
export function listLandUseAssessments(
  workspacePath: string,
  taskId: string,
): {
  artifacts: { relativePath: string; artifact: LandUseAssessmentsArtifact }[];
  byEvidenceId: Map<string, LandUseAssessment>;
} {
  const { root } = readTaskContext(workspacePath, taskId);
  const artifacts: { relativePath: string; artifact: LandUseAssessmentsArtifact }[] = [];
  const byEvidenceId = new Map<string, LandUseAssessment>();
  let names: string[] = [];
  try {
    names = readdirSync(artifactPath(root, LAND_USE_ASSESSMENTS_DIR)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const name of names) {
    if (!/^assessments-[a-f0-9]{64}\.json$/.test(name)) continue;
    const relativePath = `${LAND_USE_ASSESSMENTS_DIR}/${name}`;
    const artifact = readLandUseAssessments(workspacePath, taskId, relativePath);
    artifacts.push({ relativePath, artifact });
    for (const assessment of artifact.assessments) {
      const prior = byEvidenceId.get(assessment.evidenceId);
      if (prior !== undefined && canonicalJson(prior) !== canonicalJson(assessment)) {
        throw new Error(
          `land-use assessments disagree for evidence ${assessment.evidenceId} (${relativePath})`,
        );
      }
      byEvidenceId.set(assessment.evidenceId, assessment);
    }
  }
  return { artifacts, byEvidenceId };
}

/** Read and verify a published assessments sidecar. */
export function readLandUseAssessments(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): LandUseAssessmentsArtifact {
  const { root } = readTaskContext(workspacePath, taskId);
  const artifact = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/land-use\/assessments-([a-f0-9]{64})\.json$/,
    LandUseAssessmentsArtifact,
  );
  if (artifact.taskId !== taskId) throw new Error('land-use assessments artifact task mismatch');
  return artifact;
}
