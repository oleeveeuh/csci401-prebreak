/**
 * FieldCoverage (PB-011): one internal record per requested field, tracking
 * where that field's research stands during a run. Coverage states are
 * internal workspace state: they are never finding statuses, and the output
 * only ever sees them as attemptedFieldIds / remainingFieldIds.
 */
import { z } from 'zod';
import { Id } from './project-input.js';
import { RequestId } from './research-request.js';
import { FindingStatus, ValueKind } from './field-catalog.js';

/**
 * - pending: requested, not yet handed to anyone
 * - assigned: handed to a research round or agent
 * - attempted: researched, but without a finished finding yet
 * - completed: has a finished finding (`findingStatus` says which)
 * - remaining: the run stopped before the field was completed
 */
export const COVERAGE_STATES = [
  'pending',
  'assigned',
  'attempted',
  'completed',
  'remaining',
] as const;
export const CoverageState = z.enum(COVERAGE_STATES);
export type CoverageState = z.infer<typeof CoverageState>;

export const FieldCoverageRecord = z
  .strictObject({
    fieldId: Id,
    /** Copied from the catalog when coverage is created. */
    domain: Id,
    valueKind: ValueKind,
    state: CoverageState,
    /** The finished finding's status; present exactly when state is completed. */
    findingStatus: FindingStatus.optional(),
    // PROVISIONAL(Q7, existingFindings on a resumed run): the sponsor hasn't said
    // whether a field with an existing finding is skipped, re-verified, or only
    // used as an input. Until then it still starts pending, and its existing
    // status is noted here for the planner to decide.
    existingFindingStatus: FindingStatus.optional(),
  })
  .superRefine((record, ctx) => {
    if ((record.state === 'completed') !== (record.findingStatus !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['findingStatus'],
        message:
          record.state === 'completed'
            ? `completed field ${record.fieldId} needs a finding status`
            : `field ${record.fieldId} is ${record.state} and must not carry a finding status`,
      });
    }
  });
export type FieldCoverageRecord = z.infer<typeof FieldCoverageRecord>;

export const FieldCoverage = z
  .strictObject({
    coverageVersion: z.literal(1),
    taskId: RequestId,
    /** The catalog the domains and value kinds were copied from. */
    catalog: z.strictObject({ id: Id, version: z.number().int().positive() }),
    /** One record per requested field, in request order. */
    records: z.array(FieldCoverageRecord).min(1),
  })
  .superRefine((coverage, ctx) => {
    const seen = new Set<string>();
    coverage.records.forEach((record, index) => {
      if (seen.has(record.fieldId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['records', index, 'fieldId'],
          message: `field ${record.fieldId} has more than one coverage record`,
        });
      }
      seen.add(record.fieldId);
    });
  });
export type FieldCoverage = z.infer<typeof FieldCoverage>;
