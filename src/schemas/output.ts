/**
 * ResearchOutput: what the engine returns to Prebreak for one run, in the
 * sponsor's output format. Findings are grouped into dossier patches, each of
 * which carries the sources its findings cite.
 */
import { z } from 'zod';
import { Id } from './project-input.js';
import { getField, isKnownFieldId } from './field-catalog.js';
import { Finding, findingValues } from './finding.js';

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

export const DossierPatch = z.strictObject({
  id: Id,
  facts: z.array(Finding),
  sources: z.array(OutputSource),
  // Q3 is our open question to the sponsor: what shape do controls and
  // authority searches take, and where do the catalog's authority levels attach?
  // PROVISIONAL(Q3, controls shape): always empty in the sponsor example.
  controls: z.array(z.unknown()),
  // PROVISIONAL(Q3, authority search shape): always empty in the sponsor example.
  authoritySearches: z.array(z.unknown()),
});
export type DossierPatch = z.infer<typeof DossierPatch>;

export const ResearchOutput = z.strictObject({
  summary: z.string().trim().min(1),
  dossierPatches: z.array(DossierPatch),
  attemptedFieldIds: z.array(Id),
  remainingFieldIds: z.array(Id),
  supportingPaths: z.array(z.string().trim().min(1)),
});
export type ResearchOutput = z.infer<typeof ResearchOutput>;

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
 * Validate an output's references against its own sources and the catalog.
 * @param candidate the parsed-by-Zod output to validate.
 * @returns the same output, typed.
 * @throws OutputValidationError when semantic invariants are violated.
 */
export function validateOutput(candidate: ResearchOutput): ResearchOutput {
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
    }
  }

  if (issues.length > 0) {
    throw new OutputValidationError('research output failed validation', issues);
  }
  return candidate;
}

/** Parse and validate an output from unknown JSON. */
export function parseOutput(input: unknown): ResearchOutput {
  return validateOutput(ResearchOutput.parse(input));
}
