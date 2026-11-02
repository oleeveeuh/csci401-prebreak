/**
 * PB-032: evidence for a land-use assignment from PB-028's zoning and planning
 * output.
 *
 * PB-028 proposes one value per source for the `land_use.*` designation
 * fields (base zoning, general plan, overlays, specific plan, housing
 * element). Each of its evidence items for the requested field becomes one
 * VALUE CANDIDATE in the assignment, unchanged: PB-028's fact (derivation
 * `source-extracted-value`), its `SourceRecord`, and its evidence, fact, and
 * source IDs, so a later PB-021 adoption can refer to the same records.
 *
 * Decisions:
 *
 *   - Treatment follows the source's legal weight by the shared rule in
 *     land-use.ts: a value read from the ordinance or zoning code is a
 *     `binding-requirement`; a value read from an agency record or map
 *     (county assessor, GIS portal) is `guidance`, because the record reports
 *     the law without being it; a value from a secondary source or commercial
 *     database is a summary and is excluded, with the exclusion noted.
 *   - `effectiveOn` is copied only from a candidate whose PB-028 `dateKind` is
 *     `effective`. `data-as-of` and `published` dates stay in the PB-028
 *     artifact; they are not effective dates and are not promoted.
 *   - PB-028's own conflict record for the field is carried as a limitation so
 *     the reader sees the stage disagreed with itself; the validator will
 *     still require `conflicting` because the candidates differ.
 *   - `ambiguous`, `split-zoned`, `wrong-jurisdiction`, `not-found`, and
 *     `unavailable` outcomes supply no candidate. The part says why; beside
 *     PB-029 passages that reason becomes a limitation, alone it is a refusal.
 *     None of them may be read as a confirmed value.
 */
import { getField } from '../schemas/field-catalog.js';
import { LAW_DOMAINS } from './code-statute-search.js';
import type { ZoningPlanningOutcome } from './zoning-planning.js';
import {
  assessmentTreatmentFor,
  type LandUseEvidenceItem,
  type LandUseEvidenceParts,
  type LandUseExcludedCandidate,
} from './land-use.js';

/** The part of a PB-028 outcome this bridge reads. */
export type ZoningHandoff = Pick<ZoningPlanningOutcome, 'result' | 'proposals'>;

const STAGE = 'PB-028';

function clip(text: string): string {
  return text.length <= 1024 ? text : `${text.slice(0, 1021)}...`;
}

function describe(entries: readonly LandUseExcludedCandidate[]): string {
  return entries.map((entry) => entry.locator ?? entry.sourceId).join('; ');
}

/**
 * The evidence PB-028's outcome contributes for one field. Deterministic; no
 * network, model, or evidence write. Throws only on a caller error (wrong
 * field) or an internally inconsistent handoff.
 */
export function landUseEvidenceFromZoning(
  handoff: ZoningHandoff,
  fieldId: string,
): LandUseEvidenceParts {
  const field = getField(fieldId);
  if (!field || !LAW_DOMAINS.has(field.domain)) {
    throw new Error(
      `Land-use assignment rejected: ${fieldId} is not a known land_use or standards field`,
    );
  }
  const { result, proposals } = handoff;
  const taskId = proposals.taskId;
  const empty = (refusal: string): LandUseEvidenceParts => ({
    stage: STAGE,
    taskId,
    evidence: [],
    excluded: [],
    limitations: [],
    refusal: clip(refusal),
  });

  switch (result.kind) {
    case 'not-found':
      return empty(`PB-028 found no zoning record: ${result.searchNote}`);
    case 'unavailable':
      return empty(`PB-028 could not reach its zoning source: ${result.reason}`);
    case 'ambiguous':
      return empty(
        `PB-028 matched ${result.candidates.length} parcels and could not choose one: ${result.candidates
          .map((candidate) => candidate.description)
          .join('; ')}`,
      );
    case 'split-zoned':
      return empty(
        `PB-028 reports the parcel is split-zoned (${result.zones.join(', ')}); a person must decide: ${result.description}`,
      );
    case 'wrong-jurisdiction':
      return empty(
        `PB-028 answered for the wrong jurisdiction (expected ${result.expected}, received ${result.received}): ${result.reason}`,
      );
    case 'found':
      break;
  }

  const sourceById = new Map(proposals.sources.map((source) => [source.sourceId, source]));
  const candidates = result.fields[fieldId] ?? [];
  const evidence: LandUseEvidenceItem[] = [];
  const excluded: LandUseExcludedCandidate[] = [];

  for (const item of proposals.evidence) {
    if (item.subjectId !== fieldId) continue;
    const source = sourceById.get(item.fact.sourceId);
    if (!source) {
      throw new Error(
        `PB-028 handoff is inconsistent: evidence ${item.evidenceId} cites a source the proposals do not carry`,
      );
    }
    const treatment = assessmentTreatmentFor(source.authority);
    if (treatment === undefined) {
      excluded.push({
        ...(item.fact.supportingLocator !== undefined
          ? { locator: item.fact.supportingLocator }
          : {}),
        sourceId: source.sourceId,
        reason: `summary value from a ${source.authority} source; not evidence of the law`,
      });
      continue;
    }
    // The artifact keeps each candidate's date and what it means; only an
    // explicit effective date becomes the assessment's effectiveOn.
    const candidate = candidates.find(
      (c) =>
        proposals.sources[c.sourceIndex]?.sourceId === source.sourceId &&
        c.supportingPassage === item.fact.supportingPassage,
    );
    const effectiveOn =
      candidate?.dateKind === 'effective' && candidate.date !== undefined
        ? candidate.date
        : undefined;
    evidence.push({
      assessment: {
        evidenceId: item.evidenceId,
        treatment,
        ...(effectiveOn !== undefined ? { effectiveOn } : {}),
      },
      fact: item.fact,
      source,
    });
  }

  const limitations: string[] = [];
  if (excluded.length > 0) {
    limitations.push(
      clip(
        `PB-028 recorded ${excluded.length} summary-source value(s) for ${fieldId} that were excluded from evidence: ${describe(excluded)}`,
      ),
    );
  }
  for (const conflict of proposals.conflicts) {
    if (conflict.subjectId !== fieldId) continue;
    limitations.push(clip(`PB-028 recorded a conflict for ${fieldId}: ${conflict.description}`));
  }
  const rejected = result.rejectedCandidates.filter((entry) => entry.fieldId === fieldId);
  if (rejected.length > 0) {
    limitations.push(
      clip(
        `PB-028 rejected ${rejected.length} candidate(s) for ${fieldId} from another jurisdiction: ${rejected
          .map((entry) => `${entry.sourceName} (${entry.reason})`)
          .join('; ')}`,
      ),
    );
  }

  const parts: LandUseEvidenceParts = { stage: STAGE, taskId, evidence, excluded, limitations };
  if (evidence.length === 0) {
    const outOfScope = result.outOfScope.find((entry) => entry.fieldId === fieldId);
    parts.refusal = clip(
      excluded.length > 0
        ? `PB-028 recorded no usable value for ${fieldId}; excluded: ${describe(excluded)}`
        : outOfScope
          ? `PB-028 did not propose ${fieldId}: ${outOfScope.reason}`
          : `PB-028 recorded no value for ${fieldId}`,
    );
  }
  return parts;
}
