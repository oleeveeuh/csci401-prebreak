/**
 * PB-039: a thin orchestration layer that sequences PB-021 evidence writes in
 * the correct order for the two callers that need explicit coordination:
 * stage-proposal batches (before adoption) and land-use results (after stage
 * proposals are stored).
 *
 * First-slice scope: the caller supplies stage batches and PB-032 results
 * directly. Reading from research/packets/ (the Evidence Merger gap documented
 * in lead-step.ts:10) is deferred; that directory exists but its consumer does
 * not yet exist in this codebase.
 *
 * PB-034 (physical-services) follows the same adopt-after-stage contract but
 * does not share the land-use evidence-ID dependency, so it is called directly
 * from the caller without the precondition check; this module does not wrap it.
 *
 * PB-019 output snapshots (saveResearchResult) are never written here. The
 * caller is responsible for triggering export after ingestion is complete.
 */

import { type ConflictRecord } from '../schemas/evidence.js';
import { appendEvidence, readEvidenceStore } from '../evidence/store.js';
import { adoptLandUseResult, type AdoptLandUseOptions } from './land-use-adopt.js';
import { type LandUseAdoption } from './land-use-adopt.js';

/**
 * Thrown when a land-use result ingestion is attempted before its stage
 * evidence IDs are present in the store. The caller must call
 * ingestResearchBatch with the stage proposals first.
 */
export class PreconditionError extends Error {
  readonly missingEvidenceIds: string[];
  constructor(missingIds: string[]) {
    super(
      `land-use result cannot be ingested: stage evidence IDs not yet in store: ${missingIds.join(', ')}`,
    );
    this.name = 'PreconditionError';
    this.missingEvidenceIds = missingIds;
  }
}

export type StageProposalsInput = {
  kind: 'stage-proposals';
  /** Raw EvidenceBatch object; validated by appendEvidence. */
  proposals: unknown;
};

export type LandUseResultInput = {
  kind: 'land-use-result';
  /** Raw LandUseAssignment object; validated by adoptLandUseResult. */
  assignment: unknown;
  /** Raw LandUseResult object; validated by adoptLandUseResult. */
  result: unknown;
  options: AdoptLandUseOptions;
};

export type IngestInput = StageProposalsInput | LandUseResultInput;

export type StageProposalsIngestResult = {
  kind: 'stage-proposals';
  relativePath: string;
  batchId: string;
  repeated: boolean;
  /** ConflictRecords present in the stored state after this write. */
  conflicts: ConflictRecord[];
};

export type LandUseResultIngestResult = {
  kind: 'land-use-result';
  adoption: LandUseAdoption;
};

export type IngestResult = StageProposalsIngestResult | LandUseResultIngestResult;

/**
 * Append one research batch to the PB-021 evidence store for the given task.
 *
 * For 'stage-proposals': calls appendEvidence and returns its result plus the
 * ConflictRecords now held in the store.
 *
 * For 'land-use-result': reads the store to verify the assignment's evidence
 * IDs are already present (throws PreconditionError if any are missing), then
 * calls adoptLandUseResult.
 */
export function ingestResearchBatch(
  workspacePath: string,
  taskId: string,
  input: IngestInput,
): IngestResult {
  if (input.kind === 'stage-proposals') {
    const result = appendEvidence(workspacePath, input.proposals);
    return {
      kind: 'stage-proposals',
      relativePath: result.relativePath,
      batchId: result.batchId,
      repeated: result.repeated,
      conflicts: result.state.conflicts,
    };
  }

  // land-use-result: check that the assignment's evidence IDs are in the store.
  // adoptLandUseResult would create them if missing, but that inverts the order
  // and causes a collision when stage proposals are appended later.
  const { assignment, result, options } = input;

  // Parse only what we need to check: the evidence IDs from the assignment.
  // Full validation happens inside adoptLandUseResult.
  const parsed = assignment as { evidence?: Array<{ assessment?: { evidenceId?: string } }> };
  const requiredIds: string[] =
    parsed?.evidence?.flatMap((e) =>
      e?.assessment?.evidenceId ? [e.assessment.evidenceId] : [],
    ) ?? [];

  if (requiredIds.length > 0) {
    const state = readEvidenceStore(workspacePath, taskId);
    const storedIds = new Set(state.evidence.map((item) => item.evidenceId));
    const missing = requiredIds.filter((id) => !storedIds.has(id));
    if (missing.length > 0) {
      throw new PreconditionError(missing);
    }
  }

  const adoption = adoptLandUseResult(workspacePath, taskId, assignment, result, options);
  return { kind: 'land-use-result', adoption };
}
