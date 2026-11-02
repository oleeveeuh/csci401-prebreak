/**
 * PB-035: the Documents and Title Research Agent contracts.
 *
 * The agent interprets supported customer documents — title records, plans,
 * studies, PB-020 extraction segments, and PB-023 OCR pages — for specific
 * requested field IDs, and returns one ResearchPacket per field it addressed.
 * These schemas define the assignment it is bound to and the cross-checks its
 * result must pass before the orchestration will store anything.
 *
 * Application-owned schema. It never imports from the harness.
 *
 * Trust boundary, in contract form: every source a packet cites must be an
 * ASSIGNED stakeholder document (by ID and recorded file hash), and every
 * proposed fact must quote text that the reused PB-020/PB-023 artifacts
 * actually contain at the cited page/line/OCR-page locator. Document text is
 * evidence, never instructions: nothing in these contracts reads a value the
 * document could have influenced (tools, field IDs, document membership,
 * budgets), so document content cannot widen the agent's own scope.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DocumentFormat } from './document-manifest.js';
import { IsoDate, Jurisdiction } from './project-input.js';
import { InputBundleRelativePath, Nonblank, RequestId } from './research-request.js';
import type { ResearchTask } from './research-packet.js';
import { ResearchPacket, validateResearchPacket } from './research-packet.js';
import type { SourceRecord } from './evidence.js';

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');

/** Path shapes of the hash-bound artifacts the assignment may name. */
export const DispatchPlanPath = z
  .string()
  .regex(/^research\/document-work\/dispatch-[a-f0-9]{64}\.json$/);
export const ExtractionSnapshotPath = z
  .string()
  .regex(/^research\/extractions\/extraction-[a-f0-9]{64}\.json$/);
export const OcrSnapshotPath = z.string().regex(/^research\/ocr\/ocr-[a-f0-9]{64}\.json$/);

/** One stakeholder document the agent is assigned, copied from a PB-022 dispatched work item. */
export const AssignedDocument = z.strictObject({
  documentId: RequestId,
  displayName: Nonblank,
  /** Byte-for-byte audit path as the request supplied it. */
  originalPath: InputBundleRelativePath,
  /** The canonical path later stages resolve against. */
  normalizedPath: InputBundleRelativePath,
  format: DocumentFormat,
  sizeBytes: z.number().int().positive(),
  sha256: Sha256Hex,
});
export type AssignedDocument = z.infer<typeof AssignedDocument>;

/** `document-research-assignment-1`: what the Workspace Lead binds the specialist to. */
export const DocumentResearchAssignment = z
  .strictObject({
    formatVersion: z.literal('document-research-assignment-1'),
    taskId: RequestId,
    /** Requested catalog field IDs the agent may research; nothing outside this set is accepted. */
    fieldIds: z.array(RequestId).min(1),
    /** Exactly the documents PB-022 dispatched — the only documents the agent may cite. */
    documents: z.array(AssignedDocument).min(1),
    /** Hash-bound artifacts inside the workspace the agent reads with its `read` tool. */
    artifacts: z.strictObject({
      dispatchPath: DispatchPlanPath,
      extractionPath: ExtractionSnapshotPath,
      /** Present only when PB-023 actually published OCR state for this task. */
      ocrPath: OcrSnapshotPath.nullable(),
    }),
    jurisdictions: z.array(Jurisdiction).min(1),
    /** Retrieval date recorded on every source; required so repeated runs stay comparable. */
    retrievedOn: IsoDate,
    createdAt: IsoDate,
  })
  .superRefine((assignment, ctx) => {
    const fields = new Set<string>();
    assignment.fieldIds.forEach((fieldId, index) => {
      if (fields.has(fieldId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['fieldIds', index],
          message: `duplicate field ID: ${fieldId}`,
        });
      }
      fields.add(fieldId);
    });
    const documents = new Set<string>();
    assignment.documents.forEach((document, index) => {
      if (documents.has(document.documentId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['documents', index, 'documentId'],
          message: `duplicate document ID: ${document.documentId}`,
        });
      }
      documents.add(document.documentId);
    });
  });
export type DocumentResearchAssignment = z.infer<typeof DocumentResearchAssignment>;

/** `document-research-1`: the validated result the specialist returns. */
export const DocumentResearchResult = z
  .strictObject({
    formatVersion: z.literal('document-research-1'),
    taskId: RequestId,
    /** SHA-256 of the canonical assignment this result answers. */
    assignmentSha256: Sha256Hex,
    /** One packet per addressed field; at least one field must be addressed. */
    packets: z.array(ResearchPacket).min(1),
  })
  .superRefine((result, ctx) => {
    const fields = new Set<string>();
    result.packets.forEach((packet, index) => {
      if (packet.catalogRowId === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['packets', index, 'catalogRowId'],
          message: 'a document-research packet must name its catalogRowId',
        });
      } else if (fields.has(packet.catalogRowId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['packets', index, 'catalogRowId'],
          message: `more than one packet for field ${packet.catalogRowId}`,
        });
      }
      if (packet.catalogRowId !== undefined) fields.add(packet.catalogRowId);
    });
  });
export type DocumentResearchResult = z.infer<typeof DocumentResearchResult>;

/** The exact text the reused artifacts store for one locator, and whether OCR flagged it. */
export type LocatedText = { text: string; lowConfidence: boolean };

/**
 * Per assigned document: every locator the reused PB-020/PB-023 artifacts
 * actually contain (`page:<n>`, `line:<n>`, `ocr-page:<n>`). Built by the
 * orchestration from verified reads; the validation below treats it as the
 * only place quotations can come from.
 */
export type DocumentLocatorIndex = ReadonlyMap<string, ReadonlyMap<string, LocatedText>>;

/** Everything the result validator checks against, all derived from verified artifacts. */
export interface DocumentResearchSupport {
  assignment: DocumentResearchAssignment;
  /** Canonical per-field ResearchTask each packet must echo exactly. */
  tasks: ReadonlyMap<string, ResearchTask>;
  /** Canonical per-document SourceRecord each packet must embed exactly (keyed by document ID). */
  sources: ReadonlyMap<string, SourceRecord>;
  locators: DocumentLocatorIndex;
}

/** One violated provenance rule among the issues a rejected result reports. */
export class DocumentResearchValidationError extends Error {
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(`${message}: ${issues.join('; ')}`);
    this.name = 'DocumentResearchValidationError';
  }
}

/** Whitespace-insensitive comparison: PDF text order/spacing is not visual layout. */
export const normalizeQuoted = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Key-order-insensitive JSON comparison, shared with the site-parcel
 * researcher's validator (PB-031). The canonical task and source
 * records are echoed by the model, which may emit keys in any order; equality
 * is about content, never serialization order.
 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Parse `<locator>` out of `document:<id>;sha256:<hash>;<locator>` against one
 * assigned document. The prefix carries the full ID and hash, so it cannot be
 * confused by one document ID being a prefix of another.
 */
function matchLocator(
  locator: string,
  document: AssignedDocument,
): { kind: 'page' | 'line' | 'ocr-page'; position: number } | undefined {
  const prefix = `document:${document.documentId};sha256:${document.sha256};`;
  if (!locator.startsWith(prefix)) return undefined;
  const match = /^(page|line|ocr-page):([1-9][0-9]*)$/.exec(locator.slice(prefix.length));
  if (match === null) return undefined;
  return { kind: match[1] as 'page' | 'line' | 'ocr-page', position: Number(match[2]) };
}

const locatorKey = (kind: string, position: number): string => `${kind}:${position}`;

/**
 * The locator-index key for a full provenance locator, or undefined when the
 * locator does not name this document with the expected shape. The single
 * parser both the validator and the orchestration handoff share, so quotation
 * checking and evidence-confidence assignment can never disagree about what a
 * locator means.
 */
export function locatorKeyFor(locator: string, document: AssignedDocument): string | undefined {
  const matched = matchLocator(locator, document);
  return matched === undefined ? undefined : locatorKey(matched.kind, matched.position);
}

/** The exact document-reference token every citation and locator must carry. */
export const documentRef = (document: { documentId: string; sha256: string }): string =>
  `document:${document.documentId};sha256:${document.sha256}`;

/** Short deterministic hex digest for agent-facing identities (IDs only, never a path). */
export function identityHash(identity: object): string {
  const canonical = JSON.stringify(identity, Object.keys(identity).sort());
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/**
 * Deterministic per-field task ID: the specialist echoes it in each packet's
 * `task`, and the PB-021 handoff registers exactly that assignment. Same task
 * and field => same assignment identity, so repeats collapse instead of
 * accumulating duplicate assignments.
 */
export const documentResearchTaskId = (taskId: string, fieldId: string): string =>
  `document-research-${identityHash({ taskId, fieldId })}`;

/** Deterministic per-field packet ID, for the same repeat-safety reason. */
export const documentResearchPacketId = (taskId: string, fieldId: string): string =>
  `packet-${identityHash({ taskId, fieldId })}`;

/** Deterministic per-document source ID. */
export const documentSourceId = (taskId: string, documentId: string): string =>
  `docsrc-${identityHash({ taskId, documentId })}`;

/**
 * Cross-validate a parsed result against its assignment and the reused
 * artifacts. Runs after `DocumentResearchResult.parse`, which checks shape
 * but not provenance. Throws `DocumentResearchValidationError` listing every
 * violated rule; a rejected result is never published, adopted, or stored.
 *
 * The invariants:
 *  1. one packet per assigned field it addressed, named by catalogRowId;
 *  2. each packet echoes the assignment's canonical task, packet ID, producedAt,
 *     and usage placeholder — measured session usage lives on the run, never in
 *     a packet, so packet identity never varies with the wall clock;
 *  3. every source IS an assigned stakeholder document, in canonical form;
 *  4. a packet that resolves a value anchors it in proposed facts
 *     (requires-document / not-found / unavailable may carry none);
 *  5. every fact quotes the reused artifacts: its locator resolves to an
 *     assigned document's page/line/OCR page, the passage is a verbatim quote
 *     of the text stored there, and the fact value is quoted from the passage;
 *  6. supporting passages mirror the facts exactly one-to-one (PB-021's
 *     provenance rule);
 *  7. conflicts stay conflicts: they cite this packet's facts, which carry
 *     genuinely different values, on the packet's own field;
 *  8. not-found / unavailable / requires-document say what is missing —
 *     absence in the supplied documents is never proof of absence;
 *  9. low-confidence OCR quotations are flagged as limitations;
 * 10. a resolved value is one of the packet's own quoted fact values;
 * 11. fact IDs stay unique across the result; sources are unique per packet,
 *     and because each is the canonical record of one assigned document,
 *     the same document cited by two packets is byte-identical in both.
 */
export function validateDocumentResearchResult(
  candidate: DocumentResearchResult,
  support: DocumentResearchSupport,
): DocumentResearchResult {
  const issues: string[] = [];
  const { assignment, tasks, sources, locators } = support;

  if (candidate.taskId !== assignment.taskId) {
    issues.push(`result is for task ${candidate.taskId}, not ${assignment.taskId}`);
  }
  const canonicalBySourceId = new Map(
    [...sources.values()].map((source) => [source.sourceId, source]),
  );

  const factIds = new Set<string>();

  candidate.packets.forEach((packet, index) => {
    const where = `packet ${index} (${packet.packetId})`;
    // The shared packet contract's own status invariants come first.
    try {
      validateResearchPacket(packet);
    } catch (cause) {
      issues.push(`${where}: ${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    const fieldId = packet.catalogRowId;
    if (fieldId === undefined || !assignment.fieldIds.includes(fieldId)) {
      issues.push(`${where}: field ${fieldId ?? '(none)'} is outside the assignment`);
      return;
    }
    const task = tasks.get(fieldId);
    if (task === undefined || stableStringify(packet.task) !== stableStringify(task)) {
      issues.push(`${where}: task must be the assignment's canonical task for ${fieldId}`);
    }
    if (packet.packetId !== documentResearchPacketId(assignment.taskId, fieldId)) {
      issues.push(
        `${where}: packetId must be ${documentResearchPacketId(assignment.taskId, fieldId)}`,
      );
    }
    // Determinism: the packet is produced by this run, whose clock is the
    // assignment's; a model-chosen timestamp would break repeat identity.
    if (packet.producedAt !== assignment.createdAt) {
      issues.push(
        `${where}: producedAt must be the assignment createdAt (${assignment.createdAt})`,
      );
    }
    // Packet identity must never vary with the wall clock, so usage in a
    // packet is exactly the instructed placeholder; the runtime's measured
    // usage is reported on the run, not inside the proposal.
    if (
      packet.usage.toolCalls !== 0 ||
      packet.usage.elapsedMs !== 0 ||
      packet.usage.inputTokens !== undefined ||
      packet.usage.outputTokens !== undefined ||
      packet.usage.estimatedCostUsd !== undefined
    ) {
      issues.push(
        `${where}: usage must be the {"toolCalls":0,"elapsedMs":0} placeholder; ` +
          'measured session usage is recorded on the run, not the packet',
      );
    }

    // Every source IS an assigned document, embedded exactly as the assignment derives it.
    if (new Set(packet.sources.map((source) => source.sourceId)).size !== packet.sources.length) {
      issues.push(`${where}: repeats a source`);
    }
    const documentBySourceId = new Map<string, AssignedDocument>();
    for (const source of packet.sources) {
      const canonical = canonicalBySourceId.get(source.sourceId);
      if (canonical === undefined) {
        issues.push(`${where}: source ${source.sourceId} is not an assigned stakeholder document`);
        continue;
      }
      const assigned = assignment.documents.find(
        (document) => sources.get(document.documentId) === canonical,
      );
      if (assigned === undefined || stableStringify(source) !== stableStringify(canonical)) {
        issues.push(
          `${where}: source ${source.sourceId} must embed the assigned document exactly ` +
            '(canonical citation, publisher, authority primary-document, retrievedOn)',
        );
        continue;
      }
      documentBySourceId.set(source.sourceId, assigned);
    }

    // A packet that resolves a value must anchor it in quoted document facts.
    // requires-document / not-found / unavailable legitimately carry none:
    // their honesty lives in the limitation rules below.
    if (
      (packet.resolutionStatus === 'evidenced' ||
        packet.resolutionStatus === 'derived' ||
        packet.resolutionStatus === 'conflicting') &&
      packet.proposedFacts.length === 0
    ) {
      issues.push(
        `${where}: a ${packet.resolutionStatus} packet must carry at least one proposed fact`,
      );
    }

    const packetFactIds = new Set<string>();
    for (const fact of packet.proposedFacts) {
      if (packetFactIds.has(fact.factId)) issues.push(`${where}: repeats fact ${fact.factId}`);
      packetFactIds.add(fact.factId);
      if (factIds.has(fact.factId)) {
        issues.push(`fact ${fact.factId} appears in more than one packet`);
      }
      factIds.add(fact.factId);
      if (fact.claimType !== 'document-extract') {
        issues.push(`fact ${fact.factId}: claimType must be document-extract`);
      }
      if (
        fact.derivation !== 'direct-source-quotation' &&
        fact.derivation !== 'source-extracted-value'
      ) {
        issues.push(
          `fact ${fact.factId}: derivation must be direct-source-quotation or source-extracted-value`,
        );
      }
      const assigned = documentBySourceId.get(fact.sourceId);
      if (assigned === undefined) {
        issues.push(`fact ${fact.factId} cites a source outside the packet's assigned documents`);
        continue;
      }
      if (fact.supportingLocator === undefined) {
        issues.push(`fact ${fact.factId} must carry an exact document locator`);
        continue;
      }
      const locatorKey = locatorKeyFor(fact.supportingLocator, assigned);
      const stored =
        locatorKey === undefined ? undefined : locators.get(assigned.documentId)?.get(locatorKey);
      if (stored === undefined) {
        issues.push(
          `fact ${fact.factId}: locator does not resolve into the reused artifacts of ${assigned.documentId}`,
        );
        continue;
      }
      const storedText = normalizeQuoted(stored.text);
      const quoted = normalizeQuoted(fact.supportingPassage);
      if (quoted === '' || !storedText.includes(quoted)) {
        issues.push(
          `fact ${fact.factId}: supporting passage is not a verbatim quote of ${fact.supportingLocator}`,
        );
      } else if (!quoted.includes(normalizeQuoted(fact.value))) {
        issues.push(
          `fact ${fact.factId}: value is not quoted from the fact's own supporting passage`,
        );
      }
      if (stored.lowConfidence && packet.limitations.inputLimitations.length === 0) {
        issues.push(
          `fact ${fact.factId} quotes a low-confidence OCR page; the packet must say so in its limitations`,
        );
      }
    }

    // Supporting passages must mirror the facts exactly one-to-one: every
    // fact carries exactly one passage, no fact is duplicated or skipped
    // (PB-021 checks the same provenance agreement for every passage present).
    if (packet.supportingPassages.length !== packet.proposedFacts.length) {
      issues.push(`${where}: supporting passages must mirror the proposed facts one-to-one`);
    } else {
      const passageCount = new Map<string, number>();
      for (const passage of packet.supportingPassages) {
        passageCount.set(passage.factId, (passageCount.get(passage.factId) ?? 0) + 1);
        const fact = packet.proposedFacts.find((f) => f.factId === passage.factId);
        if (
          fact === undefined ||
          fact.sourceId !== passage.sourceId ||
          fact.supportingPassage !== passage.passage ||
          fact.supportingLocator !== passage.locator
        ) {
          issues.push(`${where}: supporting passage disagrees with fact ${passage.factId}`);
        }
      }
      for (const fact of packet.proposedFacts) {
        if ((passageCount.get(fact.factId) ?? 0) !== 1) {
          issues.push(`${where}: fact ${fact.factId} must have exactly one supporting passage`);
        }
      }
    }

    // Conflicts stay separate: they cite this packet's facts, which disagree.
    for (const conflict of packet.conflicts) {
      if (conflict.subjectId !== fieldId) {
        issues.push(`${where}: conflict ${conflict.conflictId} is not about ${fieldId}`);
      }
      const cited = conflict.evidenceIds.map((id) =>
        packet.proposedFacts.find((fact) => fact.factId === id),
      );
      if (cited.some((fact) => fact === undefined)) {
        issues.push(
          `${where}: conflict ${conflict.conflictId} must cite fact IDs of the same packet`,
        );
        continue;
      }
      if (new Set(cited.map((fact) => normalizeQuoted(fact!.value))).size < 2) {
        issues.push(
          `${where}: conflict ${conflict.conflictId} cites facts with no differing values`,
        );
      }
    }

    // Missing support must be said out loud, never dressed up as a finding.
    if (
      (packet.resolutionStatus === 'not-found' ||
        packet.resolutionStatus === 'unavailable' ||
        packet.resolutionStatus === 'requires-document') &&
      packet.limitations.inputLimitations.length === 0
    ) {
      issues.push(
        `${where}: a ${packet.resolutionStatus} packet must carry an input limitation ` +
          '(absence in the supplied documents is not evidence that a condition does not exist)',
      );
    }

    // A resolved value must be one of the packet's own quoted fact values.
    if (
      (packet.resolutionStatus === 'evidenced' || packet.resolutionStatus === 'derived') &&
      packet.value !== undefined &&
      !packet.proposedFacts.some(
        (fact) => normalizeQuoted(fact.value) === normalizeQuoted(packet.value!),
      )
    ) {
      issues.push(
        `${where}: the ${packet.resolutionStatus} value is not one of the packet's quoted facts`,
      );
    }
  });

  if (issues.length > 0) {
    throw new DocumentResearchValidationError(
      `document-research result for task ${candidate.taskId} failed validation`,
      issues,
    );
  }
  return candidate;
}

/**
 * Parse and cross-validate a result from unknown JSON.
 * @throws the ZodError for shape problems, DocumentResearchValidationError for provenance ones.
 */
export function parseDocumentResearchResult(
  input: unknown,
  support: DocumentResearchSupport,
): DocumentResearchResult {
  return validateDocumentResearchResult(DocumentResearchResult.parse(input), support);
}
