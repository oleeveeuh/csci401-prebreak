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
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ConflictRecord,
  type EvidenceItem,
  type ProposedFact,
  type SourceRecord,
} from '../schemas/evidence.js';
import { appendEvidence, evidenceRecordId, readEvidenceStore } from '../evidence/store.js';
import type { SourceExportMetadata } from '../evidence/store.js';
import { LEAD_PACKETS_DIR } from './lead-state.js';
import { parseResearchPacket, type ResearchPacket } from '../schemas/research-packet.js';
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

export type SiteParcelResultInput = {
  kind: 'site-parcel-result';
  /**
   * EvidenceBatch produced by siteParcelProposals(result, support, artifacts,
   * artifactPaths). The caller maps the raw SiteParcelResearchResult → batch
   * before ingestion; this module owns only the PB-021 write.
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

export type SavedPacketsInput = {
  kind: 'saved-packets';
  /** Parsed and validated ResearchPackets to ingest as a single atomic batch. */
  packets: ResearchPacket[];
};

export type IngestInput =
  | StageProposalsInput
  | LandUseResultInput
  | PhysicalServicesResultInput
  | DocumentResearchResultInput
  | PlanningHistoryResultInput
  | SiteParcelResultInput
  | CaseScoutResultInput
  | SavedPacketsInput;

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

export type SiteParcelResultIngestResult = {
  kind: 'site-parcel-result';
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

export type SavedPacketsIngestResult = {
  kind: 'saved-packets';
  relativePath: string;
  batchId: string;
  repeated: boolean;
  /** ConflictRecords present in the stored state after this write. */
  conflicts: ConflictRecord[];
};

export type IngestResult =
  | StageProposalsIngestResult
  | LandUseResultIngestResult
  | PhysicalServicesResultIngestResult
  | DocumentResearchResultIngestResult
  | PlanningHistoryResultIngestResult
  | SiteParcelResultIngestResult
  | CaseScoutResultIngestResult
  | SavedPacketsIngestResult;

/**
 * Append one research batch to the PB-021 evidence store for the given task.
 *
 * For 'stage-proposals', 'document-research-result', 'planning-history-result',
 * 'site-parcel-result', and 'case-scout-result': calls appendEvidence and
 * returns the result plus ConflictRecords now held in the store.
 *
 * For 'land-use-result': reads the store to verify the assignment's evidence
 * IDs are already present (throws PreconditionError if any are missing), then
 * calls adoptLandUseResult.
 *
 * For 'physical-services-result': reads the store to verify the assignment's
 * evidence IDs (PB-027 proposals) are already present (throws PreconditionError
 * if any are missing), then calls adoptPhysicalServicesResult.
 *
 * For 'saved-packets': merges all packet sources, facts, evidence, and
 * conflicts into one deterministic batch and writes it atomically. Packet
 * conflict.evidenceIds are factIds within the same packet; they are mapped to
 * stored evidence IDs before writing. An unknown factId throws before any
 * write occurs.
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

  if (input.kind === 'site-parcel-result') {
    const result = appendEvidence(workspacePath, input.proposals);
    return {
      kind: 'site-parcel-result',
      relativePath: result.relativePath,
      batchId: result.batchId,
      repeated: result.repeated,
      conflicts: result.state.conflicts,
    };
  }

  if (input.kind === 'saved-packets') {
    const allSources: SourceRecord[] = [];
    const allFacts: ProposedFact[] = [];
    const allEvidence: EvidenceItem[] = [];
    const allConflicts: ConflictRecord[] = [];

    const allPackets: ResearchPacket[] = [];
    const allExportSources: ReturnType<typeof SourceExportMetadata.parse>[] = [];
    for (const packet of input.packets) {
      // Evidence identity is derived from the fact id, and models reuse
      // deterministic fact ids across attempts ('fact-1'): a retried field's
      // second packet must not collide with the first attempt's stored
      // evidence. Fact ids are scoped to their packet before anything is
      // derived from them, and the stored packet record carries the scoped
      // ids so its passages still match its facts (PB-066 review).
      const scope = (factId: string): string =>
        factId.includes('@') ? factId : `${factId}@${packet.packetId.slice(0, 64)}`;
      const scopedFacts = packet.proposedFacts.map((fact) => ({
        ...fact,
        factId: scope(fact.factId),
      }));
      const scopedPassages = packet.supportingPassages.map((passage) => ({
        ...passage,
        factId: scope(passage.factId),
      }));
      for (const src of packet.sources) {
        allSources.push(src);
        // Explicit public-source metadata: the sponsor output's provenance
        // for every source a finding may cite (PB-066). Derived from the
        // source record itself — never inferred authority.
        allExportSources.push({
          sourceId: src.sourceId,
          output: {
            id: src.sourceId,
            sourceType: src.authority,
            publisher: src.publisher,
            title: src.citation,
            locator: src.url ?? src.citation,
            primary: src.authority === 'primary-document',
          },
        });
      }
      for (const fact of scopedFacts) allFacts.push(fact);

      const factToEvidenceId = new Map<string, string>();
      if (packet.catalogRowId) {
        const confidence = confidenceFromStatus(packet.resolutionStatus);
        const confidenceRationale = `Packet ${packet.packetId}, status ${packet.resolutionStatus}`;

        for (const fact of scopedFacts) {
          const evId = evidenceRecordId('evidence', taskId, { factId: fact.factId });
          factToEvidenceId.set(fact.factId, evId);
          allEvidence.push({
            evidenceId: evId,
            subjectId: packet.catalogRowId,
            fact,
            confidence,
            confidenceRationale,
            recordedAt: packet.producedAt,
          });
        }

        for (const conflict of packet.conflicts) {
          const mappedIds: string[] = [];
          for (const fid of conflict.evidenceIds) {
            const evId = factToEvidenceId.get(scope(fid));
            if (evId === undefined) {
              throw new Error(
                `saved-packets: conflict ${conflict.conflictId} references unknown fact id: ${fid}`,
              );
            }
            mappedIds.push(evId);
          }
          const newConflictId = evidenceRecordId('conflict', taskId, {
            origin: conflict.conflictId,
            packet: packet.packetId,
          });
          allConflicts.push({
            conflictId: newConflictId,
            subjectId: conflict.subjectId,
            evidenceIds: mappedIds,
            description: conflict.description,
            ...(conflict.suggestedResolution !== undefined
              ? { suggestedResolution: conflict.suggestedResolution }
              : {}),
            recordedAt: conflict.recordedAt,
          });
        }
      }
      // The stored packet record carries its conflicts with the MAPPED
      // evidence ids (the store's packet-record invariant), so downstream
      // compilation can cite the packet by id (PB-066).
      allPackets.push({
        ...packet,
        proposedFacts: scopedFacts,
        supportingPassages: scopedPassages,
        conflicts: packet.conflicts.map((conflict) => ({
          ...conflict,
          evidenceIds: conflict.evidenceIds.map(
            (fid) => factToEvidenceId.get(scope(fid)) ?? factToEvidenceId.get(fid) ?? scope(fid),
          ),
        })),
      });
    }

    // Sort for a deterministic batchId regardless of packet iteration order.
    allSources.sort((a, b) => a.sourceId.localeCompare(b.sourceId));
    allFacts.sort((a, b) => a.factId.localeCompare(b.factId));
    allEvidence.sort((a, b) => a.evidenceId.localeCompare(b.evidenceId));
    allConflicts.sort((a, b) => a.conflictId.localeCompare(b.conflictId));

    const result = appendEvidence(workspacePath, {
      taskId,
      sources: allSources,
      facts: allFacts,
      evidence: allEvidence,
      conflicts: allConflicts,
      // The packet records themselves, conflicts mapped, with their task
      // assignments: downstream compilation cites packets by id, so the
      // Lead's packets must reach the evidence store (PB-066). Only
      // field-bound packets are records — the store requires an assignment
      // naming a requested field, and the Lead's acceptance guarantees the
      // field; anonymous packets ingest as evidence only.
      packets: allPackets.filter((packet) => packet.task.catalogRowId !== undefined),
      assignments: allPackets
        .filter((packet) => packet.task.catalogRowId !== undefined)
        .map((packet) => packet.task),
      exportSources: allExportSources,
    });
    return {
      kind: 'saved-packets',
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

// ---------------------------------------------------------------------------
// readSavedPacketsAndIngest
// ---------------------------------------------------------------------------

export type ReadSavedPacketsResult = {
  /** Relative paths of the packet files selected (one per field, latest attempt). */
  selectedFiles: string[];
  relativePath: string;
  batchId: string;
  repeated: boolean;
  /** ConflictRecords present in the stored state after this write. */
  conflicts: ConflictRecord[];
};

/**
 * Read packet files from research/packets/, pick the latest attempt per field
 * (by numeric attempt suffix), parse them all via parseResearchPacket (a
 * malformed file aborts before any write), then ingest all packets as one
 * atomic batch via ingestResearchBatch('saved-packets').
 *
 * Re-ingesting an identical set of packets is idempotent (repeated: true).
 * Multiple attempts of the same field are deduped: only the highest numeric
 * attempt is ingested to avoid manufacturing false conflicts between retries.
 */
export function readSavedPacketsAndIngest(
  workspacePath: string,
  taskId: string,
): ReadSavedPacketsResult {
  const packetsDir = join(workspacePath, LEAD_PACKETS_DIR);
  if (!existsSync(packetsDir)) {
    return { selectedFiles: [], relativePath: '', batchId: '', repeated: false, conflicts: [] };
  }

  const allNames = readdirSync(packetsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name)
    .sort();

  if (allNames.length === 0) {
    return { selectedFiles: [], relativePath: '', batchId: '', repeated: false, conflicts: [] };
  }

  const selectedNames = latestAttemptByField(allNames);

  if (selectedNames.length === 0) {
    return { selectedFiles: [], relativePath: '', batchId: '', repeated: false, conflicts: [] };
  }

  // Parse ALL packets before writing; a malformed file aborts before any write.
  const packets: ResearchPacket[] = [];
  for (const name of selectedNames) {
    const file = `${LEAD_PACKETS_DIR}/${name}`;
    const raw: unknown = JSON.parse(readFileSync(join(workspacePath, file), 'utf8'));
    const packet = parseResearchPacket(raw);
    packets.push(packet);
  }

  const result = ingestResearchBatch(workspacePath, taskId, { kind: 'saved-packets', packets });
  if (result.kind !== 'saved-packets') throw new Error('unexpected result kind');

  return {
    selectedFiles: selectedNames.map((n) => `${LEAD_PACKETS_DIR}/${n}`),
    relativePath: result.relativePath,
    batchId: result.batchId,
    repeated: result.repeated,
    conflicts: result.conflicts,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Map resolutionStatus to EvidenceItem confidence level. */
function confidenceFromStatus(status: string): 'low' | 'medium' | 'high' {
  if (status === 'evidenced') return 'high';
  if (status === 'derived') return 'medium';
  return 'low';
}

/**
 * Given a list of JSON filenames, return one filename per unique field prefix
 * (the part before the last `-N` suffix), keeping only the highest numeric
 * attempt. The result is sorted alphabetically by filename.
 *
 * Example: ['abc-0.json', 'abc-1.json', 'def-0.json'] → ['abc-1.json', 'def-0.json']
 */
function latestAttemptByField(names: string[]): string[] {
  const byPrefix = new Map<string, { name: string; attempt: number }>();
  for (const name of names) {
    const m = /^(.*)-(\d+)\.json$/.exec(name);
    if (!m) continue;
    const prefix = m[1]!;
    const attempt = parseInt(m[2]!, 10);
    const existing = byPrefix.get(prefix);
    if (existing === undefined || attempt > existing.attempt) {
      byPrefix.set(prefix, { name, attempt });
    }
  }
  return [...byPrefix.values()].map((v) => v.name).sort();
}

// ---------------------------------------------------------------------------
// detectAndRecordValueConflicts
// ---------------------------------------------------------------------------

const CONFLICT_TOLERANCE = 1e-9;

type ConflictOutcome =
  | { kind: 'no-conflict' }
  | { kind: 'conflict'; evidenceIds: string[]; description: string }
  | { kind: 'indeterminate'; evidenceIds: string[]; reason: string };

function detectGroupConflict(items: EvidenceItem[]): ConflictOutcome {
  if (items.length < 2) return { kind: 'no-conflict' };

  const withNorm = items.filter((i) => i.fact.normalizedValue !== undefined);
  const withoutNorm = items.filter((i) => i.fact.normalizedValue === undefined);

  if (withNorm.length > 0 && withoutNorm.length > 0) {
    return {
      kind: 'indeterminate',
      evidenceIds: items.map((i) => i.evidenceId),
      reason: 'mixed normalizedValue presence: some items have normalizedValue, others do not',
    };
  }

  if (withNorm.length >= 2) {
    const units = [...new Set(withNorm.map((i) => i.fact.normalizedValue!.unit))];
    if (units.length > 1) {
      return {
        kind: 'indeterminate',
        evidenceIds: withNorm.map((i) => i.evidenceId),
        reason: `incompatible units: ${units.join(', ')}`,
      };
    }
    const unit = units[0]!;
    const ref = withNorm[0]!.fact.normalizedValue!.numeric;
    if (
      withNorm.every((i) => Math.abs(i.fact.normalizedValue!.numeric - ref) < CONFLICT_TOLERANCE)
    ) {
      return { kind: 'no-conflict' };
    }
    const values = withNorm.map((i) => `${i.fact.normalizedValue!.numeric} ${unit}`);
    return {
      kind: 'conflict',
      evidenceIds: withNorm.map((i) => i.evidenceId),
      description: `Normalized value mismatch: ${values.join(' vs ')}`,
    };
  }

  // withoutNorm.length >= 2: compare raw string values (trimmed, case-insensitive).
  const ref = withoutNorm[0]!.fact.value.trim().toLowerCase();
  if (withoutNorm.every((i) => i.fact.value.trim().toLowerCase() === ref)) {
    return { kind: 'no-conflict' };
  }
  const values = withoutNorm.map((i) => `"${i.fact.value}"`);
  return {
    kind: 'conflict',
    evidenceIds: withoutNorm.map((i) => i.evidenceId),
    description: `Value mismatch: ${values.join(' vs ')}`,
  };
}

export type ConflictDetectionResult = {
  newConflicts: ConflictRecord[];
  relativePath?: string;
  batchId?: string;
  repeated: boolean;
};

/**
 * Compare all EvidenceItems in the store grouped by subjectId.  Within each
 * group, items whose normalizedValue.numeric agrees within CONFLICT_TOLERANCE
 * are not a conflict.  Incompatible units, or a mix of items with and without
 * normalizedValue, produce an "indeterminate" ConflictRecord whose description
 * explains why (never a silent winner).  Detected conflicts are appended to the
 * store; re-running with the same evidence state returns repeated: true.
 */
export function detectAndRecordValueConflicts(
  workspacePath: string,
  taskId: string,
  recordedAt: string,
): ConflictDetectionResult {
  const state = readEvidenceStore(workspacePath, taskId);

  const bySubject = new Map<string, EvidenceItem[]>();
  for (const item of state.evidence) {
    const list = bySubject.get(item.subjectId) ?? [];
    list.push(item);
    bySubject.set(item.subjectId, list);
  }

  const newConflicts: ConflictRecord[] = [];
  for (const [subjectId, items] of bySubject.entries()) {
    const outcome = detectGroupConflict(items);
    if (outcome.kind === 'no-conflict') continue;

    const sortedIds = [...outcome.evidenceIds].sort();
    const conflictId = evidenceRecordId('conflict', taskId, {
      type: outcome.kind,
      evidenceIds: sortedIds,
    });
    const description =
      outcome.kind === 'conflict' ? outcome.description : `Indeterminate: ${outcome.reason}`;

    newConflicts.push({
      conflictId,
      subjectId,
      evidenceIds: sortedIds,
      description,
      recordedAt,
    });
  }

  if (newConflicts.length === 0) {
    return { newConflicts: [], repeated: false };
  }

  const result = appendEvidence(workspacePath, { taskId, conflicts: newConflicts });
  return {
    newConflicts,
    relativePath: result.relativePath,
    batchId: result.batchId,
    repeated: result.repeated,
  };
}

// ---------------------------------------------------------------------------
// recordConflictResolution
// ---------------------------------------------------------------------------

export type ConflictResolutionInput = {
  resolvedBy: string;
  decisionBasis: string;
  resolvedAt: string;
  retainedCandidateIds?: string[];
};

export type RecordResolutionResult = {
  resolutionId: string;
  relativePath: string;
  batchId: string;
  repeated: boolean;
};

/**
 * Returns the deterministic resolution-record ID for a given conflict.
 * Pass this to store lookups after calling recordConflictResolution.
 */
export function conflictResolutionId(taskId: string, conflictId: string): string {
  return evidenceRecordId('conflict', taskId, { resolution: conflictId });
}

/**
 * Record a resolution decision for an existing conflict.  The original
 * ConflictRecord is never modified; instead a new record keyed by
 * conflictResolutionId(taskId, conflictId) is appended with the resolution
 * fields.  Calling twice with identical arguments is idempotent (repeated:
 * true); calling twice with different arguments throws "record identity
 * collision".
 */
export function recordConflictResolution(
  workspacePath: string,
  taskId: string,
  conflictId: string,
  resolution: ConflictResolutionInput,
): RecordResolutionResult {
  const state = readEvidenceStore(workspacePath, taskId);

  const original = state.conflicts.find((c) => c.conflictId === conflictId);
  if (original === undefined) {
    throw new Error(`conflict not found: ${conflictId}`);
  }

  if (resolution.retainedCandidateIds !== undefined) {
    const evidenceSet = new Set(original.evidenceIds);
    const invalid = resolution.retainedCandidateIds.filter((id) => !evidenceSet.has(id));
    if (invalid.length > 0) {
      throw new Error(`retainedCandidateIds not in conflict evidenceIds: ${invalid.join(', ')}`);
    }
  }

  const resolutionId = conflictResolutionId(taskId, conflictId);

  const resolved: ConflictRecord = {
    conflictId: resolutionId,
    subjectId: original.subjectId,
    evidenceIds: original.evidenceIds,
    description: original.description,
    ...(original.suggestedResolution !== undefined
      ? { suggestedResolution: original.suggestedResolution }
      : {}),
    recordedAt: original.recordedAt,
    resolvedBy: resolution.resolvedBy,
    decisionBasis: resolution.decisionBasis,
    resolvedAt: resolution.resolvedAt,
    ...(resolution.retainedCandidateIds !== undefined
      ? { retainedCandidateIds: resolution.retainedCandidateIds }
      : {}),
  };

  const result = appendEvidence(workspacePath, { taskId, conflicts: [resolved] });
  return {
    resolutionId,
    relativePath: result.relativePath,
    batchId: result.batchId,
    repeated: result.repeated,
  };
}
