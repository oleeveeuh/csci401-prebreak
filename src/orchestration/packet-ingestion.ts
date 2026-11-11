/**
 * PB-039: a thin orchestration layer that sequences PB-021 evidence writes in
 * the correct order for the callers that need explicit coordination.
 *
 * OPEN checklist items after this commit (see PB-039 Trello card):
 *   Item 1 — Full packet validation (task identity, field IDs, statuses, value
 *     kinds, status-specific requirements) is not enforced here; each adopt
 *     helper validates its own contract, but no cross-packet audit runs at
 *     ingestion time.
 *   Item 3 — The PB-019 snapshot guard relies on saveResearchResult throwing
 *     when field-coverage.json is absent; there is no code-level restriction
 *     on ingestResearchBatch callers.
 *   Item 4 — Normalized candidate comparison is not implemented; callers that
 *     need to compare values across packets must do so before ingestion.
 *   Item 6 (partial) — ConflictRecords are stored verbatim and surfaced in
 *     results without modification. The store has no "open/resolved" state
 *     field on ConflictRecord; every stored conflict is implicitly open.
 *   Item 7 and last Verification line — Retaining decision basis and reviewer
 *     trace after resolution requires new fields on ConflictRecord in
 *     evidence.ts (Jin's scope). Proposed fields: resolvedBy (string),
 *     decisionBasis (string), resolvedAt (IsoDate), retainedCandidateIds
 *     (string[]). These fields do not exist in the current schema.
 *
 * First-slice scope note: reading from research/packets/ (the Evidence Merger
 * gap documented in lead-step.ts:10) is deferred; that directory exists but
 * its consumer does not yet exist in this codebase.
 */
import { type ConflictRecord } from '../schemas/evidence.js';
import { appendEvidence, readEvidenceStore } from '../evidence/store.js';
import { adoptLandUseResult, type AdoptLandUseOptions } from './land-use-adopt.js';
import { type LandUseAdoption } from './land-use-adopt.js';
import {
  adoptPhysicalServicesResult,
  type AdoptPhysicalServicesOptions,
  type PhysicalServicesAdoption,
} from './physical-services-adopt.js';
import { type IneligibleProposal } from './case-scout.js';

/**
 * Thrown when a result ingestion is attempted before its stage evidence IDs
 * are present in the store. The caller must ingest stage proposals first.
 */
export class PreconditionError extends Error {
  readonly missingEvidenceIds: string[];
  constructor(missingIds: string[], kind: string = 'land-use') {
    super(
      `${kind} result cannot be ingested: stage evidence IDs not yet in store: ${missingIds.join(', ')}`,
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

export type PhysicalServicesResultInput = {
  kind: 'physical-services-result';
  /** Raw PhysicalServicesAssignment; validated by adoptPhysicalServicesResult. */
  assignment: unknown;
  /** Raw PhysicalServicesResult; validated by adoptPhysicalServicesResult. */
  result: unknown;
  options: AdoptPhysicalServicesOptions;
};

export type DocumentResearchResultInput = {
  kind: 'document-research-result';
  /**
   * EvidenceBatch produced by documentResearchProposals(result, support).
   * The caller maps the raw DocumentResearchResult → batch before ingestion;
   * this module owns only the PB-021 write.
   */
  proposals: unknown;
};

export type PlanningHistoryResultInput = {
  kind: 'planning-history-result';
  /**
   * EvidenceBatch produced by planningHistoryResearchProposals(result, support).
   * The caller maps the raw PlanningHistoryResearchResult → batch before ingestion.
   */
  proposals: unknown;
};

export type CaseScoutResultInput = {
  kind: 'case-scout-result';
  /**
   * proposals from ScoutHandoff produced by scoutProposals(findings, assignment).
   * The caller builds the handoff before ingestion; this module owns the write.
   */
  proposals: unknown;
  /**
   * Pass-through of ineligibleProposals from ScoutHandoff; never written to
   * the store. Surfaced in the ingest result so the caller can log or report.
   */
  ineligibleProposals: IneligibleProposal[];
};

export type IngestInput =
  | StageProposalsInput
  | LandUseResultInput
  | PhysicalServicesResultInput
  | DocumentResearchResultInput
  | PlanningHistoryResultInput
  | CaseScoutResultInput;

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

export type PhysicalServicesResultIngestResult = {
  kind: 'physical-services-result';
  adoption: PhysicalServicesAdoption;
};

export type DocumentResearchResultIngestResult = {
  kind: 'document-research-result';
  relativePath: string;
  batchId: string;
  repeated: boolean;
  /** ConflictRecords present in the stored state after this write. */
  conflicts: ConflictRecord[];
};

export type PlanningHistoryResultIngestResult = {
  kind: 'planning-history-result';
  relativePath: string;
  batchId: string;
  repeated: boolean;
  /** ConflictRecords present in the stored state after this write. */
  conflicts: ConflictRecord[];
};

export type CaseScoutResultIngestResult = {
  kind: 'case-scout-result';
  relativePath: string;
  batchId: string;
  repeated: boolean;
  /** ConflictRecords present in the stored state after this write. */
  conflicts: ConflictRecord[];
  /** Pass-through of the caller's ineligibleProposals; never written to the store. */
  ineligibleProposals: IneligibleProposal[];
};

export type IngestResult =
  | StageProposalsIngestResult
  | LandUseResultIngestResult
  | PhysicalServicesResultIngestResult
  | DocumentResearchResultIngestResult
  | PlanningHistoryResultIngestResult
  | CaseScoutResultIngestResult;

/**
 * Append one research batch to the PB-021 evidence store for the given task.
 *
 * For 'stage-proposals', 'document-research-result', 'planning-history-result',
 * and 'case-scout-result': calls appendEvidence and returns the result plus
 * ConflictRecords now held in the store.
 *
 * For 'land-use-result': reads the store to verify the assignment's evidence
 * IDs are already present (throws PreconditionError if any are missing), then
 * calls adoptLandUseResult.
 *
 * For 'physical-services-result': reads the store to verify the assignment's
 * evidence IDs (PB-027 proposals) are already present (throws PreconditionError
 * if any are missing), then calls adoptPhysicalServicesResult.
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

  if (input.kind === 'land-use-result') {
    const { assignment, result, options } = input;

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
        throw new PreconditionError(missing, 'land-use');
      }
    }

    const adoption = adoptLandUseResult(workspacePath, taskId, assignment, result, options);
    return { kind: 'land-use-result', adoption };
  }

  if (input.kind === 'physical-services-result') {
    const { assignment, result, options } = input;

    const parsed = assignment as { evidence?: Array<{ evidenceId?: string }> };
    const requiredIds: string[] =
      parsed?.evidence?.flatMap((e) => (e?.evidenceId ? [e.evidenceId] : [])) ?? [];

    if (requiredIds.length > 0) {
      const state = readEvidenceStore(workspacePath, taskId);
      const storedIds = new Set(state.evidence.map((item) => item.evidenceId));
      const missing = requiredIds.filter((id) => !storedIds.has(id));
      if (missing.length > 0) {
        throw new PreconditionError(missing, 'physical-services');
      }
    }

    const adoption = adoptPhysicalServicesResult(
      workspacePath,
      taskId,
      assignment,
      result,
      options,
    );
    return { kind: 'physical-services-result', adoption };
  }

  if (input.kind === 'document-research-result') {
    const result = appendEvidence(workspacePath, input.proposals);
    return {
      kind: 'document-research-result',
      relativePath: result.relativePath,
      batchId: result.batchId,
      repeated: result.repeated,
      conflicts: result.state.conflicts,
    };
  }

  if (input.kind === 'planning-history-result') {
    const result = appendEvidence(workspacePath, input.proposals);
    return {
      kind: 'planning-history-result',
      relativePath: result.relativePath,
      batchId: result.batchId,
      repeated: result.repeated,
      conflicts: result.state.conflicts,
    };
  }

  // case-scout-result
  const result = appendEvidence(workspacePath, input.proposals);
  return {
    kind: 'case-scout-result',
    relativePath: result.relativePath,
    batchId: result.batchId,
    repeated: result.repeated,
    conflicts: result.state.conflicts,
    ineligibleProposals: input.ineligibleProposals,
  };
}
