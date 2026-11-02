/** PB-032 preparation only: no live lookup adapter, Lead dispatch, or evidence writes.
 *
 * Value semantics (November 1): a supplied fact is either a VALUE CANDIDATE or a
 * QUOTED PASSAGE, decided by its derivation. `direct-source-quotation` (what
 * PB-029 emits for every provision) is a passage: it must survive verbatim in
 * supportingPassages and never counts as a competing value. Every other
 * derivation proposes a value. Conflicts exist only among value candidates,
 * compared after trimming and whitespace collapse. An assignment with no
 * evidence at all is refused outright so the field stays in remainingFieldIds;
 * evidence that exists but is unresolved stays `unavailable` with every holding
 * source still cited.
 */
import { z } from 'zod';
import { LAND_USE_ROLE, landUseSystemPrompt } from '../agents/land-use.js';
import { Id, IsoDate } from '../schemas/project-input.js';
import { ProposedFact, SourceRecord, type AuthorityClassification } from '../schemas/evidence.js';
import { getField } from '../schemas/field-catalog.js';
import { ResearchPacket, ResearchTask, parseResearchPacket } from '../schemas/research-packet.js';
import type { SubagentRequest, SubagentLimits } from '../harness/types.js';
import { artifactHash, canonicalJson } from './task-artifacts.js';

export const LandUseAssessment = z.strictObject({
  evidenceId: Id,
  treatment: z.enum(['binding-requirement', 'guidance', 'inference', 'unresolved']),
  effectiveOn: IsoDate.optional(),
});
export type LandUseAssessment = z.infer<typeof LandUseAssessment>;

/** One reading of the quoted passages: a verbatim span and the passages it rests on. */
export const LandUseReading = z.strictObject({
  value: z.string().trim().min(1).max(4096),
  basisEvidenceIds: z.array(Id).min(1).max(32),
});
export type LandUseReading = z.infer<typeof LandUseReading>;
/**
 * PROVISIONAL (November 1; shared with PB-033): what the specialist concludes
 * from quoted passages when no value candidate was supplied. `reading` is the
 * single reading the packet states as its value; `competing` holds the
 * readings when binding passages disagree. The validator requires every basis
 * ID to name a supplied passage, the value to sit verbatim inside a cited
 * passage (what claim verification can re-prove), and at least one cited
 * passage to be a binding requirement; guidance alone never concludes.
 */
export const LandUseConclusion = z.strictObject({
  reading: LandUseReading.optional(),
  competing: z.array(LandUseReading).max(8).default([]),
});
export type LandUseConclusion = z.infer<typeof LandUseConclusion>;
export const LandUseAssignment = z
  .strictObject({
    packetId: Id,
    task: ResearchTask,
    producedAt: IsoDate,
    evidence: z
      .array(
        z.strictObject({
          assessment: LandUseAssessment,
          fact: ProposedFact,
          source: SourceRecord,
        }),
      )
      .max(32),
    lookupLimitations: z.array(z.string().trim().min(1).max(1024)).max(32),
    requiresLegalCounsel: z.boolean(),
  })
  .superRefine((assignment, ctx) => {
    if (assignment.evidence.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Assignment has no evidence; refuse it so the field stays in remainingFieldIds',
      });
    }
    const field = getField(assignment.task.catalogRowId ?? '');
    if (!field || !['land_use', 'standards'].includes(field.domain)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Assignment must name one known land_use or standards field',
      });
    }
    if (assignment.task.assignedRole !== LAND_USE_ROLE) {
      ctx.addIssue({ code: 'custom', message: 'Assignment must use the land-use role' });
    }
    const evidenceIds = new Set<string>();
    const factIds = new Set<string>();
    const sources = new Map<string, string>();
    for (const item of assignment.evidence) {
      if (evidenceIds.has(item.assessment.evidenceId) || factIds.has(item.fact.factId)) {
        ctx.addIssue({ code: 'custom', message: 'Evidence and fact IDs must be unique' });
      }
      evidenceIds.add(item.assessment.evidenceId);
      factIds.add(item.fact.factId);
      if (item.fact.sourceId !== item.source.sourceId || !item.fact.supportingLocator) {
        ctx.addIssue({
          code: 'custom',
          message: 'Every fact needs its supplied source and exact locator',
        });
      }
      if (
        !item.source.jurisdiction ||
        !assignment.task.jurisdictions.includes(item.source.jurisdiction)
      ) {
        ctx.addIssue({ code: 'custom', message: 'Source jurisdiction must match the assignment' });
      }
      const previous = sources.get(item.source.sourceId);
      const sourceJson = canonicalJson(item.source);
      if (previous && previous !== sourceJson) {
        ctx.addIssue({ code: 'custom', message: 'A source ID cannot refer to different metadata' });
      }
      sources.set(item.source.sourceId, sourceJson);
      if (
        item.assessment.treatment === 'binding-requirement' &&
        !['statute', 'regulation', 'municipal-code'].includes(item.source.authority)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Binding requirements need a legal authority; guidance is not binding',
        });
      }
    }
  });
export type LandUseAssignment = z.infer<typeof LandUseAssignment>;
export const LandUseResult = z.strictObject({
  assignmentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  packet: ResearchPacket,
  assessments: z.array(LandUseAssessment),
  requiresLegalCounsel: z.boolean(),
  /** Present only when the packet's value or conflict was read from passages. */
  conclusion: LandUseConclusion.optional(),
});
export type LandUseResult = z.infer<typeof LandUseResult>;

export function landUseAssignmentHash(input: unknown): string {
  return artifactHash(canonicalJson(LandUseAssignment.parse(input)));
}

/**
 * Deterministic per-field task ID, the convention PB-031 and PB-035 use: the
 * packet echoes it and PB-021 registers it as the assignment, so several
 * fields of one workspace task each have their own assignment record and a
 * repeat collapses instead of duplicating.
 */
export const landUseTaskId = (taskId: string, fieldId: string): string =>
  `land-use-${artifactHash(canonicalJson({ taskId, fieldId }))}`;

/** Deterministic per-field packet ID, for the same repeat-safety reason. */
export const landUsePacketId = (taskId: string, fieldId: string): string =>
  `land-use-packet-${artifactHash(canonicalJson({ taskId, fieldId }))}`;

/** Quoted provisions are evidence, not values: a fact derived by
 * direct-source-quotation is a passage. Every other derivation proposes a value. */
export function isValueCandidate(fact: Pick<ProposedFact, 'derivation'>): boolean {
  return fact.derivation !== 'direct-source-quotation';
}

/** Candidate values are compared after trimming and collapsing whitespace. */
export function normalizeValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

/** One caller-supplied evidence item: its assessment, fact, and source. */
export type LandUseEvidenceItem = LandUseAssignment['evidence'][number];

/** A candidate a lookup bridge left out of the assignment, and why. */
export type LandUseExcludedCandidate = {
  locator?: string;
  sourceId: string;
  reason: string;
};

/**
 * What one lookup bridge (PB-028 zoning, PB-029 code and statute) contributes
 * to an assignment for one field. The assembly in land-use-assembly.ts joins
 * several of these; a bridge that contributes nothing says why in `refusal`.
 */
export type LandUseEvidenceParts = {
  /** The stage the evidence came from, e.g. 'PB-028' or 'PB-029'. */
  stage: string;
  /** The task the stage's proposals belong to; must match the assignment. */
  taskId: string;
  evidence: LandUseEvidenceItem[];
  excluded: LandUseExcludedCandidate[];
  /** Notes to carry into the assignment's lookupLimitations. */
  limitations: string[];
  /** Why the stage supplied no evidence for the field, when it did not. */
  refusal?: string;
};

const BINDING_AUTHORITIES: ReadonlySet<AuthorityClassification> = new Set([
  'statute',
  'regulation',
  'municipal-code',
]);
const SUMMARY_AUTHORITIES: ReadonlySet<AuthorityClassification> = new Set([
  'secondary-source',
  'commercial-database',
]);

/**
 * The treatment a value candidate or quoted passage takes from its source's
 * legal weight, the same rule PB-029 applies to provisions: legal texts
 * (statute, regulation, municipal code) are binding requirements; agency
 * records, maps, primary documents, and standards of practice report the law
 * without being it, so they are guidance; secondary sources and commercial
 * databases are summaries and are not evidence of the law at all, so this
 * returns undefined and the bridge excludes them.
 */
export function assessmentTreatmentFor(
  authority: AuthorityClassification,
): LandUseAssessment['treatment'] | undefined {
  if (BINDING_AUTHORITIES.has(authority)) return 'binding-requirement';
  if (SUMMARY_AUTHORITIES.has(authority)) return undefined;
  return 'guidance';
}

/** The caller, not an agent, supplies the assignment and trusted lookup handoff. */
export function buildLandUseRequest(input: unknown, limits: SubagentLimits): SubagentRequest {
  const assignment = LandUseAssignment.parse(input);
  return {
    role: LAND_USE_ROLE,
    systemPrompt: landUseSystemPrompt(),
    delegationDepth: 1,
    toolAllowlist: [],
    limits,
    task: canonicalJson({
      assignmentSha256: landUseAssignmentHash(assignment),
      assignment,
      outputGuide: {
        packetVersion: 1,
        packet:
          'Use the exact packetId, task, task.catalogRowId as catalogRowId, and producedAt from assignment.',
        resolutionStatus:
          'evidenced | conflicting | unavailable, following the system rules; one reading from passages is evidenced, competing readings are conflicting',
        value:
          'Exact value of one agreeing value candidate (a supplied fact whose derivation is not direct-source-quotation) when evidenced, or the exact text of conclusion.reading.value when the value was read from passages; omit otherwise. A whole quoted passage is never a value.',
        conclusion:
          'Only when the assignment has no value candidate and no unresolved assessment. One reading: {reading: {value, basisEvidenceIds}}. Readings that binding passages support differently: {competing: [{value, basisEvidenceIds}, ...]}. Each value must be a verbatim span of a cited passage, and each reading must cite at least one binding-requirement passage. Omit otherwise.',
        proposedFacts: 'All assignment.evidence[].fact records unchanged.',
        sources: 'All assignment.evidence[].source records, deduplicated by sourceId, unchanged.',
        supportingPassages: [
          {
            factId: '<fact.factId>',
            sourceId: '<fact.sourceId>',
            passage: '<fact.supportingPassage>',
            locator: '<fact.supportingLocator>',
          },
        ],
        conflicts:
          'Empty unless value candidates disagree; quoted passages never conflict. Otherwise records shaped as conflictRecord below.',
        conflictRecord: {
          conflictId: '<unique ID>',
          subjectId: '<task.catalogRowId>',
          evidenceIds: ['<assessment.evidenceId of each competing value candidate>'],
          description: '<explain disagreement>',
          recordedAt: '<producedAt>',
        },
        authoritiesSearched: [],
        openQuestions: 'Empty if none; otherwise records shaped as openQuestion below.',
        openQuestion: {
          questionId: '<unique ID>',
          subjectId: '<task.catalogRowId>',
          question: '<what needs resolution>',
          blocker: '<why unresolved>',
          requestedDocuments: [],
          raisedAt: '<producedAt>',
        },
        limitations: {
          toolLimitations: '<copy lookupLimitations>',
          inputLimitations: ['<explain missing evidence or unresolved applicability, if any>'],
        },
        usage: { toolCalls: 0, elapsedMs: 0 },
        optionalPacketSummaryFields:
          'Omit asOf, retrievedOn, authority, jurisdiction, claimType and derivation; retain them on the supplied sources/facts instead.',
        assessments: 'All assignment.evidence[].assessment records unchanged.',
        requiresLegalCounsel:
          'Boolean; true when flagged by caller, unresolved, or a legal-counsel question is needed.',
      },
    }),
    outputSchema: LandUseResult,
  };
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`Land-use result rejected: ${message}`);
}
function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}
function sorted(records: readonly unknown[]): string[] {
  return records.map(canonicalJson).sort();
}

/** The conclusion contract: every reading rests verbatim on cited binding passages. */
function checkConclusion(
  conclusion: LandUseConclusion,
  passages: ReadonlyMap<string, LandUseEvidenceItem>,
  packet: ResearchPacket,
  fieldId: string,
): void {
  const readings =
    conclusion.reading !== undefined
      ? [conclusion.reading, ...conclusion.competing]
      : conclusion.competing;
  assert(readings.length > 0, 'a conclusion needs a reading or competing readings');
  for (const reading of readings) {
    assert(
      reading.basisEvidenceIds.every((id) => passages.has(id)),
      'a reading must cite supplied passages by evidence ID',
    );
    assert(
      reading.basisEvidenceIds.some((id) =>
        normalizeValue(passages.get(id)!.fact.supportingPassage).includes(
          normalizeValue(reading.value),
        ),
      ),
      'a reading must sit verbatim inside a passage it cites',
    );
    assert(
      reading.basisEvidenceIds.some(
        (id) => passages.get(id)!.assessment.treatment === 'binding-requirement',
      ),
      'a reading needs a binding passage; guidance alone stays unavailable',
    );
  }
  if (conclusion.competing.length > 0) {
    assert(
      conclusion.reading === undefined &&
        packet.resolutionStatus === 'conflicting' &&
        packet.value === undefined,
      'competing readings cannot have a winner',
    );
    const distinct = new Set(readings.map((reading) => normalizeValue(reading.value)));
    assert(
      distinct.size === readings.length && distinct.size >= 2,
      'competing readings must be at least two distinct values',
    );
    const expectedIds = [
      ...new Set(readings.flatMap((reading) => reading.basisEvidenceIds)),
    ].sort();
    const citedIds = [
      ...new Set(packet.conflicts.flatMap((conflict) => conflict.evidenceIds)),
    ].sort();
    assert(
      same(expectedIds, citedIds) && packet.conflicts.every((c) => c.subjectId === fieldId),
      "conflict must cite the competing readings' passages and the field",
    );
  } else {
    assert(
      packet.resolutionStatus === 'evidenced' &&
        packet.value === conclusion.reading!.value &&
        packet.conflicts.length === 0,
      'a single reading is evidenced with that exact value and no conflict',
    );
  }
}

/** Validate shape, assignment identity, exact support, and conflict/uncertainty decisions.
 * This verifies consistency with the supplied evidence, NOT the truth or legal
 * applicability of that evidence. Source selection and classification still need review.
 */
export function validateLandUseResult(input: unknown, candidate: unknown): LandUseResult {
  const assignment = LandUseAssignment.parse(input);
  const result = LandUseResult.parse(candidate);
  const packet = parseResearchPacket(result.packet);
  assert(result.assignmentSha256 === landUseAssignmentHash(assignment), 'assignment hash mismatch');
  assert(
    same(packet.task, assignment.task) &&
      packet.packetId === assignment.packetId &&
      packet.catalogRowId === assignment.task.catalogRowId &&
      packet.producedAt === assignment.producedAt,
    'task or field mismatch',
  );
  assert(same(packet.usage, { toolCalls: 0, elapsedMs: 0 }), 'model may not invent usage');
  const expectedFacts = assignment.evidence.map((item) => item.fact);
  const expectedSources = [
    ...new Map(assignment.evidence.map((item) => [item.source.sourceId, item.source])).values(),
  ];
  assert(
    same(sorted(packet.proposedFacts), sorted(expectedFacts)),
    'facts must preserve every supplied candidate',
  );
  assert(same(sorted(packet.sources), sorted(expectedSources)), 'source metadata changed');
  assert(
    same(sorted(result.assessments), sorted(assignment.evidence.map((item) => item.assessment))),
    'authority treatment or effective date changed',
  );
  assert(
    same(
      sorted(packet.supportingPassages),
      sorted(
        expectedFacts.map((fact) => ({
          factId: fact.factId,
          sourceId: fact.sourceId,
          passage: fact.supportingPassage,
          locator: fact.supportingLocator,
        })),
      ),
    ),
    'supporting passages must match facts and locators',
  );
  assert(
    packet.authoritiesSearched.length === 0,
    'no lookup was executed by this preparation stage',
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
  // Only value candidates can agree or disagree; quoted passages are evidence
  // for a conclusion, not candidate values, and have already been checked to
  // survive verbatim in supportingPassages above.
  const candidates = assignment.evidence.filter((item) => isValueCandidate(item.fact));
  const passages = new Map(
    assignment.evidence
      .filter((item) => !isValueCandidate(item.fact))
      .map((item) => [item.assessment.evidenceId, item]),
  );
  const values = new Set(candidates.map((item) => normalizeValue(item.fact.value)));
  const unresolved = assignment.evidence.some((item) => item.assessment.treatment === 'unresolved');
  // A conclusion is a reading of the passages; it exists only where no value
  // candidate governs and nothing is unresolved.
  const conclusion = result.conclusion;
  if (conclusion !== undefined) {
    assert(
      values.size === 0,
      'a conclusion is drawn only from passages; supplied value candidates govern otherwise',
    );
    assert(!unresolved, 'unresolved applicability cannot support a conclusion');
    checkConclusion(conclusion, passages, packet, assignment.task.catalogRowId!);
  }
  const concluded = conclusion !== undefined;
  if (values.size > 1) {
    assert(
      packet.resolutionStatus === 'conflicting' && packet.value === undefined,
      'conflicting values cannot have a winner',
    );
    const expectedIds = candidates.map((item) => item.assessment.evidenceId).sort();
    const citedIds = [
      ...new Set(packet.conflicts.flatMap((conflict) => conflict.evidenceIds)),
    ].sort();
    assert(
      same(expectedIds, citedIds) &&
        packet.conflicts.every((conflict) => conflict.subjectId === assignment.task.catalogRowId),
      "conflict must cite the competing value candidates' evidence IDs and the field",
    );
  } else if (!concluded) {
    assert(packet.conflicts.length === 0, 'no conflict between agreeing values or quoted passages');
    if (values.size === 0 || unresolved) {
      assert(
        packet.resolutionStatus === 'unavailable' && packet.value === undefined,
        'missing value or unresolved evidence stays unavailable',
      );
    } else {
      assert(
        packet.resolutionStatus === 'evidenced' &&
          candidates.some((item) => item.fact.value === packet.value),
        'resolved value must be the exact value of an agreeing supplied candidate',
      );
    }
  }
  if ((values.size === 0 && !concluded) || unresolved) {
    assert(
      packet.limitations.inputLimitations.length > 0 && packet.openQuestions.length > 0,
      'uncertainty needs a limitation and open question',
    );
  }
  // Guidance alone never settles a legal control: with no value candidate and
  // no binding passage, the field needs legal counsel whatever its status.
  const bindingPassage = [...passages.values()].some(
    (item) => item.assessment.treatment === 'binding-requirement',
  );
  const requiresCounsel =
    assignment.requiresLegalCounsel || unresolved || (candidates.length === 0 && !bindingPassage);
  assert(!requiresCounsel || result.requiresLegalCounsel, 'legal counsel flag omitted');
  if (result.requiresLegalCounsel) {
    assert(
      packet.openQuestions.some((question) => /legal counsel/i.test(question.question)),
      'legal counsel needs an explicit open question',
    );
  }
  assert(
    packet.openQuestions.every((question) => question.subjectId === assignment.task.catalogRowId),
    'open questions must stay within the assigned field',
  );
  return result;
}
