import { afterEach, describe, expect, it } from 'vitest';
import {
  buildLandUseRequest,
  isValueCandidate,
  landUseAssignmentHash,
  validateLandUseResult,
} from '../../src/orchestration/land-use.js';
import {
  buildLandUseAssignment,
  buildLandUseAssignmentFromLaw,
} from '../../src/orchestration/land-use-assembly.js';
import {
  NEIGHBORTON,
  assignmentOptions,
  cleanupLookupWorkspaces,
  prepareLookupWorkspace,
  runLaw,
  runZoning,
  syntheticResult,
} from '../helpers/land-use-fixtures.js';

afterEach(cleanupLookupWorkspaces);

const FIELD = 'land_use.base_zoning_code';

describe('PB-032 assignment assembled from PB-028 and PB-029', () => {
  it('holds a PB-028 value candidate beside a PB-029 passage for one field', async () => {
    const w = await prepareLookupWorkspace('assembly-both');
    const zoning = await runZoning(w);
    const law = await runLaw(w, { mode: 'related', relatedJurisdictions: [NEIGHBORTON] });
    const built = buildLandUseAssignment(
      { zoning, law },
      assignmentOptions(w, FIELD, {
        task: {
          taskId: w.taskId,
          question: 'What zoning applies, and what does the sphere-of-influence city require?',
          jurisdictions: ['US-CA'],
          createdAt: '2026-11-01',
        },
      }),
    );
    if (built.kind !== 'assignment') throw new Error(built.reason);
    const { assignment } = built;
    expect(assignment.evidence.map((item) => isValueCandidate(item.fact))).toEqual([true, false]);
    expect(assignment.evidence.map((item) => item.fact.value)).toEqual([
      'R-1',
      expect.stringContaining('prezoned'),
    ]);
    expect(assignment.evidence[1]!.fact.supportingLocator).toBe('Sec. 90.10');
    expect(assignment.task.jurisdictions).toEqual(['US-CA', 'Example', 'Neighborton']);
    expect(assignment.lookupLimitations).toEqual([]);
    expect(built.excluded).toEqual([]);
    // Evidenced on the candidate, with the passage kept verbatim; the passage can't be the value.
    const accepted = validateLandUseResult(
      assignment,
      syntheticResult(assignment, { value: 'R-1' }),
    );
    expect(accepted.packet.supportingPassages).toHaveLength(2);
    expect(() =>
      validateLandUseResult(
        assignment,
        syntheticResult(assignment, { value: assignment.evidence[1]!.fact.value }),
      ),
    ).toThrow('agreeing supplied candidate');
    expect(() => buildLandUseRequest(assignment, { maxElapsedMs: 1000 })).not.toThrow();
  });

  it('carries a stage that supplied nothing as a limitation when the other stage has evidence', async () => {
    const w = await prepareLookupWorkspace('assembly-ambiguous', { apn: 'zoning-ambiguous' });
    const zoning = await runZoning(w);
    const law = await runLaw(w, { mode: 'related', relatedJurisdictions: [NEIGHBORTON] });
    const built = buildLandUseAssignment({ zoning, law }, assignmentOptions(w, FIELD));
    if (built.kind !== 'assignment') throw new Error(built.reason);
    expect(built.assignment.evidence).toHaveLength(1);
    expect(built.assignment.evidence[0]!.fact.derivation).toBe('direct-source-quotation');
    expect(built.assignment.lookupLimitations).toEqual([
      expect.stringContaining('could not choose'),
    ]);
    // Passages alone: unavailable, with the holding source cited.
    const unavailable = syntheticResult(built.assignment, {
      resolutionStatus: 'unavailable',
      inputLimitations: ['Only a quoted provision was supplied; no value candidate.'],
      openQuestions: [
        {
          questionId: 'q-prezoning',
          subjectId: FIELD,
          question: 'Which zoning code applies before annexation?',
          blocker: 'No value candidate',
          requestedDocuments: [],
          raisedAt: built.assignment.producedAt,
        },
      ],
    });
    const accepted = validateLandUseResult(built.assignment, unavailable);
    expect(accepted.packet.resolutionStatus).toBe('unavailable');
    expect(accepted.packet.sources).toHaveLength(1);
  });

  it('refuses when no stage supplies evidence, joining their reasons', async () => {
    const w = await prepareLookupWorkspace('assembly-none', { apn: 'zoning-not-found' });
    const zoning = await runZoning(w);
    const law = await runLaw(w); // the default law mode has no base_zoning_code provision
    const built = buildLandUseAssignment({ zoning, law }, assignmentOptions(w, FIELD));
    expect(built.kind).toBe('refused');
    if (built.kind !== 'refused') return;
    expect(built.reason).toContain('PB-028 found no zoning record');
    expect(built.reason).toContain('PB-029 recorded no provision bearing on');
  });

  it('rejects a missing handoff, a task mismatch, and a wrong field before building anything', async () => {
    const w = await prepareLookupWorkspace('assembly-errors');
    const zoning = await runZoning(w);
    expect(() => buildLandUseAssignment({}, assignmentOptions(w, FIELD))).toThrow(
      'no lookup handoff',
    );
    expect(() =>
      buildLandUseAssignment(
        { zoning },
        {
          ...assignmentOptions(w, FIELD),
          task: { ...assignmentOptions(w, FIELD).task, taskId: 'other-task' },
        },
      ),
    ).toThrow('belong to task');
    expect(() => buildLandUseAssignment({ zoning }, assignmentOptions(w, 'parcel.apn'))).toThrow(
      'not a known land_use or standards field',
    );
  });

  it('refuses, rather than truncates, an assignment whose request would exceed the byte cap', async () => {
    const w = await prepareLookupWorkspace('assembly-bytes');
    const law = await runLaw(w);
    const fits = buildLandUseAssignment({ law }, assignmentOptions(w, 'standards.min_lot_area'));
    if (fits.kind !== 'assignment') throw new Error(fits.reason);
    expect(fits.requestBytes).toBeGreaterThan(1000);
    expect(fits.requestBytes).toBeLessThanOrEqual(32_768);
    const refused = buildLandUseAssignment(
      { law },
      { ...assignmentOptions(w, 'standards.min_lot_area'), maxRequestBytes: 2_000 },
    );
    expect(refused.kind).toBe('refused');
    if (refused.kind !== 'refused') return;
    expect(refused.reason).toContain('2000-byte cap');
    expect(refused.reason).toContain('Gov. Code § 66411.7(a)');
    expect(refused.reason).toContain('split');
  });
  it('keeps the law-only form equal to the combined builder with one handoff', async () => {
    const w = await prepareLookupWorkspace('assembly-law-only');
    const law = await runLaw(w);
    const options = assignmentOptions(w, 'standards.max_height');
    const a = buildLandUseAssignmentFromLaw(law, options);
    const b = buildLandUseAssignment({ law }, options);
    if (a.kind !== 'assignment' || b.kind !== 'assignment') throw new Error('expected assignments');
    expect(landUseAssignmentHash(a.assignment)).toBe(landUseAssignmentHash(b.assignment));
  });
});
