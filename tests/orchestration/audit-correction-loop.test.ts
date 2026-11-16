/**
 * PB-041 phase 2: the correction loop. Credential-free: evidence enters the
 * real PB-021 store, PB-038 verifies it against a real PB-020 extraction with
 * a stub support reviewer, the judge is the offline fixture, and research
 * retries go through the real PB-018 `retryField` on a real Lead plan.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendEvidence } from '../../src/evidence/store.js';
import { verifyTaskClaims, type PassageSupportReviewer } from '../../src/evidence/verify-claims.js';
import { extractWorkspaceDocuments } from '../../src/documents/extraction.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { readTaskContext } from '../../src/orchestration/task-artifacts.js';
import { readLeadPlan, saveLeadPlan } from '../../src/orchestration/lead-plan.js';
import { inspectLeadProgress } from '../../src/orchestration/lead-progress.js';
import { retryField } from '../../src/orchestration/lead-retry.js';
import { runLeadStep } from '../../src/orchestration/lead-step.js';
import { readAuditReview } from '../../src/orchestration/entitlement-audit.js';
import {
  CorrectionLoopRefused,
  readCorrectionLoop,
  runCorrectionLoop,
  type ConclusionReviser,
  type CorrectionLoopOptions,
} from '../../src/orchestration/audit-correction-loop.js';
import { CorrectionLoopRecord } from '../../src/schemas/correction-loop.js';
import type { ProposedConclusion } from '../../src/schemas/entitlement-audit.js';
import { documentRef, documentSourceId } from '../../src/schemas/document-research.js';
import type { SourceRecord } from '../../src/schemas/evidence.js';
import { delegatedField, packetFor, ScriptedRuntime, tempRoots } from '../helpers/lead-fixtures.js';
import { ClaudeAuditJudge } from '../../src/harness/claude-audit-judge.js';
import type { HarnessRuntime, SubagentResult } from '../../src/harness/types.js';
// @ts-expect-error The fixture module is plain ESM with no type declarations.
import { fixtureAuditJudge } from '../../scripts/fixture-audit-judge.mjs';

const roots = tempRoots('pb041-loop-');
afterEach(roots.cleanupRoots);

const ON = '2026-11-15';
const ZONING = 'land_use.base_zoning_code';
const APN = 'parcel.apn';
const NOTES = [
  'Parcel 0123-456-789 is zoned R-2 (Medium Density Residential).',
  'The situs address is 100 North Main Street, Example, CA 90000.',
];

interface Task {
  taskId: string;
  ws: string;
  bundle: string;
}

function buildTask(taskId: string): Task {
  const bundle = roots.newRoot();
  writeFileSync(join(bundle, 'notes.md'), NOTES.join('\n'), 'utf8');
  const documents = [{ id: 'notes', name: 'zoning notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(
    {
      version: 1,
      taskId,
      objective: 'PB-041 correction loop test task',
      subject: {
        apn: '0123-456-789',
        address: '100 North Main Street, Example, CA 90000',
        jurisdiction: 'City of Example',
        county: 'Example County',
        state: 'CA',
      },
      projectContext: {},
      requestedFieldIds: [ZONING, APN],
      existingFindings: [],
      documents,
    },
    built.manifest,
    roots.newRoot(),
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return { taskId, ws: ws.workspacePath, bundle };
}

function docSource(task: Task): SourceRecord {
  const entry = readTaskContext(task.ws, task.taskId).manifest.entries[0]!;
  return {
    sourceId: documentSourceId(task.taskId, 'notes'),
    citation: documentRef({ documentId: 'notes', sha256: entry.sha256! }),
    publisher: 'Stakeholder supplied document',
    authority: 'primary-document',
    retrievedOn: ON,
  };
}

const weakSource: SourceRecord = {
  sourceId: 'src-blog',
  citation: 'A zoning blog post (fictional)',
  publisher: 'Example Blog',
  authority: 'secondary-source',
  retrievedOn: ON,
};

function store(
  task: Task,
  claims: { id: string; fieldId: string; value: string; source?: SourceRecord }[],
) {
  const entry = readTaskContext(task.ws, task.taskId).manifest.entries[0]!;
  const ref = documentRef({ documentId: 'notes', sha256: entry.sha256! });
  const doc = docSource(task);
  appendEvidence(task.ws, {
    taskId: task.taskId,
    sources: [
      ...new Map(claims.map((c) => [(c.source ?? doc).sourceId, c.source ?? doc])).values(),
    ],
    evidence: claims.map((c) => ({
      evidenceId: c.id,
      subjectId: c.fieldId,
      fact: {
        factId: c.id,
        value: c.value,
        supportingPassage: c.source ? `${c.value} (blog)` : NOTES[0]!,
        ...(c.source ? {} : { supportingLocator: `${ref};line:1` }),
        sourceId: (c.source ?? doc).sourceId,
        claimType: 'document-extract' as const,
        derivation: 'direct-source-quotation' as const,
      },
      confidence: 'medium' as const,
      confidenceRationale: 'test claim',
      recordedAt: ON,
    })),
  });
}

/** PB-038 with a stub reviewer: any value in `unsupported` is judged insufficient. */
async function verify(task: Task, unsupported: string[] = []): Promise<string> {
  const reviewer: PassageSupportReviewer = {
    name: 'stub-reviewer',
    version: '1',
    reviewSupport: (r) => ({
      outcome: unsupported.includes(r.proposedValue) ? 'insufficient' : 'supports',
      rationale: 'stub',
    }),
  };
  const extraction = await extractWorkspaceDocuments(task.ws, task.taskId, task.bundle);
  return verifyTaskClaims(task.ws, {
    taskId: task.taskId,
    extractionPath: extraction.relativePath,
    reviewer,
    verifiedOn: ON,
  }).recordRelativePath;
}

/** Run the Lead to completion with every field evidenced, as a finished run would leave it. */
/** The Lead's per-field progress; fails the test if the Lead state cannot be read. */
function progressOf(task: Task) {
  const result = inspectLeadProgress(task.ws);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.progress.fields;
}

async function finishLead(task: Task): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    const runtime = new ScriptedRuntime(task.ws, (request) => ({
      packet: packetFor(delegatedField(request), 'evidenced'),
    }));
    await runtime.start();
    const result = await runLeadStep(task.ws, runtime, { now: () => new Date(`${ON}T00:00:00Z`) });
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    if (result.summary.done) return;
  }
  throw new Error('the Lead did not finish');
}

const observed = (evidenceIds: string[], statement: string): ProposedConclusion => ({
  section: 'sufficiency',
  basis: 'observed',
  statement,
  fieldIds: [ZONING],
  evidenceIds,
});
const recommendation = (evidenceIds: string[]): ProposedConclusion => ({
  section: 'recommendation',
  basis: 'flagged-judgment',
  statement: 'A duplex fits the R-2 district.',
  fieldIds: [ZONING],
  evidenceIds,
  judgmentNote: 'inferred from the zoning district; not an approval',
});

/** A recommendation on both fields: verified APN evidence plus the zoning evidence under review. */
const onBoth = (): ProposedConclusion => ({
  ...recommendation(['ev-zoning', 'ev-apn']),
  fieldIds: [ZONING, APN],
});

/** A fixed-rule rewriter: drops every conclusion a correction names, then adds `replacements`. */
function reviser(replacements: ProposedConclusion[] = []): ConclusionReviser & { calls: number } {
  const r = {
    name: 'fixture-reviser',
    version: '1',
    calls: 0,
    revise(request: Parameters<ConclusionReviser['revise']>[0]) {
      r.calls += 1;
      const named = new Set(request.corrections.map((c) => c.conclusionId));
      const kept = request.proposedConclusions.filter(
        (c) =>
          !request.audit.conclusions.some(
            (a) => named.has(a.conclusionId) && a.statement === c.statement,
          ),
      );
      return [...kept, ...replacements];
    },
  };
  return r;
}

const loop = (task: Task, verificationPath: string, extra: Partial<CorrectionLoopOptions> = {}) =>
  runCorrectionLoop(task.ws, task.taskId, {
    verificationPath,
    decidedOn: ON,
    judge: fixtureAuditJudge(),
    ...extra,
  });

async function basicTask(taskId: string) {
  const task = buildTask(taskId);
  store(task, [
    { id: 'ev-zoning', fieldId: ZONING, value: 'R-2' },
    { id: 'ev-apn', fieldId: APN, value: '0123-456-789' },
  ]);
  return { task, verificationPath: await verify(task) };
}

describe('PB-041 phase 2: the correction loop', () => {
  it('is not-required when the first round passes, and records one immutable round', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-pass');
    const { record, relativePath, repeated } = await loop(task, verificationPath);
    expect(record).toMatchObject({ outcome: 'not-required', stopReason: 'all-passed' });
    expect(record.rounds).toHaveLength(1);
    expect(record.rounds[0]).toMatchObject({
      evidenceReview: { verdict: 'pass' },
      legalReview: { verdict: 'pass' },
      actions: [],
    });
    expect(repeated).toBe(false);
    expect(readCorrectionLoop(task.ws, task.taskId, relativePath)).toEqual(record);
    // Same inputs, same bytes.
    expect(await loop(task, verificationPath)).toMatchObject({ relativePath, repeated: true });
  });

  it('rewrites synthesis corrections in further rounds until both reviews pass', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-synth');
    const rewriter = reviser([recommendation(['ev-zoning'])]);
    const { record } = await loop(task, verificationPath, {
      // A recommendation on no evidence: the evidence verifier sends it back.
      proposedConclusions: [recommendation([])],
      reviser: rewriter,
    });
    expect(record).toMatchObject({ outcome: 'complete', stopReason: 'all-passed' });
    expect(record.rounds).toHaveLength(2);
    expect(record.rounds[0]!.evidenceReview.verdict).toBe('redo');
    expect(record.rounds[0]!.actions).toEqual([
      expect.objectContaining({ target: 'synthesis', action: 'revised' }),
    ]);
    expect(record.rounds[1]!.proposedConclusions[0]!.evidenceIds).toEqual(['ev-zoning']);
    expect(rewriter.calls).toBe(1);
  });

  it('routes the judge corrections through the same loop', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-judge');
    const { record } = await loop(task, verificationPath, {
      // The fixture judge sends back an observed statement that predicts an outcome.
      proposedConclusions: [observed(['ev-zoning'], 'The R-2 zoning will allow a duplex.')],
      reviser: reviser([recommendation(['ev-zoning'])]),
    });
    expect(record.rounds[0]!.legalReview.verdict).toBe('redo');
    expect(record.outcome).toBe('complete');
  });

  it('stops awaiting-synthesis without a rewriter, and continues once one is given', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-wait');
    const first = await loop(task, verificationPath, { proposedConclusions: [recommendation([])] });
    expect(first.record).toMatchObject({ outcome: 'open', stopReason: 'awaiting-synthesis' });
    expect(first.record.rounds[0]!.actions[0]!.action).toBe('awaiting-reviser');
    expect(first.record.limitations.join(' ')).toMatch(/rewriter/);

    const next = await loop(task, verificationPath, {
      continueFrom: first.relativePath,
      reviser: reviser([recommendation(['ev-zoning'])]),
    });
    expect(next.record).toMatchObject({ outcome: 'complete', stopReason: 'all-passed' });
    expect(next.record.continuesFrom).toEqual({
      path: first.relativePath,
      sha256: first.relativePath.match(/([a-f0-9]{64})/)![1],
    });
    // The earlier round is carried forward unchanged.
    expect(next.record.rounds[0]).toEqual(first.record.rounds[0]);
    expect(next.record.rounds).toHaveLength(2);
  });

  it('stops with no-progress when the rewriter changes nothing', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-stuck');
    const same: ConclusionReviser = {
      name: 'stuck',
      version: '1',
      revise: (r) => r.proposedConclusions,
    };
    const { record } = await loop(task, verificationPath, {
      proposedConclusions: [recommendation([])],
      reviser: same,
    });
    expect(record).toMatchObject({ outcome: 'open', stopReason: 'no-progress' });
    expect(record.rounds).toHaveLength(1);
  });

  it('is budget-limited when the rounds run out with corrections open', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-limit');
    const rewriter = reviser([recommendation([])]);
    const { record } = await loop(task, verificationPath, {
      proposedConclusions: [recommendation([])],
      // Each rewrite is still unsupported, so every round asks again.
      reviser: {
        ...rewriter,
        revise: (r) => [
          { ...recommendation([]), statement: `Round ${r.round + 1}: a duplex fits.` },
        ],
      },
      maxRounds: 2,
    });
    expect(record).toMatchObject({ outcome: 'budget-limited', stopReason: 'round-limit' });
    expect(record.rounds).toHaveLength(2);
    expect(record.rounds[1]!.actions.every((a) => a.action === 'not-attempted')).toBe(true);
    await expect(
      loop(task, verificationPath, {
        continueFrom: (
          await loop(task, verificationPath, {
            proposedConclusions: [recommendation([])],
            maxRounds: 1,
          })
        ).relativePath,
        maxRounds: 1,
      }),
    ).rejects.toThrow(/larger maxRounds/);
  });

  it('stops on an escalation and refuses to continue it', async () => {
    const task = buildTask('pb041-loop-escalate');
    store(task, [
      { id: 'ev-zoning', fieldId: ZONING, value: 'R-2', source: weakSource },
      { id: 'ev-apn', fieldId: APN, value: '0123-456-789' },
    ]);
    const verificationPath = await verify(task);
    const { record, relativePath } = await loop(task, verificationPath, {
      proposedConclusions: [recommendation(['ev-zoning'])],
      reviser: reviser(),
    });
    expect(record).toMatchObject({ outcome: 'open', stopReason: 'escalated' });
    expect(record.rounds[0]!.legalReview.verdict).toBe('escalate');
    await expect(loop(task, verificationPath, { continueFrom: relativePath })).rejects.toThrow(
      CorrectionLoopRefused,
    );
  });

  it('records a refused research retry when the task has no Lead run', async () => {
    const task = buildTask('pb041-loop-norun');
    store(task, [
      { id: 'ev-zoning', fieldId: ZONING, value: 'R-9' },
      { id: 'ev-apn', fieldId: APN, value: '0123-456-789' },
    ]);
    const verificationPath = await verify(task, ['R-9']);
    const { record } = await loop(task, verificationPath, {
      proposedConclusions: [onBoth()],
    });
    expect(record).toMatchObject({ outcome: 'open', stopReason: 'retry-refused' });
    const refused = record.rounds[0]!.actions.find((a) => a.target === 'research')!;
    expect(refused).toMatchObject({ action: 'retry-refused', refusal: { code: 'not-started' } });
  });
});

describe('PB-041 phase 2: research corrections through PB-018', () => {
  async function researchTask(taskId: string) {
    const task = buildTask(taskId);
    await finishLead(task);
    // The run's evidence for zoning turns out unsupported by its own source.
    store(task, [
      { id: 'ev-zoning', fieldId: ZONING, value: 'R-9' },
      { id: 'ev-apn', fieldId: APN, value: '0123-456-789' },
    ]);
    return { task, verificationPath: await verify(task, ['R-9']) };
  }

  it('reopens the completed field, touches no other, and waits for the research', async () => {
    const { task, verificationPath } = await researchTask('pb041-loop-research');
    const before = readLeadPlan(task.ws)!;
    const { record, relativePath } = await loop(task, verificationPath, {
      proposedConclusions: [onBoth()],
      reviser: reviser(),
      retry: { raiseLimits: { maxResearchRounds: 6 } },
    });
    expect(record).toMatchObject({ outcome: 'open', stopReason: 'awaiting-research' });
    const actions = record.rounds[0]!.actions;
    expect(actions.find((a) => a.target === 'research')).toMatchObject({
      action: 'retry-scheduled',
      fieldId: ZONING,
    });

    const plan = readLeadPlan(task.ws)!;
    const retry = plan.retries.at(-1)!;
    expect(retry).toMatchObject({
      fieldId: ZONING,
      fromState: 'completed',
      fromFindingStatus: 'evidenced',
      requestedBy: {
        kind: 'audit-correction',
        auditId: record.rounds[0]!.audit.auditId,
        reviewId: record.rounds[0]!.evidenceReview.reviewId,
      },
    });
    expect(plan.steps.find((s) => s.fieldId === ZONING)!.status).toBe('planned');
    expect(plan.steps.find((s) => s.fieldId === APN)).toEqual(
      before.steps.find((s) => s.fieldId === APN),
    );
    const progress = progressOf(task);
    expect(progress.find((f) => f.fieldId === APN)!.category).toBe('completed');

    // Continuing with the same verification is refused: the research has not happened.
    await expect(loop(task, verificationPath, { continueFrom: relativePath })).rejects.toThrow(
      /waiting for research/,
    );

    // The research comes back supported; PB-038 runs again; the rewriter cites it.
    await finishLead(task);
    store(task, [{ id: 'ev-zoning-2', fieldId: ZONING, value: 'R-2' }]);
    const reverified = await verify(task, ['R-9']);
    const next = await loop(task, reverified, {
      continueFrom: relativePath,
      reviser: {
        name: 'fixture-reviser',
        version: '1',
        revise: () => [recommendation(['ev-zoning-2'])],
      },
    });
    expect(next.record.rounds).toHaveLength(2);
    expect(next.record.rounds[1]!.verification.path).toBe(reverified);
    expect(next.record).toMatchObject({ outcome: 'complete', stopReason: 'all-passed' });
  });

  it('is budget-limited when PB-018 refuses the retry for lack of budget', async () => {
    const { task, verificationPath } = await researchTask('pb041-loop-budget');
    // The run has used every research round its limits allow.
    const plan = readLeadPlan(task.ws)!;
    saveLeadPlan(task.ws, { ...plan, limits: { ...plan.limits, maxResearchRounds: plan.round } });
    const { record } = await loop(task, verificationPath, {
      proposedConclusions: [onBoth()],
    });
    expect(record).toMatchObject({
      outcome: 'budget-limited',
      stopReason: 'retry-budget-exhausted',
    });
    expect(record.rounds[0]!.actions.find((a) => a.target === 'research')).toMatchObject({
      action: 'retry-refused',
      refusal: { code: 'budget-exhausted' },
    });
  });

  it('only an audit correction may reopen a field that completed with a finding', async () => {
    const task = buildTask('pb041-retry-gate');
    await finishLead(task);
    expect(retryField(task.ws, ZONING, { reason: 'x' })).toMatchObject({
      ok: false,
      errors: [{ code: 'not-retryable' }],
    });
    const audited = retryField(task.ws, ZONING, {
      reason: 'audit asked',
      auditCorrection: { auditId: 'audit-1', reviewId: 'review-1', correctionIds: ['c-1'] },
      raiseLimits: { maxResearchRounds: 6 },
    });
    expect(audited).toMatchObject({ ok: true, retry: { fromState: 'completed' } });
    // The field is back in progress; even an audit correction leaves it alone.
    expect(progressOf(task).find((f) => f.fieldId === ZONING)!.category).toBe('incomplete');
    expect(
      retryField(task.ws, ZONING, {
        reason: 'audit asked again',
        auditCorrection: { auditId: 'audit-1', reviewId: 'review-1', correctionIds: ['c-2'] },
        raiseLimits: { maxResearchRounds: 7 },
      }),
    ).toMatchObject({
      ok: false,
      errors: [{ code: 'not-retryable', message: expect.stringMatching(/failed or completed/) }],
    });
  });
});

describe('PB-041 phase 2: the Claude judge inside the loop (scripted runtime)', () => {
  const runtimeReplying = (reply: (task: string) => string) =>
    ({
      async launchSubagent(request: { task: string }): Promise<SubagentResult> {
        return {
          finalText: reply(request.task),
          structured: undefined,
          sessionId: 's',
          childSessionIds: [],
          usage: { toolCalls: 0, elapsedMs: 1 },
        };
      },
    }) as unknown as HarnessRuntime;

  it('records the Claude judge as the legal reviewer and passes on sound verdicts', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-claude-pass');
    const judge = new ClaudeAuditJudge(
      runtimeReplying(() => '{"outcome":"sound","rationale":"primary record"}'),
    );
    const { record } = await loop(task, verificationPath, { judge });
    expect(record.outcome).toBe('not-required');
    expect(judge.ledger.calls).toBeGreaterThan(0);
    const review = readAuditReview(task.ws, task.taskId, record.rounds[0]!.legalReview.path);
    expect(review.reviewer).toEqual({
      kind: 'legal-judge',
      name: 'claude-audit-judge',
      version: '2026-11-16',
    });
  });

  it('turns an unusable reply into a judge-failed escalation, never a pass', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-claude-bad');
    const judge = new ClaudeAuditJudge(runtimeReplying(() => 'Looks fine.'));
    const { record } = await loop(task, verificationPath, { judge });
    expect(record).toMatchObject({ outcome: 'open', stopReason: 'escalated' });
    const review = readAuditReview(task.ws, task.taskId, record.rounds[0]!.legalReview.path);
    expect(review.findings.every((f) => f.code === 'judge-failed')).toBe(true);
    expect(review.findings[0]!.detail).toMatch(/not with a valid verdict/);
  });
});

describe('PB-041 phase 2: the loop record contract', () => {
  it('rejects an outcome its stop reason cannot give', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-schema');
    const { record } = await loop(task, verificationPath);
    expect(() => CorrectionLoopRecord.parse({ ...record, outcome: 'complete' })).toThrow(
      /first round passed/,
    );
    expect(() => CorrectionLoopRecord.parse({ ...record, stopReason: 'round-limit' })).toThrow();
    expect(() => CorrectionLoopRecord.parse({ ...record, outcome: 'open' })).toThrow();
    expect(() =>
      CorrectionLoopRecord.parse({ ...record, rounds: [{ ...record.rounds[0]!, round: 2 }] }),
    ).toThrow(/numbered from 1/);
  });

  it('refuses an out-of-range round limit before publishing anything', async () => {
    const { task, verificationPath } = await basicTask('pb041-loop-range');
    await expect(loop(task, verificationPath, { maxRounds: 0 })).rejects.toThrow(
      CorrectionLoopRefused,
    );
    await expect(loop(task, verificationPath, { maxRounds: 11 })).rejects.toThrow(
      CorrectionLoopRefused,
    );
  });
});
