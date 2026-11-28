/**
 * PB-057 runner-level test: the Sanger site task as run 2 (2026-11-18) ran
 * it, offline. A scripted specialist returns run 2's readings, and the Claude
 * support reviewer runs behind a fake transport that counts its calls and
 * answers the way run 2's reviewer did: "insufficient" when it was shown a
 * whole quotation with no claimed value, and "supports" otherwise. No model
 * provider is called; the API key is a dummy.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SANGER_CASE_CONFIG,
  SANGER_CASE_ID,
  runEvaluationCase,
  sangerCaseResolvers,
  type RunEvaluationCaseOptions,
} from '../../src/evaluation/run-case.js';
import { ClaudeSupportReviewer } from '../../src/harness/claude-support-reviewer.js';
import { claudeCostUsd, claudeReservedTokens } from '../../src/harness/claude-config.js';
import type { SubagentRequest, SubagentResult } from '../../src/harness/types.js';
import { LandUseAssignment, isValueCandidate } from '../../src/orchestration/land-use.js';
import { parseClaimVerificationRecord } from '../../src/schemas/verification.js';
import { tempRoots } from '../helpers/lead-fixtures.js';
import { syntheticResult } from '../helpers/land-use-fixtures.js';

const roots = tempRoots('pb057-verdicts-');
afterAll(roots.cleanupRoots);

const BUNDLE = resolve('examples/evaluation/sanger-run-01');
const RUN_DATE = '2026-11-18';
const MODEL = 'claude-sonnet-5-5' as const;

/** Run 2's adopted readings of the Table 2-3 quotations (its stored packets). */
const RUN_2_READINGS: Readonly<Record<string, string>> = {
  'standards.min_lot_area': 'Minimum Parcel Size   20 acres',
  'standards.front_setback': 'Front   35 ft.   35 ft.',
  'standards.side_setback': 'Side (each)   20 ft.   20 ft.',
  'standards.rear_setback': 'Rear   20 ft.   20 ft.',
  'standards.max_height': '35 ft.',
  // Run 2's lot-coverage reading was rejected by the normalizer.
  'standards.max_lot_coverage': 'None',
};

const squash = (text: string): string => text.replace(/\s+/g, ' ');

/** The scripted specialist: a value candidate's value, else run 2's reading, else unavailable. */
function run2Runtime() {
  let launches = 0;
  return {
    launches: () => launches,
    async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
      launches += 1;
      const task = JSON.parse(request.task) as { assignment: unknown };
      const assignment = LandUseAssignment.parse(task.assignment);
      const fieldId = assignment.task.catalogRowId!;
      const candidate = assignment.evidence.find((item) => isValueCandidate(item.fact));
      const reading = RUN_2_READINGS[fieldId];
      // A reading of a quotation is a conclusion citing the binding passage it sits in.
      const basis = assignment.evidence.find(
        (item) =>
          reading !== undefined &&
          item.assessment.treatment === 'binding-requirement' &&
          squash(item.fact.supportingPassage).includes(squash(reading)),
      );
      const reply =
        candidate !== undefined
          ? syntheticResult(assignment, { value: candidate.fact.value })
          : reading !== undefined && basis !== undefined
            ? {
                ...syntheticResult(assignment, { value: reading }),
                conclusion: {
                  reading: { value: reading, basisEvidenceIds: [basis.assessment.evidenceId] },
                  competing: [],
                },
              }
            : syntheticResult(assignment, {
                resolutionStatus: 'unavailable',
                inputLimitations: ['Only quoted provisions were supplied; no reading was drawn.'],
                openQuestions: [
                  {
                    questionId: `q-${fieldId}`,
                    subjectId: fieldId,
                    question: 'Which value follows from the quoted provisions?',
                    blocker: 'No value candidate',
                    requestedDocuments: [],
                    raisedAt: assignment.producedAt,
                  },
                ],
              });
      return {
        finalText: JSON.stringify(reply),
        structured: request.outputSchema!.parse(reply),
        sessionId: `scripted-${launches}`,
        childSessionIds: [],
        usage: { toolCalls: 0, elapsedMs: 5, inputTokens: 1000, outputTokens: 200 },
      };
    },
  };
}

interface ReviewTask {
  field: { id: string };
  passage: string;
  proposedValue: string;
  typedValue?: unknown;
  claimedValue?: { form: string };
}

/**
 * The Claude reviewer as the CLI builds it, behind a fake transport. Each
 * call's reservation is computed from the exact body it would have sent.
 */
function run2Reviewer() {
  const tasks: ReviewTask[] = [];
  const reservedUsd: number[] = [];
  const reviewer = new ClaudeSupportReviewer({
    apiKey: 'sk-test-dummy-not-a-key',
    config: {
      model: MODEL,
      maxRequests: 50,
      maxTotalCostUsd: 2,
      maxInputBytes: 32_768,
      maxOutputTokens: 2048,
      maxElapsedMs: 60_000,
    },
    transport: ({ body }) => {
      const sent = JSON.parse(body) as {
        system: string;
        max_tokens: number;
        messages: { content: string }[];
      };
      const content = sent.messages[0]!.content;
      const reserved = claudeReservedTokens(sent.system, content, sent.max_tokens);
      reservedUsd.push(claudeCostUsd(MODEL, reserved.inputTokens, reserved.outputTokens));
      const task = JSON.parse(content) as ReviewTask;
      tasks.push(task);
      // Run 2's reviewer: a whole quotation with no claimed value is "insufficient".
      const noClaim =
        (task.typedValue === null || task.claimedValue?.form === 'as-proposed') &&
        task.proposedValue === task.passage;
      const verdict = noClaim
        ? { outcome: 'insufficient', rationale: 'typedValue is null, so no value is claimed.' }
        : { outcome: 'supports', rationale: 'the passage states the claimed value.' };
      return {
        status: 200,
        text: JSON.stringify({
          id: `msg-${tasks.length}`,
          type: 'message',
          role: 'assistant',
          model: MODEL,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify(verdict) }],
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
      };
    },
  });
  return { reviewer, tasks, reservedUsd };
}

function liveOptions(reviewer: ClaudeSupportReviewer): RunEvaluationCaseOptions {
  const authorization = {
    caseId: SANGER_CASE_ID,
    ceilingUsd: 2,
    maxRequests: 50,
    model: MODEL,
    authorizedBy: 'test fixture',
    date: RUN_DATE,
  };
  return {
    caseDir: BUNDLE,
    outputRoot: roots.newRoot(),
    mode: 'live',
    resolvers: sangerCaseResolvers(),
    config: SANGER_CASE_CONFIG,
    runDate: RUN_DATE,
    clock: () => new Date(`${RUN_DATE}T21:00:00.000Z`),
    synthesisLimits: { maxElapsedMs: 5_000, maxOutputTokens: 2_048 },
    live: {
      runtime: run2Runtime(),
      authorization,
      authorizationBytes: Buffer.from(JSON.stringify(authorization)),
      provider: {
        adapter: { name: 'scripted-runtime', version: '1', profile: 'test' },
        models: [MODEL],
      },
      supportReviewer: reviewer,
    },
  };
}

describe('PB-057: the Sanger site task under a stub reviewer', () => {
  it('reviews only claimed values, and verifies the fields run 2 recorded unsupported', async () => {
    const { reviewer, tasks, reservedUsd } = run2Reviewer();
    const options = liveOptions(reviewer);
    const { record } = await runEvaluationCase(options);
    const anchor = record.tasks.find((task) => task.role === 'anchor')!;
    const runDir = join(options.outputRoot, SANGER_CASE_ID, record.runId);
    const verification = parseClaimVerificationRecord(
      JSON.parse(
        readFileSync(join(runDir, anchor.workspacePath!, anchor.verificationPath!), 'utf8'),
      ),
    );
    const verdicts = Object.fromEntries(
      verification.subjects.map((subject) => [subject.subjectId, subject.verdict]),
    );
    const byField = new Map(verification.subjects.map((subject) => [subject.subjectId, subject]));

    // Before PB-057 this task made 12 review calls: both base_zoning_name
    // candidates, the three allowed_uses quotations, the max_density and
    // max_lot_coverage quotations, and the five adopted readings. Now only
    // claimed values are reviewed: one value candidate and five readings.
    const reviewed = tasks.map((task) => task.field.id).sort();
    expect(reviewed).toEqual([
      'land_use.base_zoning_name',
      'standards.front_setback',
      'standards.max_height',
      'standards.min_lot_area',
      'standards.rear_setback',
      'standards.side_setback',
    ]);
    expect(reservedUsd).toHaveLength(6);
    // No request carries a null claim; a plain value says it is the claim.
    for (const task of tasks) {
      expect(task.claimedValue).toBeDefined();
      expect(task).not.toHaveProperty('typedValue');
    }
    expect(tasks.find((task) => task.field.id === 'land_use.base_zoning_name')).toMatchObject({
      claimedValue: { form: 'as-proposed', value: 'Exclusive Agricultural' },
      proposedValue: 'Exclusive Agricultural',
    });
    expect(tasks.find((task) => task.field.id === 'standards.front_setback')).toMatchObject({
      claimedValue: { form: 'typed', kind: 'number', value: 35 },
    });

    // Run 2 recorded these four unsupported; now none is.
    expect(verdicts).toMatchObject({
      'land_use.base_zoning_name': 'verified',
      'standards.allowed_uses': 'verified',
      'standards.max_density': 'verified',
      'standards.max_lot_coverage': 'unverifiable',
      'standards.front_setback': 'verified',
      'standards.side_setback': 'verified',
      'standards.rear_setback': 'verified',
      'standards.max_height': 'verified',
      'standards.min_lot_area': 'verified',
    });
    expect(verification.counts).toMatchObject({ unsupported: 0, contradicted: 0 });

    // base_zoning_name: the value was reviewed; the quotation was set aside.
    const zoningName = byField.get('land_use.base_zoning_name')!;
    expect(zoningName.candidates.map((entry) => [entry.verdict, entry.claimsValue])).toEqual(
      expect.arrayContaining([
        ['verified', undefined],
        ['unverifiable', false],
      ]),
    );

    // allowed_uses follows its 100 verified values; its 3 quotations are set aside.
    const uses = byField.get('standards.allowed_uses')!;
    const values = uses.candidates.filter((entry) => entry.claimsValue !== false);
    expect(values.length).toBeGreaterThan(0);
    expect(values.every((entry) => entry.verdict === 'verified')).toBe(true);
    expect(uses.candidates.filter((entry) => entry.claimsValue === false)).toHaveLength(3);

    // max_lot_coverage has no finding: no review call, and the no-claim note.
    const coverage = byField.get('standards.max_lot_coverage')!;
    expect(coverage.checks.find((check) => check.checkId.endsWith('#no-claim'))?.note).toMatch(
      /^no value is claimed for standards\.max_lot_coverage: 1 quotation was checked/,
    );
    expect(anchor.fields.find((entry) => entry.fieldId === coverage.subjectId)?.outcome).toBe(
      'remaining',
    );

    // max_density: the computed value is re-derived, not read as a quotation.
    const density = byField.get('standards.max_density')!;
    const computed = density.candidates.find((entry) => entry.claimsValue !== false)!;
    expect(computed).toMatchObject({ verdict: 'verified', basis: 'derivation' });
    expect(computed.checks.map((check) => check.checkId.split('#')[1])).toEqual([
      'source',
      'derivation',
    ]);
    expect(computed.checks[1]).toMatchObject({ method: 'derivation-recomputed', passed: true });
    expect(verification.rederiver).toEqual({
      name: 'pb033-density-rederiver',
      version: 'pb033-v1',
    });
  }, 180_000);
});
