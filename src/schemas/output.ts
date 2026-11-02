/**
 * ResearchOutput: what the engine returns to Prebreak for one run, in the
 * sponsor's output format. Findings are grouped into dossier patches, each of
 * which carries the sources its findings cite.
 */
import { z } from 'zod';
import { Id, Jurisdiction } from './project-input.js';
import { getField, isKnownFieldId } from './field-catalog.js';
import { AuthorityLevel } from './field-catalog.js';
import { AuthorityClassification } from './evidence.js';
import { Finding, findingValues, LegacyFinding } from './finding.js';

export const OutputSource = z.strictObject({
  id: Id,
  /** Open vocabulary; the sponsor example uses `assessor`, `gis`, and `permit-record`. */
  sourceType: z.string().trim().min(1),
  publisher: z.string().trim().min(1),
  title: z.string().trim().min(1),
  locator: z.string().trim().min(1),
  primary: z.boolean(),
});
export type OutputSource = z.infer<typeof OutputSource>;

/**
 * One authority or database searched while producing a patch's findings
 * (ADR: docs/adr/0001-output-contract.md). The entry carries the query and
 * whether it found anything, so searches that came up empty stay visible.
 * `authority` is the internal binding classification, exported verbatim from
 * the packet that recorded it; `authorityLevel` is the catalog's issuing-level
 * vocabulary and attaches HERE — the sponsor fixes the source and fact shapes,
 * which have no room for it — and is present only when explicitly known. No
 * level is ever inferred from a classification, publisher, or jurisdiction.
 */
export const AuthoritySearch = z.strictObject({
  name: z.string().trim().min(1).max(256),
  query: z.string().trim().min(1).max(1024),
  found: z.boolean(),
  jurisdiction: Jurisdiction.optional(),
  authority: AuthorityClassification.optional(),
  authorityLevel: AuthorityLevel.optional(),
});
export type AuthoritySearch = z.infer<typeof AuthoritySearch>;

/**
 * Finalized patch collections (ADR: docs/adr/0001-output-contract.md).
 * `controls` is reserved by the sponsor's format but never defined: every
 * stakeholder example shows an empty array and no content shape exists, so
 * the engine emits `[]` and any element is a contract error. Both arrays are
 * always present, never omitted, matching the sponsor example.
 */
const outputCollections = {
  controls: z.array(z.unknown()).max(0, {
    message: 'controls has no stakeholder-defined content; the engine always emits an empty array',
  }),
  authoritySearches: z.array(AuthoritySearch),
};

/**
 * Patch/output schemas. The finalized and legacy readers are written out in
 * full — Zod's type inference cannot resolve a field passed through a
 * generic parameter, and the public patch/output types must stay precise —
 * with the shared envelope fields defined once so the two variants cannot
 * drift. The legacy variant keeps PB-004's provisional collections: both
 * arrays accepted any JSON content and were written only as `[]`.
 */
const outputEnvelope = {
  summary: z.string().trim().min(1),
  attemptedFieldIds: z.array(Id),
  remainingFieldIds: z.array(Id),
  supportingPaths: z.array(z.string().trim().min(1)),
};
const patchEnvelope = {
  id: Id,
  sources: z.array(OutputSource),
};

export const DossierPatch = z.strictObject({
  ...patchEnvelope,
  facts: z.array(Finding),
  ...outputCollections,
});
export type DossierPatch = z.infer<typeof DossierPatch>;

export const ResearchOutput = z.strictObject({
  ...outputEnvelope,
  dossierPatches: z.array(DossierPatch),
});
export type ResearchOutput = z.infer<typeof ResearchOutput>;

/** The union the legacy reader validates `research-result-1` output against. */
export const LegacyDossierPatch = z.strictObject({
  ...patchEnvelope,
  facts: z.array(LegacyFinding),
  controls: z.array(z.unknown()),
  authoritySearches: z.array(z.unknown()),
});
export type LegacyDossierPatch = z.infer<typeof LegacyDossierPatch>;

export const LegacyResearchOutput = z.strictObject({
  ...outputEnvelope,
  dossierPatches: z.array(LegacyDossierPatch),
});
export type LegacyResearchOutput = z.infer<typeof LegacyResearchOutput>;

/**
 * Cross-field validation for an output. Separate from the base schema so
 * callers can distinguish shape errors from semantic errors.
 */
export class OutputValidationError extends Error {
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(`${message}: ${issues.join('; ')}`);
    this.name = 'OutputValidationError';
  }
}

/**
 * Reference and placement rules shared by the finalized and legacy readers.
 * `finalized` adds the PB-042 placement rules on top of the PB-004 checks;
 * legacy snapshots are validated exactly as PB-004/PB-019 wrote them, so
 * prior exports are never judged by rules adopted after they were saved.
 */
function validateOutputIn(
  candidate: ResearchOutput | LegacyResearchOutput,
  finalized: boolean,
): string[] {
  const issues: string[] = [];

  const attempted = new Set(candidate.attemptedFieldIds);
  for (const fieldId of [...candidate.attemptedFieldIds, ...candidate.remainingFieldIds]) {
    if (!isKnownFieldId(fieldId)) {
      issues.push(`run field ${fieldId} is not in the catalog`);
    }
  }
  for (const fieldId of candidate.remainingFieldIds) {
    if (attempted.has(fieldId)) {
      issues.push(`field ${fieldId} is both attempted and remaining`);
    }
  }

  // Findings may reference each other across patches, so collect them first.
  const outputFieldIds = new Set(
    candidate.dossierPatches.flatMap((patch) => patch.facts.map((fact) => fact.fieldId)),
  );
  const findingFieldIds = new Set<string>();
  for (const patch of candidate.dossierPatches) {
    const sourceIds = new Set<string>();
    for (const source of patch.sources) {
      if (sourceIds.has(source.id)) {
        issues.push(`patch ${patch.id} repeats source ${source.id}`);
      }
      sourceIds.add(source.id);
    }

    for (const fact of patch.facts) {
      const where = `patch ${patch.id} fact ${fact.fieldId}`;
      const field = getField(fact.fieldId);
      if (field === undefined) {
        issues.push(`${where} is not in the catalog`);
      }
      if (findingFieldIds.has(fact.fieldId)) {
        issues.push(`${where} has more than one finding`);
      }
      findingFieldIds.add(fact.fieldId);
      if (!attempted.has(fact.fieldId)) {
        issues.push(`${where} is not in attemptedFieldIds`);
      }

      const cited = [
        ...fact.sourceIds,
        ...fact.candidates.flatMap((candidate) => candidate.sourceIds),
      ];
      for (const sourceId of new Set(cited)) {
        if (!sourceIds.has(sourceId)) {
          issues.push(`${where} cites unknown source ${sourceId}`);
        }
      }

      if (fact.status === 'derived' || fact.status === 'not-applicable') {
        for (const inputFactId of fact.inputFactIds) {
          if (inputFactId === fact.fieldId || !outputFieldIds.has(inputFactId)) {
            issues.push(`${where} uses input fact ${inputFactId}, which is not another finding`);
          }
        }
      }

      if (field !== undefined) {
        for (const value of findingValues(fact)) {
          if (value.kind !== field.valueKind) {
            issues.push(
              `${where} has a ${value.kind} value; the catalog expects ${field.valueKind}`,
            );
          }
        }
      }

      if (finalized) {
        if (fact.status !== 'conflicting' && fact.candidates.length > 0) {
          issues.push(`${where} carries candidates without conflicting status`);
        }
        if (fact.status === 'conflicting') {
          const candidateCitations = new Set(fact.candidates.flatMap((c) => c.sourceIds));
          if (
            new Set(fact.sourceIds).size !== candidateCitations.size ||
            fact.sourceIds.some((id) => !candidateCitations.has(id))
          ) {
            issues.push(`${where} sourceIds must retain all candidate citations`);
          }
        }
        if (
          fact.inputFactIds.length > 0 &&
          fact.status !== 'derived' &&
          fact.status !== 'not-applicable'
        ) {
          issues.push(`${where} carries input facts without derived or not-applicable status`);
        }
      }
    }
  }

  return issues;
}

/**
 * Validate an output's references against its own sources and the catalog,
 * plus the PB-042 finalized placement rules.
 * @param candidate the parsed-by-Zod output to validate.
 * @returns the same output, typed.
 * @throws OutputValidationError when semantic invariants are violated.
 */
export function validateOutput(candidate: ResearchOutput): ResearchOutput {
  const issues = validateOutputIn(candidate, true);
  if (issues.length > 0) {
    throw new OutputValidationError('research output failed validation', issues);
  }
  return candidate;
}

/**
 * Validate a `research-result-1` output under the provisional rules it was
 * written with, so prior snapshots stay readable without reinterpretation.
 */
export function validateLegacyOutput(candidate: LegacyResearchOutput): LegacyResearchOutput {
  const issues = validateOutputIn(candidate, false);
  if (issues.length > 0) {
    throw new OutputValidationError('legacy research output failed validation', issues);
  }
  return candidate;
}

/** Parse and validate an output from unknown JSON. */
export function parseOutput(input: unknown): ResearchOutput {
  return validateOutput(ResearchOutput.parse(input));
}

/** Parse and validate a provisional-era output from unknown JSON. */
export function parseLegacyOutput(input: unknown): LegacyResearchOutput {
  return validateLegacyOutput(LegacyResearchOutput.parse(input));
}
