/**
 * PB-034: the Physical Conditions and Services Agent contract.
 *
 * One assignment names one of PB-027's 29 `physical.*` / `services.*`
 * fields (SERVICES_FIELDS) and carries PB-027's outcome for it: the stage's
 * evidence items when it supported the field, the searches it ran, the
 * holding sources it could not read, and the documents it asked for. The
 * specialist returns one ResearchPacket; `validatePhysicalServicesResult`
 * computes the status the outcome demands and rejects anything else.
 *
 * Decisions (docs/physical-services-agent.md):
 *
 *   - PB-027's FieldOutcome decides the packet status: supported becomes
 *     evidenced or conflicting, not-found stays not-found with the search
 *     cited, unavailable stays unavailable with a holding source cited,
 *     requires-document stays requires-document naming the documents.
 *     `unknown` has no honest packet status and is refused by the bridge
 *     before any launch; the assignment schema has no such outcome.
 *   - Every PB-027 fact is a source-extracted value, so every evidence item
 *     is a value candidate; there are no passages or readings.
 *   - Agreement follows PB-027's own rule (`servicesValuesAgree`): text
 *     case-insensitively, numbers within GIS_NUMBER_TOLERANCE, JSON kinds by
 *     canonical content. Disagreeing candidates stay conflicting.
 *   - Never not-applicable or derived; the absence of a source is never
 *     reported as the absence of a condition (NOT_FOUND_CAVEAT is required
 *     on every not-found assignment and must survive in the packet).
 *   - Dates are the caller's: conflicts and open questions carry producedAt.
 */
import { z } from 'zod';
import {
  PHYSICAL_SERVICES_ROLE,
  physicalServicesSystemPrompt,
} from '../agents/physical-services.js';
import { Id, IsoDate, Jurisdiction } from '../schemas/project-input.js';
import { AuthorityClassification, ProposedFact, SourceRecord } from '../schemas/evidence.js';
import { getField, type ValueKind } from '../schemas/field-catalog.js';
import { ResearchPacket, ResearchTask, parseResearchPacket } from '../schemas/research-packet.js';
import type { SubagentRequest, SubagentLimits } from '../harness/types.js';
import { artifactHash, canonicalJson } from './task-artifacts.js';
import { GIS_NUMBER_TOLERANCE } from './site-gis.js';
import { SERVICES_FIELDS } from './site-services.js';

/** The caveat every not-found assignment carries and every not-found packet must repeat. */
export const NOT_FOUND_CAVEAT =
  "PB-027's search found no record for this field. That is not a finding that no such condition or service exists; the absence of a source is not the absence of a condition.";

/** PB-027 outcomes a packet can honour. `unknown` is refused before any assignment exists. */
export const PhysicalServicesLookupOutcome = z.enum([
  'supported',
  'not-found',
  'unavailable',
  'requires-document',
]);
export type PhysicalServicesLookupOutcome = z.infer<typeof PhysicalServicesLookupOutcome>;

/** One search PB-027 ran, in the packet's authoritiesSearched shape. */
export const PhysicalServicesSearch = z.strictObject({
  name: z.string().trim().min(1).max(256),
  authority: AuthorityClassification,
  jurisdiction: Jurisdiction.optional(),
  query: z.string().trim().min(1).max(1024),
  found: z.boolean(),
});
export type PhysicalServicesSearch = z.infer<typeof PhysicalServicesSearch>;

export const PhysicalServicesLookup = z.strictObject({
  stage: z.literal('PB-027'),
  /** The hash-bound PB-027 artifact the outcome was read from. */
  artifactPath: z.string().regex(/^research\/site-services\/services-[a-f0-9]{64}\.json$/),
  outcome: PhysicalServicesLookupOutcome,
  /** PB-027's reason for the outcome, verbatim. */
  reason: z.string().trim().min(1).max(2048),
  /** Non-empty exactly when the outcome is requires-document. */
  requestedDocuments: z.array(z.string().trim().min(1).max(256)).max(16),
  /** The searches the packet may claim; non-empty when not-found. */
  searched: z.array(PhysicalServicesSearch).max(32),
  /** Sources that hold the answer but could not be read; non-empty exactly when unavailable. */
  holdingSources: z.array(SourceRecord).max(8),
});
export type PhysicalServicesLookup = z.infer<typeof PhysicalServicesLookup>;

export const PhysicalServicesEvidenceItem = z.strictObject({
  evidenceId: Id,
  fact: ProposedFact,
  source: SourceRecord,
});
export type PhysicalServicesEvidenceItem = z.infer<typeof PhysicalServicesEvidenceItem>;

export const PhysicalServicesAssignment = z
  .strictObject({
    packetId: Id,
    task: ResearchTask,
    producedAt: IsoDate,
    /** PB-027's evidence items for the field, unchanged; non-empty exactly when supported. */
    evidence: z.array(PhysicalServicesEvidenceItem).max(32),
    lookup: PhysicalServicesLookup,
    lookupLimitations: z.array(z.string().trim().min(1).max(1024)).max(32),
  })
  .superRefine((assignment, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    const fieldId = assignment.task.catalogRowId ?? '';
    if (!getField(fieldId) || !(fieldId in SERVICES_FIELDS)) {
      issue('Assignment must name one of the PB-027 physical-conditions or services fields');
    }
    if (assignment.task.assignedRole !== PHYSICAL_SERVICES_ROLE) {
      issue('Assignment must use the physical-services role');
    }
    const { outcome } = assignment.lookup;
    if (outcome === 'supported' && assignment.evidence.length === 0) {
      issue('A supported outcome needs at least one PB-027 evidence item');
    }
    if (outcome !== 'supported' && assignment.evidence.length > 0) {
      issue(`A ${outcome} outcome carries no evidence; PB-027 proposed none`);
    }
    if (outcome === 'not-found') {
      if (assignment.lookup.searched.length === 0) {
        issue('A not-found outcome must cite the search that found nothing');
      }
      if (assignment.lookup.searched.some((search) => search.found)) {
        issue('A not-found outcome cannot cite a search that found the field');
      }
      if (!assignment.lookupLimitations.includes(NOT_FOUND_CAVEAT)) {
        issue('A not-found outcome must carry the not-found caveat as a lookup limitation');
      }
    }
    if ((outcome === 'unavailable') !== assignment.lookup.holdingSources.length > 0) {
      issue('Holding sources are cited exactly when the outcome is unavailable');
    }
    if ((outcome === 'requires-document') !== assignment.lookup.requestedDocuments.length > 0) {
      issue('Requested documents are named exactly when the outcome is requires-document');
    }
    const evidenceIds = new Set<string>();
    const factIds = new Set<string>();
    const sources = new Map<string, string>();
    const record = (source: SourceRecord) => {
      const json = canonicalJson(source);
      const previous = sources.get(source.sourceId);
      if (previous !== undefined && previous !== json) {
        issue('A source ID cannot refer to different metadata');
      }
      sources.set(source.sourceId, json);
    };
    for (const item of assignment.evidence) {
      if (evidenceIds.has(item.evidenceId) || factIds.has(item.fact.factId)) {
        issue('Evidence and fact IDs must be unique');
      }
      evidenceIds.add(item.evidenceId);
      factIds.add(item.fact.factId);
      if (item.fact.sourceId !== item.source.sourceId) {
        issue('Every fact needs its supplied source');
      }
      if (item.fact.derivation !== 'source-extracted-value') {
        issue('PB-027 facts are source-extracted values; nothing else is a candidate');
      }
      record(item.source);
    }
    for (const source of assignment.lookup.holdingSources) record(source);
  });
export type PhysicalServicesAssignment = z.infer<typeof PhysicalServicesAssignment>;

export const PhysicalServicesResult = z.strictObject({
  assignmentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  packet: ResearchPacket,
});
export type PhysicalServicesResult = z.infer<typeof PhysicalServicesResult>;

export function physicalServicesAssignmentHash(input: unknown): string {
  return artifactHash(canonicalJson(PhysicalServicesAssignment.parse(input)));
}

/** Deterministic per-field task ID (the PB-031 / PB-032 convention), so a repeat collapses. */
export const physicalServicesTaskId = (taskId: string, fieldId: string): string =>
  `physical-services-${artifactHash(canonicalJson({ taskId, fieldId }))}`;

/** Deterministic per-field packet ID, for the same repeat-safety reason. */
export const physicalServicesPacketId = (taskId: string, fieldId: string): string =>
  `physical-services-packet-${artifactHash(canonicalJson({ taskId, fieldId }))}`;

/**
 * PB-027's agreement rule (its private `sameValue`), mirrored so the agent
 * and the stage never disagree about whether two values conflict for the
 * same store: text case-insensitively, numbers within GIS_NUMBER_TOLERANCE,
 * JSON kinds by canonical content, anything unparseable by exact string.
 */
export function servicesValuesAgree(kind: ValueKind, a: string, b: string): boolean {
  if (kind === 'number') {
    const x = Number(a);
    const y = Number(b);
    const scale = Math.max(Math.abs(x), Math.abs(y));
    return scale === 0 ? x === y : Math.abs(x - y) / scale <= GIS_NUMBER_TOLERANCE;
  }
  if (kind === 'text') return a.trim().toLowerCase() === b.trim().toLowerCase();
  try {
    return canonicalJson(JSON.parse(a) as unknown) === canonicalJson(JSON.parse(b) as unknown);
  } catch {
    return a === b;
  }
}

/** The distinct values among candidates under PB-027's agreement rule, in first-seen order. */
export function distinctServicesValues(kind: ValueKind, values: readonly string[]): string[] {
  const distinct: string[] = [];
  for (const value of values) {
    if (!distinct.some((seen) => servicesValuesAgree(kind, seen, value))) distinct.push(value);
  }
  return distinct;
}

/** The sources a packet must carry: every candidate's source and every holding source, by ID. */
export function physicalServicesSources(assignment: PhysicalServicesAssignment): SourceRecord[] {
  return [
    ...new Map(
      [...assignment.evidence.map((item) => item.source), ...assignment.lookup.holdingSources].map(
        (source) => [source.sourceId, source],
      ),
    ).values(),
  ];
}

/** The caller, not an agent, supplies the assignment and the trusted PB-027 handoff. */
export function buildPhysicalServicesRequest(
  input: unknown,
  limits: SubagentLimits,
): SubagentRequest {
  const assignment = PhysicalServicesAssignment.parse(input);
  return {
    role: PHYSICAL_SERVICES_ROLE,
    systemPrompt: physicalServicesSystemPrompt(),
    delegationDepth: 1,
    toolAllowlist: [],
    limits,
    task: canonicalJson({
      assignmentSha256: physicalServicesAssignmentHash(assignment),
      assignment,
      outputGuide: {
        packetVersion: 1,
        packet:
          'Use the exact packetId, task, task.catalogRowId as catalogRowId, and producedAt from assignment.',
        resolutionStatus:
          'Decided by assignment.lookup.outcome: supported -> evidenced (agreeing candidates) or conflicting (disagreeing candidates); not-found -> not-found; unavailable -> unavailable; requires-document -> requires-document. Never not-applicable or derived.',
        value:
          'Exact fact.value of one agreeing candidate when evidenced; omit otherwise. Never restate or combine values.',
        proposedFacts:
          'All assignment.evidence[].fact records unchanged (empty when there are none).',
        sources:
          'All assignment.evidence[].source records plus assignment.lookup.holdingSources, deduplicated by sourceId, unchanged.',
        supportingPassages: [
          {
            factId: '<fact.factId>',
            sourceId: '<fact.sourceId>',
            passage: '<fact.supportingPassage>',
            locator: '<fact.supportingLocator>',
          },
        ],
        authoritiesSearched: 'Exactly assignment.lookup.searched; claim no other search.',
        conflicts:
          'Empty unless candidates disagree under the PB-027 rule. Otherwise one record shaped as conflictRecord below.',
        conflictRecord: {
          conflictId: '<unique ID>',
          subjectId: '<task.catalogRowId>',
          evidenceIds: ['<evidenceId of every candidate>'],
          description: '<explain disagreement>',
          recordedAt: '<producedAt>',
        },
        openQuestions:
          'Required for unavailable (what would make the holding source readable) and requires-document (requestedDocuments exactly as assignment.lookup.requestedDocuments); otherwise empty unless a question is needed. Records shaped as openQuestion below.',
        openQuestion: {
          questionId: '<unique ID>',
          subjectId: '<task.catalogRowId>',
          question: '<what needs resolution>',
          blocker: '<why unresolved>',
          requestedDocuments: ['<only the documents the lookup named>'],
          raisedAt: '<producedAt>',
        },
        limitations: {
          toolLimitations: '<copy lookupLimitations verbatim>',
          inputLimitations:
            '<explain an unreadable source or a search that came back empty, if any; never as the absence of a condition>',
        },
        usage: { toolCalls: 0, elapsedMs: 0 },
        optionalPacketSummaryFields:
          'Omit asOf, retrievedOn, authority, jurisdiction, claimType and derivation; retain them on the supplied sources/facts instead.',
      },
    }),
    outputSchema: PhysicalServicesResult,
  };
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`Physical-services result rejected: ${message}`);
}
function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}
function sorted(records: readonly unknown[]): string[] {
  return records.map(canonicalJson).sort();
}

/**
 * Validate shape, assignment identity, exact support, and the status PB-027's
 * outcome demands. This verifies consistency with the supplied outcome, NOT
 * the truth of PB-027's sources.
 */
export function validatePhysicalServicesResult(
  input: unknown,
  candidate: unknown,
): PhysicalServicesResult {
  const assignment = PhysicalServicesAssignment.parse(input);
  const result = PhysicalServicesResult.parse(candidate);
  const packet = parseResearchPacket(result.packet);
  const fieldId = assignment.task.catalogRowId!;
  const { lookup } = assignment;
  assert(
    result.assignmentSha256 === physicalServicesAssignmentHash(assignment),
    'assignment hash mismatch',
  );
  assert(
    same(packet.task, assignment.task) &&
      packet.packetId === assignment.packetId &&
      packet.catalogRowId === fieldId &&
      packet.producedAt === assignment.producedAt,
    'task or field mismatch',
  );
  assert(same(packet.usage, { toolCalls: 0, elapsedMs: 0 }), 'model may not invent usage');
  const expectedFacts = assignment.evidence.map((item) => item.fact);
  assert(
    same(sorted(packet.proposedFacts), sorted(expectedFacts)),
    'facts must preserve every supplied candidate and add none',
  );
  assert(
    same(sorted(packet.sources), sorted(physicalServicesSources(assignment))),
    'sources must be exactly the supplied candidate and holding sources',
  );
  assert(
    same(
      sorted(packet.supportingPassages),
      sorted(
        expectedFacts.map((fact) => ({
          factId: fact.factId,
          sourceId: fact.sourceId,
          passage: fact.supportingPassage,
          // PB-027 facts carry a locator only when the resolver gave one.
          ...(fact.supportingLocator !== undefined ? { locator: fact.supportingLocator } : {}),
        })),
      ),
    ),
    'supporting passages must match facts and locators',
  );
  assert(
    same(sorted(packet.authoritiesSearched), sorted(lookup.searched)),
    'authoritiesSearched must be exactly the searches PB-027 ran',
  );
  assert(
    packet.asOf === undefined &&
      packet.retrievedOn === undefined &&
      packet.authority === undefined &&
      packet.jurisdiction === undefined &&
      packet.claimType === undefined &&
      packet.derivation === undefined,
    'keep source-specific metadata on sources and facts, not invented packet summaries',
  );
  for (const limitation of assignment.lookupLimitations) {
    assert(packet.limitations.toolLimitations.includes(limitation), 'lookup limitation omitted');
  }
  assert(
    packet.openQuestions.every(
      (question) => question.subjectId === fieldId && question.raisedAt === assignment.producedAt,
    ),
    'open questions must stay within the assigned field and carry producedAt',
  );
  assert(
    packet.conflicts.every(
      (conflict) => conflict.subjectId === fieldId && conflict.recordedAt === assignment.producedAt,
    ),
    'conflicts must stay within the assigned field and carry producedAt',
  );

  switch (lookup.outcome) {
    case 'supported': {
      const kind = getField(fieldId)!.valueKind;
      const distinct = distinctServicesValues(
        kind,
        assignment.evidence.map((item) => item.fact.value),
      );
      if (distinct.length > 1) {
        assert(
          packet.resolutionStatus === 'conflicting' && packet.value === undefined,
          'disagreeing candidates stay conflicting with no winner',
        );
        const expectedIds = assignment.evidence.map((item) => item.evidenceId).sort();
        const citedIds = [
          ...new Set(packet.conflicts.flatMap((conflict) => conflict.evidenceIds)),
        ].sort();
        assert(
          same(expectedIds, citedIds),
          "conflict must cite exactly the competing candidates' evidence IDs",
        );
      } else {
        assert(packet.conflicts.length === 0, 'no conflict between agreeing values');
        assert(
          packet.resolutionStatus === 'evidenced' &&
            assignment.evidence.some((item) => item.fact.value === packet.value),
          'resolved value must be the exact value of an agreeing supplied candidate',
        );
      }
      break;
    }
    case 'not-found':
      assert(
        packet.resolutionStatus === 'not-found' && packet.value === undefined,
        'a search that found nothing stays not-found with no value',
      );
      assert(packet.conflicts.length === 0, 'nothing to conflict when nothing was found');
      break;
    case 'unavailable':
      assert(
        packet.resolutionStatus === 'unavailable' && packet.value === undefined,
        'an unreadable holding source stays unavailable with no value',
      );
      assert(packet.conflicts.length === 0, 'nothing to conflict when nothing was read');
      assert(
        packet.openQuestions.length > 0 && packet.limitations.inputLimitations.length > 0,
        'an unavailable source needs an open question and an input limitation',
      );
      break;
    case 'requires-document': {
      assert(
        packet.resolutionStatus === 'requires-document' && packet.value === undefined,
        'a document request stays requires-document with no value',
      );
      assert(packet.conflicts.length === 0, 'nothing to conflict when nothing was proposed');
      const requested = [
        ...new Set(packet.openQuestions.flatMap((question) => question.requestedDocuments)),
      ].sort();
      assert(
        packet.openQuestions.length > 0 &&
          same(requested, [...new Set(lookup.requestedDocuments)].sort()),
        'open questions must request exactly the documents PB-027 named',
      );
      break;
    }
  }
  return result;
}
