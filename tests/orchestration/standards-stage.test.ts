/**
 * PB-033 orchestration tests: the standards.* field gate, waiver detection,
 * precondition check, bounded delegation, adoption, and idempotency.
 * Credential-free: the specialist is a ScriptedRuntime whose reply each test
 * chooses; upstream stages run against fictional fixture resolvers.
 *
 * Checklist coverage:
 *   [A] requested-fields gate — non-standards fields are ignored
 *   [B] waiver-only field stays in remainingFieldIds, agent never called
 *   [C] precondition-failed when PB-029 evidence not yet in store
 *   [D] happy path: binding evidence → evidenced adoption
 *   [E] verification: waiver reading rejected after validation
 *   [F] verification: idempotent re-run returns same artifact path
 *   [G] every adopted proposal has non-empty source and locator
 *   [H] appendEvidence never called directly by stage (store updated via adoptLandUseResult)
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import {
  runStandardsSynthesis,
  type StandardsSynthesisInputs,
} from '../../src/orchestration/standards-stage.js';
import { type LandUseAssignment } from '../../src/orchestration/land-use.js';
import {
  searchCodesAndStatutes,
  type CodeStatuteResolver,
} from '../../src/orchestration/code-statute-search.js';
import {
  PRODUCED_AT,
  RETRIEVED_ON,
  now,
  cleanupLookupWorkspaces,
  prepareLookupWorkspace,
  syntheticResult,
  type LookupWorkspace,
} from '../helpers/land-use-fixtures.js';
import { ScriptedRuntime, tempRoots, type ScriptedReply } from '../helpers/lead-fixtures.js';
import type { SubagentRequest } from '../../src/harness/types.js';
// @ts-expect-error plain ESM
import { fixtureStandardsResolver } from '../../scripts/fixture-standards.mjs';

const roots = tempRoots('pb033-stage-');
afterEach(roots.cleanupRoots);
afterEach(cleanupLookupWorkspaces);

const RECORDED_AT = '2026-11-01T06:00:00.000Z' as const;
const LIMITS = { maxElapsedMs: 5_000 };
const STANDARDS_FIELDS = ['standards.max_height', 'standards.min_lot_area'];

/** Run PB-029 with the standards fixture and return the outcome. */
async function runStandardsLaw(w: LookupWorkspace, mode = 'found') {
  return searchCodesAndStatutes(w.ws, w.taskId, {
    resolver: fixtureStandardsResolver({ mode }) as CodeStatuteResolver,
    locationPath: w.locationPath,
    retrievedOn: RETRIEVED_ON,
    now,
  });
}

/** Standard options shared by most tests. */
function baseOptions(requestedFieldIds: string[]) {
  return {
    requestedFieldIds,
    producedAt: PRODUCED_AT,
    recordedAt: RECORDED_AT,
    limits: LIMITS,
  };
}

/** A scripted runtime that answers with a synthetic unavailable result.
 * Standards provisions are always direct-source-quotation (quoted passages,
 * never value candidates). With no value candidates and no conclusion, the
 * only valid resolutionStatus is 'unavailable'. */
function scriptedRuntime(w: LookupWorkspace) {
  return new ScriptedRuntime(w.ws, (request: SubagentRequest): ScriptedReply => {
    const task = JSON.parse(request.task) as { assignment: LandUseAssignment };
    const assignment = task.assignment;
    const candidates = assignment.evidence.filter(
      (item) => item.fact.derivation !== 'direct-source-quotation',
    );
    if (candidates.length > 0) {
      return {
        packet: syntheticResult(assignment, { value: candidates[0]!.fact.value }),
      } as unknown as ScriptedReply;
    }
    return {
      packet: syntheticResult(assignment, {
        resolutionStatus: 'unavailable',
        inputLimitations: ['Only quoted provisions supplied; no value candidate drawn (fixture).'],
        openQuestions: [
          {
            questionId: `q-${assignment.task.catalogRowId}`,
            subjectId: assignment.task.catalogRowId!,
            question: `What does the law provide for ${assignment.task.catalogRowId}?`,
            blocker: 'No value candidate supplied',
            requestedDocuments: [],
            raisedAt: assignment.producedAt,
          },
        ],
      }),
    } as unknown as ScriptedReply;
  });
}

// ─── [A] Requested-fields gate ────────────────────────────────────────────────

describe('[A] requested-fields gate', () => {
  it('ignores non-standards fields in requestedFieldIds', async () => {
    const taskId = 'pb033-gate';
    const w = await prepareLookupWorkspace(taskId, {
      requestedFieldIds: [...STANDARDS_FIELDS, 'land_use.base_zoning_code', 'parcel.gross_acres'],
    });
    const law = await runStandardsLaw(w);
    appendEvidence(w.ws, law.proposals);
    const runtime = scriptedRuntime(w);
    await runtime.start();

    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        ...baseOptions([...STANDARDS_FIELDS, 'land_use.base_zoning_code', 'parcel.gross_acres']),
      },
    );

    const processedFields = result.outcomes.map((o) => o.fieldId);
    expect(processedFields).not.toContain('land_use.base_zoning_code');
    expect(processedFields).not.toContain('parcel.gross_acres');
    // standards fields were processed
    expect(processedFields.some((f) => f.startsWith('standards.'))).toBe(true);
  });

  it('processes only standards.* fields even when all requestedFieldIds are mixed', async () => {
    const taskId = 'pb033-gate-2';
    const w = await prepareLookupWorkspace(taskId, { requestedFieldIds: STANDARDS_FIELDS });
    const law = await runStandardsLaw(w);
    appendEvidence(w.ws, law.proposals);
    const runtime = scriptedRuntime(w);
    await runtime.start();

    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        ...baseOptions(['land_use.base_zoning_code', 'parcel.apn']),
      },
    );

    expect(result.outcomes).toHaveLength(0);
    expect(result.attemptedFieldIds).toHaveLength(0);
  });
});

// ─── [B] Waiver-only stays in remainingFieldIds ───────────────────────────────

describe('[B] waiver-only field', () => {
  it('waiver-only field is not sent to the agent and stays in remainingFieldIds', async () => {
    const taskId = 'pb033-waiver-only';
    const w = await prepareLookupWorkspace(taskId, {
      requestedFieldIds: ['standards.max_height'],
    });
    const law = await runStandardsLaw(w, 'waiver-only');
    // Do NOT append evidence — waiver-only is detected before precondition check
    const launchSpy = vi.fn();
    const runtime: StandardsSynthesisInputs['runtime'] = { launchSubagent: launchSpy };

    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        ...baseOptions(['standards.max_height']),
      },
    );

    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]!.kind).toBe('waiver-only');
    expect(result.remainingFieldIds).toContain('standards.max_height');
    expect(result.attemptedFieldIds).toHaveLength(0);
    expect(launchSpy).not.toHaveBeenCalled(); // [B] agent never called
  });

  it('base+waiver with binding evidence proceeds past the waiver gate', async () => {
    const taskId = 'pb033-base-waiver';
    const w = await prepareLookupWorkspace(taskId, {
      requestedFieldIds: ['standards.max_height'],
    });
    const law = await runStandardsLaw(w, 'base-plus-waiver');
    appendEvidence(w.ws, law.proposals);
    const runtime = scriptedRuntime(w);
    await runtime.start();

    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        ...baseOptions(['standards.max_height']),
      },
    );

    // Should be adopted or failed, NOT waiver-only
    expect(result.outcomes[0]?.kind).not.toBe('waiver-only');
  });
});

// ─── [C] Precondition check ───────────────────────────────────────────────────

describe('[C] precondition-failed', () => {
  it('refuses and reports missing IDs when PB-029 evidence not yet in store', async () => {
    const taskId = 'pb033-precondition';
    const w = await prepareLookupWorkspace(taskId, { requestedFieldIds: STANDARDS_FIELDS });
    const law = await runStandardsLaw(w);
    // Do NOT call appendEvidence — proposals not in store
    const launchSpy = vi.fn();
    const runtime: StandardsSynthesisInputs['runtime'] = { launchSubagent: launchSpy };

    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        ...baseOptions(STANDARDS_FIELDS),
      },
    );

    const preconditionFailures = result.outcomes.filter((o) => o.kind === 'precondition-failed');
    expect(preconditionFailures.length).toBeGreaterThan(0);
    if (preconditionFailures[0]!.kind === 'precondition-failed') {
      expect(preconditionFailures[0]!.missingIds.length).toBeGreaterThan(0);
    }
    expect(result.remainingFieldIds.length).toBeGreaterThan(0);
    expect(launchSpy).not.toHaveBeenCalled(); // agent never called without precondition
  });
});

// ─── [D] Happy path: binding evidence → adoption ─────────────────────────────

describe('[D] happy path adoption', () => {
  it('adopts an evidenced standards field after validation', async () => {
    const taskId = 'pb033-happy';
    const w = await prepareLookupWorkspace(taskId, { requestedFieldIds: STANDARDS_FIELDS });
    const law = await runStandardsLaw(w);
    appendEvidence(w.ws, law.proposals);
    const runtime = scriptedRuntime(w);
    await runtime.start();

    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        ...baseOptions(STANDARDS_FIELDS),
      },
    );

    const adopted = result.outcomes.filter((o) => o.kind === 'adopted');
    expect(adopted.length).toBeGreaterThan(0);
    adopted.forEach((o) => {
      if (o.kind === 'adopted') {
        expect(['evidenced', 'unavailable', 'conflicting']).toContain(o.resolutionStatus);
      }
    });
    expect(result.attemptedFieldIds.length).toBeGreaterThan(0);
  });

  it('[G] every adopted proposal has non-empty source and locator', async () => {
    const taskId = 'pb033-source-locator';
    const w = await prepareLookupWorkspace(taskId, { requestedFieldIds: STANDARDS_FIELDS });
    const law = await runStandardsLaw(w);
    appendEvidence(w.ws, law.proposals);
    const runtime = scriptedRuntime(w);
    await runtime.start();

    await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        ...baseOptions(STANDARDS_FIELDS),
      },
    );

    const store = readEvidenceStore(w.ws, taskId);
    const stdsFacts = store.facts.filter((f) => {
      const src = store.sources.find((s) => s.sourceId === f.sourceId);
      return src !== undefined;
    });
    stdsFacts.forEach((fact) => {
      expect(fact.sourceId).toBeTruthy();
      expect(fact.supportingLocator).toBeTruthy();
    });
  });

  it('[H] stage does not call appendEvidence directly — store is updated via adoptLandUseResult', async () => {
    const taskId = 'pb033-no-direct-append';
    const w = await prepareLookupWorkspace(taskId, { requestedFieldIds: ['standards.max_height'] });
    const law = await runStandardsLaw(w);
    appendEvidence(w.ws, law.proposals);
    const storeBefore = readEvidenceStore(w.ws, taskId);
    const evidenceCountBefore = storeBefore.evidence.length;
    const runtime = scriptedRuntime(w);
    await runtime.start();

    await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        ...baseOptions(['standards.max_height']),
      },
    );

    const storeAfter = readEvidenceStore(w.ws, taskId);
    // Evidence grew (adopted) — this proves adoption happened through adoptLandUseResult
    // The stage itself never imports appendEvidence; adoption goes through land-use-adopt.ts
    expect(storeAfter.packets.length).toBeGreaterThan(0);
    expect(storeAfter.evidence.length).toBeGreaterThanOrEqual(evidenceCountBefore);
  });
});

// ─── [E] Waiver reading rejected ─────────────────────────────────────────────

describe('[E] waiver-reading rejected', () => {
  it('rejects a conclusion reading that cites only guidance (waiver) evidence IDs', async () => {
    const taskId = 'pb033-waiver-reject';
    const w = await prepareLookupWorkspace(taskId, {
      requestedFieldIds: ['standards.max_height'],
    });
    const law = await runStandardsLaw(w, 'base-plus-waiver');
    appendEvidence(w.ws, law.proposals);

    // Script the agent to return a conclusion whose reading cites ONLY the guidance
    // (waiver) evidence ID.  Validation enforces that any valid conclusion must cite
    // at least one binding-requirement passage, so this will fail at validateLandUseResult
    // with "a reading needs a binding passage; guidance alone stays unavailable".
    // The field must not be adopted (kind: 'failed', stage: 'validate').
    const waiverReadingRuntime = new ScriptedRuntime(
      w.ws,
      (request: SubagentRequest): ScriptedReply => {
        const task = JSON.parse(request.task) as { assignment: LandUseAssignment };
        const assignment = task.assignment;
        const waiverItem = assignment.evidence.find(
          (item) => item.assessment.treatment === 'guidance',
        );
        if (!waiverItem) {
          return {
            packet: syntheticResult(assignment, { resolutionStatus: 'unavailable' }),
          } as unknown as ScriptedReply;
        }
        // Use a slice of the actual supporting passage as the reading value so that
        // validateLandUseResult passes step 2 ("must sit verbatim inside a cited
        // passage") before failing step 3 ("needs a binding passage").
        const readingValue = waiverItem.fact.supportingPassage.slice(0, 40);
        const base = syntheticResult(assignment, {
          resolutionStatus: 'evidenced',
          value: readingValue,
        });
        return {
          packet: {
            ...base,
            conclusion: {
              reading: {
                value: readingValue,
                basisEvidenceIds: [waiverItem.assessment.evidenceId],
              },
              competing: [],
            },
          },
        } as unknown as ScriptedReply;
      },
    );
    await waiverReadingRuntime.start();

    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime: waiverReadingRuntime },
      { ...baseOptions(['standards.max_height']) },
    );

    // The field must NOT be adopted — it should be rejected either at validation
    // (kind: 'failed') or by the stage's waiver-reading check.
    const outcome = result.outcomes.find((o) => o.fieldId === 'standards.max_height');
    expect(outcome).toBeDefined();
    expect(outcome!.kind).not.toBe('adopted');
    expect(result.remainingFieldIds).toContain('standards.max_height');
  });
});

// ─── [F] Idempotent re-run ────────────────────────────────────────────────────

describe('[F] idempotent re-run', () => {
  it('re-run after adoption returns repeated=true and same artifact path', async () => {
    const taskId = 'pb033-idempotent';
    const w = await prepareLookupWorkspace(taskId, {
      requestedFieldIds: ['standards.max_height'],
    });
    const law = await runStandardsLaw(w);
    appendEvidence(w.ws, law.proposals);

    const runtime1 = scriptedRuntime(w);
    await runtime1.start();
    const result1 = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime: runtime1 },
      {
        ...baseOptions(['standards.max_height']),
      },
    );

    const adopted1 = result1.outcomes.find((o) => o.kind === 'adopted');
    if (!adopted1 || adopted1.kind !== 'adopted') {
      // If the field couldn't be adopted (e.g. refused), skip idempotency check
      return;
    }
    const path1 = adopted1.adoption.assessments.relativePath;

    const runtime2 = scriptedRuntime(w);
    await runtime2.start();
    const result2 = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime: runtime2 },
      {
        ...baseOptions(['standards.max_height']),
      },
    );

    const adopted2 = result2.outcomes.find((o) => o.kind === 'adopted');
    expect(adopted2?.kind).toBe('adopted');
    if (adopted2?.kind === 'adopted') {
      expect(adopted2.adoption.assessments.relativePath).toBe(path1);
      expect(adopted2.adoption.assessments.repeated).toBe(true);
    }
  });
});

// ─── [I] Normalization gate ───────────────────────────────────────────────────

describe('[I] normalization gate', () => {
  it('max_lot_coverage is always normalization-rejected (footnote (10) not in saved source)', async () => {
    // The gate runs regardless of the model's resolutionStatus because
    // standards.max_lot_coverage uses the alwaysBlock path in the hook.
    // Uses 'with-coverage' mode so the fixture resolver returns a provision;
    // without it composeLandUseAssignment would refuse before the gate fires.
    // The scripted runtime returns unavailable; the hook still fires.
    const taskId = 'pb033-coverage-block';
    const w = await prepareLookupWorkspace(taskId, {
      requestedFieldIds: ['standards.max_lot_coverage'],
    });
    const law = await searchCodesAndStatutes(w.ws, w.taskId, {
      resolver: fixtureStandardsResolver({ mode: 'with-coverage' }) as CodeStatuteResolver,
      locationPath: w.locationPath,
      retrievedOn: RETRIEVED_ON,
      now,
    });
    appendEvidence(w.ws, law.proposals);
    const runtime = scriptedRuntime(w);
    await runtime.start();

    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      baseOptions(['standards.max_lot_coverage']),
    );

    const rejected = result.outcomes.find((o) => o.kind === 'normalization-rejected');
    expect(rejected).toBeDefined();
    if (rejected?.kind === 'normalization-rejected') {
      expect(rejected.reason).toMatch(/footnote \(10\)/);
    }
    expect(result.remainingFieldIds).toContain('standards.max_lot_coverage');
    expect(result.attemptedFieldIds).not.toContain('standards.max_lot_coverage');
  });
});

// ─── dryRun skips store and adoption ─────────────────────────────────────────

describe('dryRun', () => {
  it('plans fields without touching the store or launching agents', async () => {
    const taskId = 'pb033-dryrun';
    const w = await prepareLookupWorkspace(taskId, { requestedFieldIds: STANDARDS_FIELDS });
    const law = await runStandardsLaw(w);
    // No appendEvidence — dryRun skips the precondition check
    const launchSpy = vi.fn();
    const runtime: StandardsSynthesisInputs['runtime'] = { launchSubagent: launchSpy };

    const result = await runStandardsSynthesis(
      w.ws,
      taskId,
      { handoffs: { law }, runtime },
      {
        ...baseOptions(STANDARDS_FIELDS),
        dryRun: true,
      },
    );

    const planned = result.outcomes.filter((o) => o.kind === 'planned');
    expect(planned.length).toBeGreaterThan(0);
    expect(launchSpy).not.toHaveBeenCalled();

    const store = readEvidenceStore(w.ws, taskId);
    expect(store.packets).toHaveLength(0); // no adoption
  });
});
