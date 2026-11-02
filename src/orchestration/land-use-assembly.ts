/**
 * PB-032: assemble one land-use assignment from the lookup stages' outputs.
 *
 * `buildLandUseAssignment` takes PB-028's zoning outcome and/or PB-029's
 * code-and-statute outcome for one task and one `land_use.*` or `standards.*`
 * field, asks each bridge for its evidence parts, and returns either an
 * assignment or a refusal:
 *
 *   - PB-028 contributes VALUE CANDIDATES (derivation `source-extracted-value`);
 *     PB-029 contributes QUOTED PASSAGES (derivation `direct-source-quotation`).
 *     The validator in land-use.ts tells them apart by derivation, so one
 *     assignment can hold PB-028's "AE" beside PB-029's Sec. 808.2.010 text.
 *   - A stage that supplied nothing says why. Beside another stage's evidence
 *     that reason becomes a lookup limitation; with no evidence from any stage
 *     the assignment is refused and the caller leaves the field in
 *     `remainingFieldIds`. Nothing is sent to a model for a refused field.
 *   - The task's jurisdictions are the caller's list plus every included
 *     source's jurisdiction, because the assignment schema requires each to be
 *     listed.
 *   - Every stage's proposals must belong to the assignment's task; a field
 *     outside `land_use` / `standards` is a caller error. Both throw.
 */
import { z } from 'zod';
import { LAND_USE_ROLE } from '../agents/land-use.js';
import { Id, IsoDate, Jurisdiction } from '../schemas/project-input.js';
import type { ResearchTask } from '../schemas/research-packet.js';
import {
  LandUseAssignment,
  buildLandUseRequest,
  landUseTaskId,
  type LandUseEvidenceParts,
  type LandUseExcludedCandidate,
} from './land-use.js';
import {
  assertLandUseField,
  landUseEvidenceFromLaw,
  type LawHandoff,
} from './land-use-from-law.js';
import { landUseEvidenceFromZoning, type ZoningHandoff } from './land-use-from-zoning.js';

/** Maximum caller-supplied limitations, leaving room for the notes the bridges add. */
const MAX_CALLER_LIMITATIONS = 24;
/** The assignment schema's cap on evidence items. */
const MAX_EVIDENCE = 32;
/** The assignment schema's cap on lookup limitations. */
const MAX_LIMITATIONS = 32;

export const LandUseAssignmentOptions = z.strictObject({
  /** The one `land_use.*` or `standards.*` field the assignment is for. */
  fieldId: Id,
  packetId: Id,
  producedAt: IsoDate,
  task: z.strictObject({
    /** The WORKSPACE task the stage proposals belong to; the assignment's own task ID is derived per field. */
    taskId: Id,
    question: z.string().trim().min(1).max(4096),
    /** Jurisdictions the caller already knows govern the task; source jurisdictions are added. */
    jurisdictions: z.array(Jurisdiction).max(32).default([]),
    createdAt: IsoDate,
  }),
  lookupLimitations: z
    .array(z.string().trim().min(1).max(1024))
    .max(MAX_CALLER_LIMITATIONS)
    .default([]),
  requiresLegalCounsel: z.boolean().default(false),
  /**
   * Payload rule (decided November 1): refuse, never truncate. The request the
   * assignment would send (system prompt plus task JSON) must fit this many
   * UTF-8 bytes; the default is the direct Claude adapter's hard maximum
   * `maxInputBytes`. A refusal names the largest passages so the resolver can
   * split them into subsections.
   */
  maxRequestBytes: z.number().int().positive().max(32_768).default(32_768),
});
export type LandUseAssignmentOptions = z.infer<typeof LandUseAssignmentOptions>;

/** An excluded candidate, tagged with the stage that recorded it. */
export type ExcludedCandidate = LandUseExcludedCandidate & { stage: string };

export type LandUseAssembly =
  | {
      kind: 'assignment';
      assignment: LandUseAssignment;
      excluded: ExcludedCandidate[];
      /** UTF-8 size of the request the assignment sends (system prompt plus task). */
      requestBytes: number;
    }
  | { kind: 'refused'; fieldId: string; reason: string; excluded: ExcludedCandidate[] };

export type LandUseHandoffs = {
  zoning?: ZoningHandoff;
  law?: LawHandoff;
};

/**
 * Build the assignment for one field from the stages' outcomes, or refuse it.
 * Deterministic; no network, model, or evidence write.
 */
export function buildLandUseAssignment(handoffs: LandUseHandoffs, input: unknown): LandUseAssembly {
  const options = LandUseAssignmentOptions.parse(input);
  assertLandUseField(options.fieldId);
  const parts: LandUseEvidenceParts[] = [];
  if (handoffs.zoning) parts.push(landUseEvidenceFromZoning(handoffs.zoning, options.fieldId));
  if (handoffs.law) parts.push(landUseEvidenceFromLaw(handoffs.law, options.fieldId));
  if (parts.length === 0) {
    throw new Error('Land-use assignment rejected: no lookup handoff was supplied');
  }
  return composeLandUseAssignment(parts, options);
}

/** Backward-compatible form: PB-029 provisions only. */
export function buildLandUseAssignmentFromLaw(
  handoff: LawHandoff,
  input: unknown,
): LandUseAssembly {
  return buildLandUseAssignment({ law: handoff }, input);
}

/** Join bridge parts into one assignment. Exported so a driver can add a stage. */
export function composeLandUseAssignment(
  parts: readonly LandUseEvidenceParts[],
  options: LandUseAssignmentOptions,
): LandUseAssembly {
  const { fieldId } = options;
  for (const part of parts) {
    if (part.taskId !== options.task.taskId) {
      throw new Error(
        `Land-use assignment rejected: ${part.stage} proposals belong to task ${part.taskId}, not ${options.task.taskId}`,
      );
    }
  }
  const evidence = parts.flatMap((part) => part.evidence);
  const excluded: ExcludedCandidate[] = parts.flatMap((part) =>
    part.excluded.map((entry) => ({ stage: part.stage, ...entry })),
  );
  const seen = new Set<string>();
  for (const item of evidence) {
    if (seen.has(item.assessment.evidenceId)) {
      throw new Error(
        `Land-use assignment rejected: evidence ${item.assessment.evidenceId} was supplied twice`,
      );
    }
    seen.add(item.assessment.evidenceId);
  }

  if (evidence.length === 0) {
    const reason = parts
      .map((part) => part.refusal ?? `${part.stage} supplied no candidate for ${fieldId}`)
      .join(' ');
    return { kind: 'refused', fieldId, reason, excluded };
  }
  if (evidence.length > MAX_EVIDENCE) {
    return {
      kind: 'refused',
      fieldId,
      reason: `${evidence.length} candidates bear on ${fieldId}; an assignment holds at most ${MAX_EVIDENCE}, so split the request by subsection or topic`,
      excluded,
    };
  }

  const lookupLimitations = [...options.lookupLimitations];
  for (const part of parts) {
    if (part.evidence.length === 0 && part.refusal !== undefined) {
      lookupLimitations.push(part.refusal);
    }
    lookupLimitations.push(...part.limitations);
  }
  if (lookupLimitations.length > MAX_LIMITATIONS) {
    const dropped = lookupLimitations.length - (MAX_LIMITATIONS - 1);
    lookupLimitations.splice(
      MAX_LIMITATIONS - 1,
      dropped,
      `${dropped} further lookup limitation(s) were not carried; see the stage artifacts`,
    );
  }

  const jurisdictions = [...options.task.jurisdictions];
  for (const item of evidence) {
    const jurisdiction = item.source.jurisdiction;
    if (jurisdiction !== undefined && !jurisdictions.includes(jurisdiction)) {
      jurisdictions.push(jurisdiction);
    }
  }
  // The assignment's own task ID is per field (PB-031 / PB-035 convention), so
  // PB-021 keeps one assignment record per field under one workspace task.
  const task: ResearchTask = {
    taskId: landUseTaskId(options.task.taskId, fieldId),
    catalogRowId: fieldId,
    question: options.task.question,
    jurisdictions,
    assignedRole: LAND_USE_ROLE,
    createdAt: options.task.createdAt,
  };
  const assignment = LandUseAssignment.parse({
    packetId: options.packetId,
    task,
    producedAt: options.producedAt,
    evidence,
    lookupLimitations,
    requiresLegalCounsel: options.requiresLegalCounsel,
  });
  // Payload rule: measure the request the assignment would send and refuse,
  // rather than truncate, when it would not fit the adapter's input cap.
  const probe = buildLandUseRequest(assignment, { maxElapsedMs: 1 });
  const requestBytes = Buffer.byteLength(probe.systemPrompt + probe.task, 'utf8');
  if (requestBytes > options.maxRequestBytes) {
    const largest = evidence
      .map((item) => ({
        locator: item.fact.supportingLocator ?? item.fact.factId,
        bytes: Buffer.byteLength(item.fact.supportingPassage, 'utf8'),
      }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 3)
      .map((entry) => `${entry.locator}: ${entry.bytes} B`)
      .join('; ');
    return {
      kind: 'refused',
      fieldId,
      reason: `the assignment for ${fieldId} would send ${requestBytes} bytes against a ${options.maxRequestBytes}-byte cap; split the largest provisions into subsections at the resolver (${largest}) or raise the cap`,
      excluded,
    };
  }
  return { kind: 'assignment', assignment, excluded, requestBytes };
}
