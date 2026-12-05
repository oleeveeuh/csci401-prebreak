/**
 * PB-044 (phase 1): the reference a run is scored against, and the human
 * classification of each disagreement.
 *
 * A `RunReference` holds, per catalog field, what an independent reference
 * (for the Sanger case, the stakeholder's consulting report) says: a value,
 * a conflict, an explicit limitation, or nothing (`not-addressed`). Each entry
 * names where in the reference it came from. A reference is never an engine
 * input; it is read only when scoring.
 *
 * The Sanger reference is transcribed from a private report, so only its
 * format and fictional examples are committed (see docs/run-scoring.md).
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';
import { getField, isKnownFieldId } from './field-catalog.js';
import { FindingValue } from './finding.js';

const Text = (max: number) => z.string().trim().min(1).max(max);

export const REFERENCE_OUTCOMES = [
  'value',
  'conflicting',
  'not-found',
  'unavailable',
  'requires-document',
  'not-applicable',
  'not-addressed',
] as const;
export const ReferenceOutcome = z.enum(REFERENCE_OUTCOMES);
export type ReferenceOutcome = z.infer<typeof ReferenceOutcome>;

export const ReferenceEntry = z
  .strictObject({
    fieldId: Id,
    outcome: ReferenceOutcome,
    /**
     * `value`: one or more acceptable encodings of the reference value.
     * `conflicting`: the competing values. Empty for every other outcome.
     */
    values: z.array(FindingValue).default([]),
    /** Where in the reference this came from (page, section, table). */
    referenceLocator: Text(512),
    note: Text(1024).optional(),
  })
  .superRefine((entry, ctx) => {
    const need = entry.outcome === 'value' ? 1 : entry.outcome === 'conflicting' ? 2 : 0;
    const ok = need === 0 ? entry.values.length === 0 : entry.values.length >= need;
    if (!ok)
      ctx.addIssue({
        code: 'custom',
        path: ['values'],
        message:
          need === 0
            ? `a ${entry.outcome} entry carries no values`
            : `a ${entry.outcome} entry needs at least ${need} value(s)`,
      });
    if (!isKnownFieldId(entry.fieldId))
      ctx.addIssue({
        code: 'custom',
        path: ['fieldId'],
        message: `${entry.fieldId} is not in the catalog`,
      });
    // A value of the wrong kind can never agree with the run, so it would
    // score every answer as wrong instead of flagging the reference (code
    // review fix).
    const kind = getField(entry.fieldId)?.valueKind;
    entry.values.forEach((value, index) => {
      if (kind !== undefined && value.kind !== kind)
        ctx.addIssue({
          code: 'custom',
          path: ['values', index, 'kind'],
          message: `${entry.fieldId} takes ${kind} values, not ${value.kind}`,
        });
    });
    // Competing values must compete: ["A", "A"] is one value, and any run
    // reporting A would match the whole conflict.
    if (entry.outcome === 'conflicting') {
      const distinct = new Set(entry.values.map((value) => canonicalValue(value)));
      if (distinct.size < 2)
        ctx.addIssue({
          code: 'custom',
          path: ['values'],
          message: 'a conflicting entry needs at least 2 different values',
        });
    }
  });

/** A value's identity for duplicate checks: text and lists ignore case and spacing. */
function canonicalValue(value: FindingValue): string {
  const norm = (text: string) => text.trim().replace(/\s+/gu, ' ').toLowerCase();
  if (value.kind === 'text') return `text:${norm(value.value)}`;
  if (value.kind === 'list')
    return `list:${JSON.stringify([...new Set(value.value.map(norm))].sort())}`;
  return `${value.kind}:${JSON.stringify(value.value)}`;
}
export type ReferenceEntry = z.infer<typeof ReferenceEntry>;

/** `run-reference-1`: one reference for one case. */
export const RunReference = z
  .strictObject({
    formatVersion: z.literal('run-reference-1'),
    caseId: Id,
    description: Text(1024),
    /** The date the reference speaks for; a newer source can legitimately differ. */
    referenceAsOf: IsoDate,
    /** True for made-up references used to test the scorer. */
    fictional: z.boolean(),
    entries: z.array(ReferenceEntry),
  })
  .superRefine((ref, ctx) => {
    const seen = new Set<string>();
    ref.entries.forEach((e, i) => {
      if (seen.has(e.fieldId))
        ctx.addIssue({
          code: 'custom',
          path: ['entries', i, 'fieldId'],
          message: 'field appears twice',
        });
      seen.add(e.fieldId);
    });
  });
export type RunReference = z.infer<typeof RunReference>;

/** Why our run and the reference differ on a field (Ian's first-run categories). */
export const DISAGREEMENT_CATEGORIES = [
  'scope',
  'date',
  'project-assumption',
  'source-change',
  'our-error',
  'possible-report-error',
] as const;
export const DisagreementCategory = z.enum(DISAGREEMENT_CATEGORIES);
export type DisagreementCategory = z.infer<typeof DisagreementCategory>;

/** A person's final classification of one disagreement. */
export const DisagreementClassification = z.strictObject({
  fieldId: Id,
  category: DisagreementCategory,
  note: Text(1024),
});
export type DisagreementClassification = z.infer<typeof DisagreementClassification>;
