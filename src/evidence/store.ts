/** PB-021: append-only proposed evidence, never automatic verification/adoption. */
import { closeSync, existsSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { SourceRecord, ProposedFact, EvidenceItem, ConflictRecord } from '../schemas/evidence.js';
import { parseResearchPacket, ResearchPacket, ResearchTask } from '../schemas/research-packet.js';
import { AuthorityLevel } from '../schemas/field-catalog.js';
import { OutputSource } from '../schemas/output.js';
import { RequestId, type ResearchRequest } from '../schemas/research-request.js';
import type {
  NormalizedError,
  DiagnosticEvent as DiagnosticEventType,
} from '../schemas/diagnostics.js';
import {
  emitEvent,
  normalizeFailure,
  type DiagnosticRecorder,
} from '../orchestration/diagnostics.js';
import {
  artifactHash,
  artifactPath,
  canonicalJson,
  publishArtifact,
  readArtifactBytes,
  readTaskContext,
} from '../orchestration/task-artifacts.js';

/** Deliberate public metadata, separate from internal authority classification. */
export const SourceExportMetadata = z.strictObject({
  sourceId: z.string().min(1).max(128),
  output: OutputSource,
  authorityLevel: AuthorityLevel.optional(),
});
export const EvidenceBatch = z.strictObject({
  taskId: RequestId,
  assignments: z.array(ResearchTask).default([]),
  sources: z.array(SourceRecord).default([]),
  facts: z.array(ProposedFact).default([]),
  evidence: z.array(EvidenceItem).default([]),
  conflicts: z.array(ConflictRecord).default([]),
  packets: z.array(ResearchPacket).default([]),
  exportSources: z.array(SourceExportMetadata).default([]),
});
export type EvidenceState = z.infer<typeof EvidenceBatch>;

export function evidenceRecordId(
  kind: 'source' | 'fact' | 'evidence' | 'conflict' | 'packet' | 'assignment',
  taskId: string,
  identity: unknown,
): string {
  RequestId.parse(taskId);
  return `${kind}-${artifactHash(canonicalJson({ taskId, identity }))}`;
}

function mergeRecords<T>(before: T[], added: T[], id: (record: T) => string): T[] {
  const records = new Map<string, T>();
  for (const record of [...before, ...added]) {
    const key = id(record);
    const prior = records.get(key);
    if (prior !== undefined && canonicalJson(prior) !== canonicalJson(record))
      throw new Error(`record identity collision: ${key}`);
    records.set(key, record);
  }
  return [...records.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, record]) => record);
}

function mergeState(before: EvidenceState, added: EvidenceState): EvidenceState {
  if (before.taskId !== added.taskId) throw new Error('evidence task mismatch');
  return {
    taskId: before.taskId,
    assignments: mergeRecords(before.assignments, added.assignments, (r) => r.taskId),
    sources: mergeRecords(before.sources, added.sources, (r) => r.sourceId),
    facts: mergeRecords(before.facts, added.facts, (r) => r.factId),
    evidence: mergeRecords(before.evidence, added.evidence, (r) => r.evidenceId),
    conflicts: mergeRecords(before.conflicts, added.conflicts, (r) => r.conflictId),
    packets: mergeRecords(before.packets, added.packets, (r) => r.packetId),
    exportSources: mergeRecords(before.exportSources, added.exportSources, (r) => r.sourceId),
  };
}

/** Lift nested records into the shared index without changing their meaning. */
function normalizeBatch(input: unknown): EvidenceState {
  const batch = EvidenceBatch.parse(input);
  batch.packets = batch.packets.map(parseResearchPacket);
  batch.sources.push(...batch.packets.flatMap((p) => p.sources));
  batch.facts.push(
    ...batch.packets.flatMap((p) => p.proposedFacts),
    ...batch.evidence.map((e) => e.fact),
  );
  batch.conflicts.push(...batch.packets.flatMap((p) => p.conflicts));
  return mergeState(EvidenceBatch.parse({ taskId: batch.taskId }), batch);
}

/** The store accepts requested catalog subjects; free-form question ledgers remain separate. */
function validateState(state: EvidenceState, request: ResearchRequest): void {
  if (state.taskId !== request.taskId) throw new Error('evidence task mismatch');
  const selected = new Set(request.requestedFieldIds);
  const sources = new Map(state.sources.map((r) => [r.sourceId, r]));
  const facts = new Map(state.facts.map((r) => [r.factId, r]));
  const evidence = new Map(state.evidence.map((r) => [r.evidenceId, r]));
  const assignments = new Map(state.assignments.map((r) => [r.taskId, r]));
  for (const assignment of state.assignments)
    if (!assignment.catalogRowId || !selected.has(assignment.catalogRowId))
      throw new Error('assignment must name a requested field');
  for (const fact of state.facts)
    if (!sources.has(fact.sourceId)) throw new Error(`unknown fact source: ${fact.sourceId}`);
  for (const item of state.evidence) {
    if (!selected.has(item.subjectId))
      throw new Error('evidence subject is outside requested scope');
    if (canonicalJson(facts.get(item.fact.factId)) !== canonicalJson(item.fact))
      throw new Error('evidence fact mismatch');
  }
  for (const conflict of state.conflicts) {
    if (!selected.has(conflict.subjectId))
      throw new Error('conflict subject is outside requested scope');
    if (new Set(conflict.evidenceIds).size !== conflict.evidenceIds.length)
      throw new Error('conflict repeats evidence');
    for (const id of conflict.evidenceIds)
      if (evidence.get(id)?.subjectId !== conflict.subjectId)
        throw new Error(`unknown or mismatched conflict evidence: ${id}`);
  }
  for (const packet of state.packets) {
    parseResearchPacket(packet);
    const assignment = assignments.get(packet.task.taskId);
    if (!assignment || canonicalJson(assignment) !== canonicalJson(packet.task))
      throw new Error('packet has no matching task assignment');
    if (packet.catalogRowId !== assignment.catalogRowId)
      throw new Error('packet field differs from its assignment');
    for (const passage of packet.supportingPassages) {
      const fact = facts.get(passage.factId);
      if (
        !fact ||
        fact.sourceId !== passage.sourceId ||
        fact.supportingPassage !== passage.passage ||
        fact.supportingLocator !== passage.locator
      )
        throw new Error('packet supporting passage disagrees with fact provenance');
    }
    for (const conflict of packet.conflicts)
      if (conflict.subjectId !== packet.catalogRowId)
        throw new Error('packet conflict field mismatch');
  }
  for (const metadata of state.exportSources) {
    const source = sources.get(metadata.sourceId);
    if (
      !source ||
      metadata.output.id !== source.sourceId ||
      metadata.output.publisher !== source.publisher
    )
      throw new Error('public source metadata does not match internal source identity/publisher');
  }
}

const Transaction = z.strictObject({
  formatVersion: z.literal('evidence-store-1'),
  sequence: z.number().int().positive(),
  previousSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  batchId: z.string().regex(/^[a-f0-9]{64}$/),
  batch: EvidenceBatch,
});
const STORE = 'evidence/store-1';

function loadStore(root: string, request: ResearchRequest) {
  let state = EvidenceBatch.parse({ taskId: request.taskId });
  let previousSha256: string | null = null;
  const commits: { batchId: string; relativePath: string }[] = [];
  if (!existsSync(artifactPath(root, STORE))) return { state, previousSha256, commits };
  const directory = artifactPath(root, `${STORE}/transactions`);
  if (!existsSync(directory)) return { state, previousSha256, commits };
  const files = readdirSync(directory)
    .filter((name) => !name.endsWith('.tmp'))
    .sort();
  if (files.length > 10_000) throw new Error('evidence store exceeds initial transaction limit');
  for (const file of files) {
    const match = /^(\d{8})-([a-f0-9]{64})\.json$/.exec(file);
    if (!match) throw new Error('unexpected evidence transaction file');
    const relativePath = `${STORE}/transactions/${file}`;
    const bytes = readArtifactBytes(root, relativePath);
    const hash = artifactHash(bytes);
    if (hash !== match[2]) throw new Error('evidence transaction hash mismatch');
    const transaction = Transaction.parse(JSON.parse(bytes.toString('utf8')));
    if (
      transaction.sequence !== commits.length + 1 ||
      Number(match[1]) !== transaction.sequence ||
      transaction.previousSha256 !== previousSha256
    )
      throw new Error('evidence transaction chain mismatch');
    if (transaction.requestSha256 !== artifactHash(canonicalJson(request)))
      throw new Error('evidence request baseline mismatch');
    const batch = normalizeBatch(transaction.batch);
    if (transaction.batchId !== artifactHash(canonicalJson(batch)))
      throw new Error('evidence batch hash mismatch');
    state = mergeState(state, batch);
    validateState(state, request);
    previousSha256 = hash;
    commits.push({ batchId: transaction.batchId, relativePath });
  }
  return { state, previousSha256, commits };
}

export function readEvidenceStore(workspacePath: string, taskId: string): EvidenceState {
  return readEvidenceStoreFromContext(readTaskContext(workspacePath, taskId), taskId);
}

/**
 * Same read against an already-validated task context, so chained stages
 * (PB-038) do not re-read and re-validate the whole workspace per artifact.
 */
export function readEvidenceStoreFromContext(
  context: { root: string; request: ResearchRequest },
  taskId: string,
): EvidenceState {
  if (context.request.taskId !== taskId) throw new Error('evidence task mismatch');
  return loadStore(context.root, context.request).state;
}

/**
 * Single-writer lock + immutable transaction; failed writes never replace
 * earlier evidence.
 *
 * The optional recorder (PB-048) records the PB-021 boundary's diagnostic
 * events: append started, committed (with the transaction reference),
 * repeated (an identical batch collapsed onto its original transaction), or
 * failed (with a normalized evidence-store-failed error). The store itself
 * stays deterministic; a recorder failure never changes an append's outcome.
 */
export function appendEvidence(
  workspacePath: string,
  input: unknown,
  diagnostics?: DiagnosticRecorder,
) {
  const redactRoots = [resolve(workspacePath)];
  const emit = (
    status: 'started' | 'completed' | 'repeated' | 'failed',
    extra: {
      artifact?: { path: string; sha256?: string };
      error?: NormalizedError;
      detail?: NonNullable<DiagnosticEventType['detail']>;
    } = {},
  ): void => {
    if (diagnostics === undefined) return;
    emitEvent(
      diagnostics,
      {
        severity: status === 'failed' ? 'error' : status === 'started' ? 'debug' : 'info',
        category: 'evidence',
        code: `evidence.append.${status}`,
        status: status === 'repeated' ? 'completed' : status,
        stage: 'evidence-store',
        operation: 'appendEvidence',
        ...(extra.artifact !== undefined ? { artifact: extra.artifact } : {}),
        ...(extra.error !== undefined ? { error: extra.error } : {}),
        ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
        redactRoots,
      },
      () => new Date(),
    );
  };
  emit('started');
  try {
    const batch = normalizeBatch(input);
    const { root, request } = readTaskContext(workspacePath, batch.taskId);
    const lockPath = artifactPath(root, `${STORE}/write.lock`, true);
    // Lock is fail-closed, with no automatic stale-lock stealing.
    const lock = openSync(lockPath, 'wx');
    try {
      const loaded = loadStore(root, request);
      const next = mergeState(loaded.state, batch);
      validateState(next, request);
      const batchId = artifactHash(canonicalJson(batch));
      const prior = loaded.commits.find((commit) => commit.batchId === batchId);
      if (prior) {
        emit('repeated', {
          artifact: { path: prior.relativePath },
          detail: { batchId },
        });
        return { relativePath: prior.relativePath, batchId, repeated: true, state: next };
      }
      const sequence = loaded.commits.length + 1;
      if (sequence > 10_000) throw new Error('evidence transaction limit exceeded');
      const bytes = canonicalJson({
        formatVersion: 'evidence-store-1',
        sequence,
        previousSha256: loaded.previousSha256,
        requestSha256: artifactHash(canonicalJson(request)),
        batchId,
        batch,
      });
      const relativePath = `${STORE}/transactions/${String(sequence).padStart(8, '0')}-${artifactHash(bytes)}.json`;
      publishArtifact(root, relativePath, bytes);
      emit('completed', {
        artifact: { path: relativePath, sha256: artifactHash(bytes) },
        detail: { batchId, sequence },
      });
      return { relativePath, batchId, repeated: false, state: next };
    } finally {
      closeSync(lock);
      unlinkSync(lockPath);
    }
  } catch (cause) {
    if (diagnostics !== undefined) {
      emit('failed', {
        error: normalizeFailure({
          cause,
          stage: 'evidence-store',
          operation: 'appendEvidence',
          // Append-only: failed validation leaves every earlier transaction
          // exactly as it was.
          partialWorkPreserved: true,
          suggestedAction:
            'fix the batch (the validation error names the rule) and re-append; earlier evidence is unchanged',
          redactRoots,
        }),
      });
    }
    throw cause;
  }
}
