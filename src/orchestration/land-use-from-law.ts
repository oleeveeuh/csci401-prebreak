/**
 * PB-032: build a land-use assignment from PB-029's code-and-statute output.
 *
 * PB-029 quotes current provisions verbatim and labels each with a treatment;
 * it does not interpret them into field values. This module is the
 * deterministic bridge. For one task and one requested `land_use.*` or
 * `standards.*` field it turns each current provision PB-029 proposed under
 * that field into one assignment evidence item: the quoted text is the fact's
 * value and supporting passage, the pin cite is the locator, PB-029's
 * `SourceRecord` is the source, and PB-029's evidence, fact, and source IDs are
 * kept so a later PB-021 adoption can refer to the same records.
 *
 * Decisions:
 *
 *   - Treatment mapping: PB-029 `binding` becomes `binding-requirement` and
 *     `guidance` stays `guidance`. PB-029 `summary` provisions (secondary
 *     sources and commercial databases) are EXCLUDED rather than relabelled.
 *     A third party's summary is neither a requirement, agency guidance, nor an
 *     inference drawn from the quoted law; carrying it as evidence would let a
 *     blog post stand behind a field conclusion. Exclusions are returned to the
 *     caller and noted in the assignment's `lookupLimitations`.
 *   - Only current provisions qualify. PB-029 already withholds evidence IDs
 *     from superseded and not-yet-effective provisions; those that bear on the
 *     field are reported as excluded so the caller can see what was left out.
 *   - `effectiveOn` is copied from PB-029's assessment, which took it from the
 *     provision itself. Nothing is filled in from retrieval or publication
 *     dates. No value, date, or source is invented here.
 *   - The task's jurisdictions are the union of the caller's list and the
 *     jurisdictions of the included sources, because the assignment schema
 *     requires every source jurisdiction to be listed.
 *   - No evidence is a refusal, not an assignment. When no current provision
 *     bears on the field, or PB-029 returned `not-found` / `unavailable`, the
 *     caller leaves the field in `remainingFieldIds` and nothing is sent to a
 *     model. Asking for a field outside `land_use` / `standards` is a caller
 *     error and throws.
 *
 * Every fact built here carries PB-029's `direct-source-quotation` derivation,
 * which the validator in land-use.ts reads as "quoted passage, not a value
 * candidate": complementary provisions never count as competing values.
 */
import { z } from 'zod';
import { LAND_USE_ROLE } from '../agents/land-use.js';
import { Id, IsoDate, Jurisdiction } from '../schemas/project-input.js';
import { getField } from '../schemas/field-catalog.js';
import type { ResearchTask } from '../schemas/research-packet.js';
import {
  LAW_DOMAINS,
  type CodeStatuteOutcome,
  type Treatment as LawTreatment,
} from './code-statute-search.js';
import { LandUseAssignment, type LandUseAssessment } from './land-use.js';

/** The part of a PB-029 outcome this bridge reads. */
export type LawHandoff = Pick<CodeStatuteOutcome, 'result' | 'proposals'>;

/** Maximum caller-supplied limitations, leaving room for the notes added here. */
const MAX_CALLER_LIMITATIONS = 28;

export const LandUseFromLawOptions = z.strictObject({
  /** The one `land_use.*` or `standards.*` field the assignment is for. */
  fieldId: Id,
  packetId: Id,
  producedAt: IsoDate,
  task: z.strictObject({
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
});
export type LandUseFromLawOptions = z.infer<typeof LandUseFromLawOptions>;

/** A provision that bears on the field but was left out, and why. */
export type ExcludedProvision = {
  locator: string;
  sourceId: string;
  reason: string;
};

export type LandUseFromLaw =
  | { kind: 'assignment'; assignment: LandUseAssignment; excluded: ExcludedProvision[] }
  | { kind: 'refused'; fieldId: string; reason: string; excluded: ExcludedProvision[] };

/** PB-029 treatment to PB-032 treatment. `summary` has no entry: it is excluded. */
export const LAW_TREATMENT_TO_ASSESSMENT: Readonly<
  Partial<Record<LawTreatment, LandUseAssessment['treatment']>>
> = {
  binding: 'binding-requirement',
  guidance: 'guidance',
};

function clip(text: string): string {
  return text.length <= 1024 ? text : `${text.slice(0, 1021)}...`;
}

function listLocators(entries: readonly ExcludedProvision[]): string {
  return entries.map((entry) => entry.locator).join('; ');
}

/**
 * Build the assignment for one field from PB-029's outcome, or refuse it.
 * Deterministic; no network, model, or evidence write. Throws only on a caller
 * error (wrong field, wrong task) or an internally inconsistent handoff.
 */
export function buildLandUseAssignmentFromLaw(handoff: LawHandoff, input: unknown): LandUseFromLaw {
  const options = LandUseFromLawOptions.parse(input);
  const { fieldId } = options;
  const field = getField(fieldId);
  if (!field || !LAW_DOMAINS.has(field.domain)) {
    throw new Error(
      `Land-use assignment rejected: ${fieldId} is not a known land_use or standards field`,
    );
  }
  const { result, proposals } = handoff;
  if (proposals.taskId !== options.task.taskId) {
    throw new Error(
      `Land-use assignment rejected: PB-029 proposals belong to task ${proposals.taskId}, not ${options.task.taskId}`,
    );
  }
  if (result.kind === 'not-found') {
    return {
      kind: 'refused',
      fieldId,
      reason: `PB-029 found no governing authority: ${result.searchNote}`,
      excluded: [],
    };
  }
  if (result.kind === 'unavailable') {
    return {
      kind: 'refused',
      fieldId,
      reason: `PB-029 could not search the codes: ${result.reason}`,
      excluded: [],
    };
  }

  const evidenceById = new Map(proposals.evidence.map((item) => [item.evidenceId, item]));
  const sourceById = new Map(proposals.sources.map((source) => [source.sourceId, source]));
  const assessmentById = new Map(result.assessments.map((a) => [a.evidenceId, a]));

  const evidence: LandUseAssignment['evidence'] = [];
  const excluded: ExcludedProvision[] = [];
  const notInForce: ExcludedProvision[] = [];
  const summaries: ExcludedProvision[] = [];

  for (const entry of result.provisions) {
    const { provision, sourceId } = entry;
    if (!provision.fieldIds.includes(fieldId)) continue;
    const exclude = (reason: string, bucket?: ExcludedProvision[]) => {
      const record = { locator: provision.locator, sourceId, reason };
      excluded.push(record);
      bucket?.push(record);
    };
    if (provision.status !== 'current') {
      exclude(`${provision.status} provision; not law in force`, notInForce);
      continue;
    }
    const at = entry.proposedFor.indexOf(fieldId);
    if (at < 0) {
      exclude('PB-029 did not propose it for this field (the field was outside its request)');
      continue;
    }
    const treatment = LAW_TREATMENT_TO_ASSESSMENT[entry.treatment];
    if (treatment === undefined) {
      exclude(
        `${entry.treatment} from a ${sourceById.get(sourceId)?.authority ?? 'non-primary'} source; not evidence of the law`,
        summaries,
      );
      continue;
    }
    const evidenceId = entry.evidenceIds[at];
    const item = evidenceId === undefined ? undefined : evidenceById.get(evidenceId);
    const source = sourceById.get(sourceId);
    const assessment = evidenceId === undefined ? undefined : assessmentById.get(evidenceId);
    if (!evidenceId || !item || !source || !assessment) {
      throw new Error(
        `PB-029 handoff is inconsistent: ${provision.locator} for ${fieldId} is missing its evidence, fact, source, or assessment`,
      );
    }
    if (item.subjectId !== fieldId || item.fact.sourceId !== sourceId) {
      throw new Error(
        `PB-029 handoff is inconsistent: evidence ${evidenceId} does not belong to ${fieldId} from ${sourceId}`,
      );
    }
    if (assessment.treatment !== entry.treatment) {
      throw new Error(
        `PB-029 handoff is inconsistent: assessment for ${evidenceId} disagrees with the recorded treatment`,
      );
    }
    evidence.push({
      assessment: {
        evidenceId,
        treatment,
        ...(assessment.effectiveOn !== undefined ? { effectiveOn: assessment.effectiveOn } : {}),
      },
      fact: item.fact,
      source,
    });
  }

  if (evidence.length === 0) {
    const reason =
      excluded.length === 0
        ? `PB-029 recorded no provision bearing on ${fieldId}`
        : `PB-029 recorded no usable provision bearing on ${fieldId}; excluded: ${listLocators(excluded)}`;
    return { kind: 'refused', fieldId, reason: clip(reason), excluded };
  }
  if (evidence.length > 32) {
    return {
      kind: 'refused',
      fieldId,
      reason: `${evidence.length} current provisions bear on ${fieldId}; an assignment holds at most 32, so split the request by subsection or topic`,
      excluded,
    };
  }

  const lookupLimitations = [...options.lookupLimitations];
  if (notInForce.length > 0) {
    lookupLimitations.push(
      clip(
        `PB-029 recorded ${notInForce.length} provision(s) bearing on ${fieldId} that are not in force (superseded or not yet effective) and were excluded: ${listLocators(notInForce)}`,
      ),
    );
  }
  if (summaries.length > 0) {
    lookupLimitations.push(
      clip(
        `PB-029 recorded ${summaries.length} secondary-source summary provision(s) bearing on ${fieldId} that were excluded from evidence: ${listLocators(summaries)}`,
      ),
    );
  }
  const includedSources = new Set(evidence.map((item) => item.source.sourceId));
  for (const disagreement of result.textDisagreements) {
    if (!disagreement.sourceIds.some((id) => includedSources.has(id))) continue;
    lookupLimitations.push(
      clip(
        `PB-029 flagged a text disagreement at ${disagreement.locator} between sources ${disagreement.sourceIds.join(', ')}; confirm against the official code`,
      ),
    );
  }

  const jurisdictions = [...options.task.jurisdictions];
  for (const item of evidence) {
    const jurisdiction = item.source.jurisdiction;
    if (jurisdiction !== undefined && !jurisdictions.includes(jurisdiction)) {
      jurisdictions.push(jurisdiction);
    }
  }
  const task: ResearchTask = {
    taskId: options.task.taskId,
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
  return { kind: 'assignment', assignment, excluded };
}
