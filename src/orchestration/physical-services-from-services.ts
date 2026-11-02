/**
 * PB-034: build one physical-services assignment from PB-027's outcome.
 *
 * `buildPhysicalServicesAssignment` reads a PB-027 outcome (its `result`,
 * `proposals`, and the artifact `relativePath`) for one task and one of
 * PB-027's fields, and returns either an assignment or a refusal:
 *
 *   - `supported`: every PB-027 evidence item for the field becomes one
 *     value candidate, unchanged (fact, source, and the stage's evidence,
 *     fact, and source IDs), so adoption reuses the stage's stored records.
 *     Each candidate's source is recorded as a search that found the field.
 *     PB-027's own conflict record for the field is carried as a limitation.
 *   - `not-found`: no candidate. The searches the packet may cite are the
 *     PB-027 lookup record itself (resolver, version, and the hash-bound
 *     artifact path, read from the artifact header) and, when the resolver
 *     named a source in its not-found answer, that source. The not-found
 *     caveat is added to the lookup limitations.
 *   - `unavailable`: no candidate. The holding source is the source the
 *     resolver named but could not read (built with PB-027's own source ID
 *     rule so a later supported answer from it shares the ID), or, when it
 *     named none, the PB-027 lookup record itself with the stated reason.
 *   - `requires-document`: no candidate; PB-027's requested documents.
 *   - `unknown` (no source answered, parcel unconfirmed, value did not fit,
 *     or the whole lookup was ambiguous): refused with PB-027's reason. The
 *     field stays in `remainingFieldIds` and nothing is sent to a model.
 *
 * A field outside PB-027's scope or proposals from another task are caller
 * errors and throw; an inconsistent handoff (evidence citing a source the
 * proposals lack) throws too. Deterministic apart from the hash-verified
 * artifact read; writes nothing.
 */
import { z } from 'zod';
import { PHYSICAL_SERVICES_ROLE } from '../agents/physical-services.js';
import { SourceRecord } from '../schemas/evidence.js';
import { Id, IsoDate, Jurisdiction } from '../schemas/project-input.js';
import type { ResearchTask } from '../schemas/research-packet.js';
import { evidenceRecordId } from '../evidence/store.js';
import { readHashBoundArtifact, readTaskContext } from './task-artifacts.js';
import {
  NOT_FOUND_CAVEAT,
  PhysicalServicesAssignment,
  buildPhysicalServicesRequest,
  physicalServicesTaskId,
  type PhysicalServicesEvidenceItem,
  type PhysicalServicesLookup,
  type PhysicalServicesSearch,
} from './physical-services.js';
import {
  SERVICES_FIELDS,
  type ServicesSourceSpec,
  type SiteServicesOutcome,
} from './site-services.js';

/** The part of a PB-027 outcome this bridge reads. */
export type SiteServicesHandoff = Pick<
  SiteServicesOutcome,
  'result' | 'proposals' | 'relativePath'
>;

const STAGE = 'PB-027';
const ARTIFACT_PATTERN = /^research\/site-services\/services-([a-f0-9]{64})\.json$/;

/** The header of PB-027's artifact: what names the search and dates a holding source. */
const SiteServicesArtifactHeader = z.looseObject({
  formatVersion: z.literal('site-services-1'),
  taskId: z.string().min(1),
  resolverName: z.string().min(1),
  resolverVersion: z.string().min(1),
  retrievedOn: IsoDate,
});

export const PhysicalServicesAssignmentOptions = z.strictObject({
  /** The one PB-027 field the assignment is for. */
  fieldId: Id,
  packetId: Id,
  producedAt: IsoDate,
  task: z.strictObject({
    /** The WORKSPACE task PB-027's proposals belong to; the assignment's own task ID is derived per field. */
    taskId: Id,
    question: z.string().trim().min(1).max(4096),
    /** Governing jurisdictions; at least one is required (PB-027 sources carry none). */
    jurisdictions: z.array(Jurisdiction).min(1).max(32),
    createdAt: IsoDate,
  }),
  lookupLimitations: z.array(z.string().trim().min(1).max(1024)).max(24).default([]),
  /** Payload rule, as PB-032: refuse, never truncate, above this many UTF-8 bytes. */
  maxRequestBytes: z.number().int().positive().max(32_768).default(32_768),
});
export type PhysicalServicesAssignmentOptions = z.infer<typeof PhysicalServicesAssignmentOptions>;

export type PhysicalServicesAssembly =
  | {
      kind: 'assignment';
      assignment: PhysicalServicesAssignment;
      /** UTF-8 size of the request the assignment sends (system prompt plus task). */
      requestBytes: number;
    }
  | { kind: 'refused'; fieldId: string; reason: string };

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

/** PB-027's authority rule for a resolver source. */
function authorityOf(spec: ServicesSourceSpec): SourceRecord['authority'] {
  return spec.kind === 'dataset' || spec.kind === 'service-area-map'
    ? 'agency-database'
    : 'primary-document';
}

/**
 * Build the assignment for one field from PB-027's outcome, or refuse it.
 * Throws only on a caller error or an internally inconsistent handoff.
 */
export function buildPhysicalServicesAssignment(
  workspacePath: string,
  taskId: string,
  handoff: SiteServicesHandoff,
  input: unknown,
): PhysicalServicesAssembly {
  const options = PhysicalServicesAssignmentOptions.parse(input);
  const { fieldId } = options;
  if (!(fieldId in SERVICES_FIELDS)) {
    throw new Error(
      `Physical-services assignment rejected: ${fieldId} is not a PB-027 physical-conditions or services field`,
    );
  }
  if (handoff.proposals.taskId !== options.task.taskId || taskId !== options.task.taskId) {
    throw new Error(
      `Physical-services assignment rejected: ${STAGE} proposals belong to task ${handoff.proposals.taskId}, not ${options.task.taskId}`,
    );
  }
  const { root } = readTaskContext(workspacePath, taskId);
  const header = readHashBoundArtifact(
    root,
    handoff.relativePath,
    ARTIFACT_PATTERN,
    SiteServicesArtifactHeader,
  );
  if (header.taskId !== taskId) {
    throw new Error(`Physical-services assignment rejected: ${STAGE} artifact task mismatch`);
  }
  const { result, proposals } = handoff;
  const refuse = (reason: string): PhysicalServicesAssembly => ({
    kind: 'refused',
    fieldId,
    reason: clip(reason, 2048),
  });

  const outcome = result.fields.find((entry) => entry.fieldId === fieldId);
  if (outcome === undefined) {
    return refuse(`${STAGE} did not look up ${fieldId}: the task did not request it`);
  }
  if (outcome.outcome === 'unknown') {
    return refuse(`${STAGE} reports ${fieldId} unknown: ${outcome.reason}`);
  }

  const lookupName = `${STAGE} site-services lookup via ${header.resolverName} v${header.resolverVersion} (${handoff.relativePath})`;
  const query = clip(`${fieldId}: ${outcome.reason}`, 1024);
  const sourceById = new Map(proposals.sources.map((source) => [source.sourceId, source]));
  /** A SourceRecord for a resolver source, with PB-027's own ID rule; the stored record when PB-027 used it. */
  const sourceFromSpec = (index: number): SourceRecord | undefined => {
    if (result.kind !== 'found') return undefined;
    const spec = result.sources[index];
    if (spec === undefined) return undefined;
    const sourceId = evidenceRecordId('source', taskId, {
      resolver: header.resolverName,
      index,
      citation: spec.citation,
      kind: spec.kind,
      retrievedOn: header.retrievedOn,
    });
    return (
      sourceById.get(sourceId) ??
      SourceRecord.parse({
        sourceId,
        citation: spec.citation,
        publisher: spec.publisher,
        authority: authorityOf(spec),
        retrievedOn: header.retrievedOn,
        ...(spec.asOf !== undefined ? { asOf: spec.asOf } : {}),
        ...(spec.url !== undefined ? { url: spec.url } : {}),
      })
    );
  };
  /** The source the resolver named in its non-supported answer for this field, if any. */
  const namedSource = (): SourceRecord | undefined => {
    if (result.kind !== 'found') return undefined;
    const finding = result.findings.find(
      (entry) =>
        entry.fieldId === fieldId &&
        entry.outcome === outcome.outcome &&
        entry.sourceIndex !== undefined,
    );
    return finding?.sourceIndex === undefined ? undefined : sourceFromSpec(finding.sourceIndex);
  };
  const searchOf = (source: SourceRecord, found: boolean): PhysicalServicesSearch => ({
    name: clip(source.citation, 256),
    authority: source.authority,
    query,
    found,
  });

  const evidence: PhysicalServicesEvidenceItem[] = [];
  const searched: PhysicalServicesSearch[] = [];
  const holdingSources: SourceRecord[] = [];
  const requestedDocuments: string[] = [];
  const lookupLimitations = [...options.lookupLimitations];

  switch (outcome.outcome) {
    case 'supported': {
      for (const item of proposals.evidence) {
        if (item.subjectId !== fieldId) continue;
        const source = sourceById.get(item.fact.sourceId);
        if (source === undefined) {
          throw new Error(
            `${STAGE} handoff is inconsistent: evidence ${item.evidenceId} cites a source the proposals do not carry`,
          );
        }
        evidence.push({ evidenceId: item.evidenceId, fact: item.fact, source });
      }
      const proposed = evidence.map((item) => item.evidenceId).sort();
      if (JSON.stringify(proposed) !== JSON.stringify([...outcome.evidenceIds].sort())) {
        throw new Error(
          `${STAGE} handoff is inconsistent: the outcome for ${fieldId} cites evidence the proposals do not carry`,
        );
      }
      for (const source of new Map(
        evidence.map((item) => [item.source.sourceId, item.source]),
      ).values()) {
        searched.push(searchOf(source, true));
      }
      const inAssignment = new Set(evidence.map((item) => item.evidenceId));
      for (const conflict of proposals.conflicts) {
        if (conflict.subjectId !== fieldId) continue;
        const elsewhere = conflict.evidenceIds.filter((id) => !inAssignment.has(id));
        lookupLimitations.push(
          clip(
            `${STAGE} recorded a conflict for ${fieldId}: ${conflict.description}` +
              (elsewhere.length > 0
                ? ` (it also cites ${elsewhere.length} evidence item(s) another stage stored: ${elsewhere.join(', ')})`
                : ''),
            1024,
          ),
        );
      }
      break;
    }
    case 'not-found': {
      searched.push({
        name: clip(lookupName, 256),
        authority: 'agency-database',
        query,
        found: false,
      });
      const source = namedSource();
      if (source !== undefined) searched.push(searchOf(source, false));
      lookupLimitations.push(NOT_FOUND_CAVEAT);
      break;
    }
    case 'unavailable': {
      const source =
        namedSource() ??
        SourceRecord.parse({
          sourceId: evidenceRecordId('source', taskId, {
            stage: 'PB-034',
            role: 'holding-source',
            resolver: header.resolverName,
            version: header.resolverVersion,
            artifact: handoff.relativePath,
          }),
          citation: clip(`${lookupName}: ${outcome.reason}`, 2048),
          publisher: clip(header.resolverName, 256),
          authority: 'agency-database',
          retrievedOn: header.retrievedOn,
        });
      holdingSources.push(source);
      searched.push(searchOf(source, false));
      break;
    }
    case 'requires-document': {
      const documents = [...new Set(outcome.requestedDocuments)];
      if (documents.length === 0) {
        return refuse(
          `${STAGE} asked for a document for ${fieldId} but named none: ${outcome.reason}`,
        );
      }
      requestedDocuments.push(...documents);
      break;
    }
  }

  const lookup: PhysicalServicesLookup = {
    stage: STAGE,
    artifactPath: handoff.relativePath,
    outcome: outcome.outcome,
    reason: clip(outcome.reason, 2048),
    requestedDocuments,
    searched,
    holdingSources,
  };
  const task: ResearchTask = {
    taskId: physicalServicesTaskId(options.task.taskId, fieldId),
    catalogRowId: fieldId,
    question: options.task.question,
    jurisdictions: options.task.jurisdictions,
    assignedRole: PHYSICAL_SERVICES_ROLE,
    createdAt: options.task.createdAt,
  };
  const assignment = PhysicalServicesAssignment.parse({
    packetId: options.packetId,
    task,
    producedAt: options.producedAt,
    evidence,
    lookup,
    lookupLimitations,
  });
  const probe = buildPhysicalServicesRequest(assignment, { maxElapsedMs: 1 });
  const requestBytes = Buffer.byteLength(probe.systemPrompt + probe.task, 'utf8');
  if (requestBytes > options.maxRequestBytes) {
    return refuse(
      `the assignment for ${fieldId} would send ${requestBytes} bytes against a ${options.maxRequestBytes}-byte cap; ${evidence.length} candidate(s) and ${holdingSources.length} holding source(s) bear on it`,
    );
  }
  return { kind: 'assignment', assignment, requestBytes };
}
