/**
 * PB-032: evidence for a land-use assignment from PB-029's code-and-statute
 * output.
 *
 * PB-029 quotes current provisions verbatim and labels each with a treatment;
 * it does not interpret them into field values. This module is the
 * deterministic bridge. For one field it turns each current provision PB-029
 * proposed under that field into one assignment evidence item: the quoted
 * text is the fact's value and supporting passage, the pin cite is the
 * locator, PB-029's `SourceRecord` is the source, and PB-029's evidence, fact,
 * and source IDs are kept so a later PB-021 adoption can refer to the same
 * records. The assembly in land-use-assembly.ts turns these parts, alone or
 * beside PB-028's value candidates, into the assignment.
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
 *   - No evidence is a refusal, not an assignment. When no current provision
 *     bears on the field, or PB-029 returned `not-found` / `unavailable`, the
 *     part says why; the assembly leaves the field in `remainingFieldIds` if no
 *     other stage supplied evidence either. Asking for a field outside
 *     `land_use` / `standards` is a caller error and throws.
 *
 * Every fact built here carries PB-029's `direct-source-quotation` derivation,
 * which the validator in land-use.ts reads as "quoted passage, not a value
 * candidate": complementary provisions never count as competing values.
 */
import { getField } from '../schemas/field-catalog.js';
import {
  LAW_DOMAINS,
  type CodeStatuteOutcome,
  type Treatment as LawTreatment,
} from './code-statute-search.js';
import type {
  LandUseAssessment,
  LandUseEvidenceItem,
  LandUseEvidenceParts,
  LandUseExcludedCandidate,
} from './land-use.js';

/** The part of a PB-029 outcome this bridge reads. */
export type LawHandoff = Pick<CodeStatuteOutcome, 'result' | 'proposals'>;

/** A provision that bears on the field but was left out, and why. */
export type ExcludedProvision = LandUseExcludedCandidate & { locator: string };

/** PB-029 treatment to PB-032 treatment. `summary` has no entry: it is excluded. */
export const LAW_TREATMENT_TO_ASSESSMENT: Readonly<
  Partial<Record<LawTreatment, LandUseAssessment['treatment']>>
> = {
  binding: 'binding-requirement',
  guidance: 'guidance',
};

const STAGE = 'PB-029';

function clip(text: string): string {
  return text.length <= 1024 ? text : `${text.slice(0, 1021)}...`;
}

function listLocators(entries: readonly ExcludedProvision[]): string {
  return entries.map((entry) => entry.locator).join('; ');
}

/** Throw unless the field is one PB-032 may take. */
export function assertLandUseField(fieldId: string): void {
  const field = getField(fieldId);
  if (!field || !LAW_DOMAINS.has(field.domain)) {
    throw new Error(
      `Land-use assignment rejected: ${fieldId} is not a known land_use or standards field`,
    );
  }
}

/**
 * The evidence PB-029's outcome contributes for one field. Deterministic; no
 * network, model, or evidence write. Throws only on a caller error (wrong
 * field) or an internally inconsistent handoff.
 */
export function landUseEvidenceFromLaw(handoff: LawHandoff, fieldId: string): LandUseEvidenceParts {
  assertLandUseField(fieldId);
  const { result, proposals } = handoff;
  const taskId = proposals.taskId;
  if (result.kind === 'not-found') {
    return {
      stage: STAGE,
      taskId,
      evidence: [],
      excluded: [],
      limitations: [],
      refusal: clip(`PB-029 found no governing authority: ${result.searchNote}`),
    };
  }
  if (result.kind === 'unavailable') {
    return {
      stage: STAGE,
      taskId,
      evidence: [],
      excluded: [],
      limitations: [],
      refusal: clip(`PB-029 could not search the codes: ${result.reason}`),
    };
  }

  const evidenceById = new Map(proposals.evidence.map((item) => [item.evidenceId, item]));
  const sourceById = new Map(proposals.sources.map((source) => [source.sourceId, source]));
  const assessmentById = new Map(result.assessments.map((a) => [a.evidenceId, a]));

  const evidence: LandUseEvidenceItem[] = [];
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
      const authority = sourceById.get(sourceId)?.authority ?? 'non-primary';
      exclude(`${entry.treatment} from a ${authority} source; not evidence of the law`, summaries);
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

  const limitations: string[] = [];
  if (notInForce.length > 0) {
    limitations.push(
      clip(
        `PB-029 recorded ${notInForce.length} provision(s) bearing on ${fieldId} that are not in force (superseded or not yet effective) and were excluded: ${listLocators(notInForce)}`,
      ),
    );
  }
  if (summaries.length > 0) {
    limitations.push(
      clip(
        `PB-029 recorded ${summaries.length} secondary-source summary provision(s) bearing on ${fieldId} that were excluded from evidence: ${listLocators(summaries)}`,
      ),
    );
  }
  const includedSources = new Set(evidence.map((item) => item.source.sourceId));
  for (const disagreement of result.textDisagreements) {
    if (!disagreement.sourceIds.some((id) => includedSources.has(id))) continue;
    limitations.push(
      clip(
        `PB-029 flagged a text disagreement at ${disagreement.locator} between sources ${disagreement.sourceIds.join(', ')}; confirm against the official code`,
      ),
    );
  }

  const parts: LandUseEvidenceParts = { stage: STAGE, taskId, evidence, excluded, limitations };
  if (evidence.length === 0) {
    parts.refusal = clip(
      excluded.length === 0
        ? `PB-029 recorded no provision bearing on ${fieldId}`
        : `PB-029 recorded no usable provision bearing on ${fieldId}; excluded: ${listLocators(excluded)}`,
    );
  }
  return parts;
}
