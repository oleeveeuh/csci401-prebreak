/**
 * PB-041 phase 2 x PB-042: the real review-bundle reader at the release gate.
 *
 * The release fixture mirrors tests/orchestration/verified-release.test.ts
 * (an eligible two-field task, PB-038-verified), but its review bundle comes
 * from real PB-041 records: a correction loop over real audits and reviews,
 * read back by `createReviewBundleReader`. Credential-free; the judge is the
 * offline fixture.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTaskContext } from '../../src/orchestration/task-artifacts.js';
import { dispatchDocumentWork } from '../../src/documents/dispatch.js';
import { extractWorkspaceDocuments } from '../../src/documents/extraction.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { prepareEvidenceOutput } from '../../src/evidence/prepare-output.js';
import { decideFindings } from '../../src/evidence/finding-rules.js';
import { verifyTaskClaims, type PassageSupportReviewer } from '../../src/evidence/verify-claims.js';
import {
  documentRef,
  documentResearchPacketId,
  documentResearchTaskId,
  documentSourceId,
} from '../../src/schemas/document-research.js';
import type { ProposedFact, SourceRecord } from '../../src/schemas/evidence.js';
import { ResearchPacket } from '../../src/schemas/research-packet.js';
import type { OutputSource } from '../../src/schemas/output.js';
import {
  initializeFieldCoverage,
  readFieldCoverage,
  saveFieldCoverage,
} from '../../src/orchestration/field-coverage.js';
import { releaseVerifiedResponse } from '../../src/orchestration/verified-release.js';
import { runCorrectionLoop } from '../../src/orchestration/audit-correction-loop.js';
import { createReviewBundleReader } from '../../src/orchestration/review-bundle-reader.js';
import { parseReleaseReviewBundle } from '../../src/schemas/release-review.js';
import type { ProposedConclusion } from '../../src/schemas/entitlement-audit.js';
import { tempRoots } from '../helpers/lead-fixtures.js';
// @ts-expect-error The fixture module is plain ESM with no type declarations.
import { fixtureAuditJudge } from '../../scripts/fixture-audit-judge.mjs';

const roots = tempRoots('pb041-reader-');
afterEach(roots.cleanupRoots);

const AT = '2026-11-15T00:00:00.000Z';
const ON = '2026-11-15';
const NOTES_ID = 'zoning-notes';
const NOTES_LINES = [
  'Parcel 0123-456-789 is recorded with the county as APN 0123-456-789.',
  'The situs address is 100 North Main Street, Example, CA 90000.',
];
const APN = 'parcel.apn';
const SITUS = 'parcel.situs_address';
const FACTS: Record<string, { factId: string; line: number; value: string; token: string }> = {
  [APN]: { factId: 'f-apn', line: 1, value: '0123-456-789', token: 'APN' },
  [SITUS]: {
    factId: 'f-situs',
    line: 2,
    value: '100 North Main Street, Example, CA 90000',
    token: 'address',
  },
};

interface Releasable {
  taskId: string;
  ws: string;
  prepared: Record<string, unknown>;
  verificationPath: string;
  extractionPath: string;
}

const reviewer: PassageSupportReviewer = {
  name: 'fixture-relevance-reviewer',
  version: '1',
  reviewSupport({ fieldId, passage, proposedValue }) {
    const token = FACTS[fieldId]?.token ?? '\u0000';
    return passage.includes(token) && passage.includes(proposedValue)
      ? { outcome: 'supports', rationale: 'the passage states the value for this field.' }
      : { outcome: 'insufficient', rationale: 'the passage does not carry the value.' };
  },
};

/** An eligible task: both fields evidenced from the document, verified, coverage complete. */
async function releasable(taskId: string): Promise<Releasable> {
  const bundle = roots.newRoot();
  writeFileSync(join(bundle, 'notes.md'), NOTES_LINES.join('\n'), 'utf8');
  const documents = [{ id: NOTES_ID, name: 'zoning notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const init = initializeStakeholderWorkspace(
    {
      version: 1,
      taskId,
      objective: 'PB-041 reader release test task',
      subject: {
        apn: '0123-456-789',
        address: '100 North Main Street, Example, CA 90000',
        jurisdiction: 'City of Example',
        county: 'Example County',
        state: 'CA',
      },
      projectContext: {},
      requestedFieldIds: [APN, SITUS],
      existingFindings: [],
      documents,
    },
    built.manifest,
    roots.newRoot(),
  );
  if (!init.ok) throw new Error(JSON.stringify(init));
  const ws = init.workspacePath;
  dispatchDocumentWork(ws, taskId);
  const extractionPath = (await extractWorkspaceDocuments(ws, taskId, bundle)).relativePath;

  const sha = readTaskContext(ws, taskId).manifest.entries[0]!.sha256!;
  const citation = documentRef({ documentId: NOTES_ID, sha256: sha });
  const source: SourceRecord = {
    sourceId: documentSourceId(taskId, NOTES_ID),
    citation,
    publisher: 'Stakeholder supplied document',
    authority: 'primary-document',
    retrievedOn: ON,
  };
  const packets = [APN, SITUS].map((fieldId) => {
    const spec = FACTS[fieldId]!;
    const fact: ProposedFact = {
      factId: spec.factId,
      value: spec.value,
      supportingPassage: NOTES_LINES[spec.line - 1]!,
      supportingLocator: `${citation};line:${spec.line}`,
      sourceId: source.sourceId,
      claimType: 'document-extract',
      derivation: 'direct-source-quotation',
    };
    return ResearchPacket.parse({
      packetVersion: 1,
      packetId: documentResearchPacketId(taskId, fieldId),
      task: {
        taskId: documentResearchTaskId(taskId, fieldId),
        catalogRowId: fieldId,
        question: `Research the field ${fieldId} using only the assigned stakeholder documents for task ${taskId}.`,
        jurisdictions: ['City of Example', 'Example County', 'CA'],
        assignedRole: 'document-researcher',
        createdAt: AT,
      },
      catalogRowId: fieldId,
      resolutionStatus: 'evidenced',
      value: spec.value,
      proposedFacts: [fact],
      sources: [source],
      supportingPassages: [
        {
          factId: fact.factId,
          sourceId: source.sourceId,
          passage: fact.supportingPassage,
          locator: fact.supportingLocator,
        },
      ],
      conflicts: [],
      usage: { toolCalls: 0, elapsedMs: 0 },
      producedAt: AT,
    });
  });
  const exportSource: OutputSource = {
    id: source.sourceId,
    sourceType: 'document',
    publisher: source.publisher,
    title: 'zoning notes',
    locator: 'supplied document',
    primary: true,
  };
  appendEvidence(ws, {
    taskId,
    assignments: packets.map((p) => p.task),
    sources: [source],
    facts: packets.flatMap((p) => p.proposedFacts),
    evidence: packets.flatMap((p) =>
      p.proposedFacts.map((proposed) => ({
        evidenceId: proposed.factId,
        subjectId: p.catalogRowId,
        fact: proposed,
        confidence: 'high' as const,
        confidenceRationale: 'Quoted from a verified artifact; an unverified proposal.',
        recordedAt: AT,
      })),
    ),
    packets,
    exportSources: [{ sourceId: source.sourceId, output: exportSource }],
  });
  const verificationPath = verifyTaskClaims(ws, {
    taskId,
    extractionPath,
    reviewer,
    verifiedOn: ON,
  }).recordRelativePath;

  const { decisions } = decideFindings(readEvidenceStore(ws, taskId), [APN, SITUS]);
  const evidencePrepared = prepareEvidenceOutput(ws, taskId, {
    patchId: 'patch-fixture',
    decisions,
  });
  const initialized = initializeFieldCoverage(ws);
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  const coverage = readFieldCoverage(ws);
  saveFieldCoverage(ws, {
    ...coverage,
    records: coverage.records.map((record) => ({
      ...record,
      state: 'completed' as const,
      findingStatus: 'evidenced' as const,
    })),
  });
  return {
    taskId,
    ws,
    extractionPath,
    verificationPath,
    prepared: {
      taskId,
      summary: 'Fixture release over real PB-041 records.',
      dossierPatches: evidencePrepared.dossierPatches,
      supportingPaths: evidencePrepared.supportingPaths,
    },
  };
}

const unsupported: ProposedConclusion = {
  section: 'recommendation',
  basis: 'flagged-judgment',
  statement: 'The parcel suits a duplex.',
  fieldIds: [APN],
  evidenceIds: [],
  judgmentNote: 'an inference, not an approval',
};

async function loopFor(
  task: Releasable,
  extra: Parameters<typeof runCorrectionLoop>[2] extends infer O ? Partial<O> : never = {},
) {
  return runCorrectionLoop(task.ws, task.taskId, {
    verificationPath: task.verificationPath,
    decidedOn: ON,
    judge: fixtureAuditJudge(),
    ...extra,
  });
}

const release = (task: Releasable, loopPath: string, verificationPath = task.verificationPath) =>
  releaseVerifiedResponse(task.ws, {
    taskId: task.taskId,
    prepared: task.prepared,
    verificationPath,
    reviewReader: createReviewBundleReader(task.ws, { loopPath }),
  });

describe('PB-041 x PB-042: releasing from real review records', () => {
  it('releases when the loop needed no corrections', async () => {
    const task = await releasable('pb041-reader-pass');
    const { record, relativePath } = await loopFor(task);
    expect(record.outcome).toBe('not-required');
    const outcome = release(task, relativePath);
    expect(outcome).toMatchObject({ status: 'released', taskId: task.taskId });
    if (outcome.status !== 'released') return;

    // The bundle the gate cleared is exactly what the reader maps from the records.
    const reader = createReviewBundleReader(task.ws, { loopPath: relativePath });
    const result = reader.loadReviewBundle({
      taskId: task.taskId,
      requestSha256: '0'.repeat(64),
      evidenceStateSha256: '0'.repeat(64),
      verificationId: 'unused',
      verificationSha256: '0'.repeat(64),
      candidateOutputSha256: null,
    });
    expect(result.kind).toBe('available');
    if (result.kind !== 'available') return;
    const bundle = parseReleaseReviewBundle(result.bundle);
    expect(outcome.reviewBundle.bundleId).toBe(bundle.bundleId);
    expect(bundle).toMatchObject({
      correctionLoop: 'not-required',
      evidenceVerifier: {
        verdict: 'pass',
        budgetLimited: false,
        review: { path: record.rounds[0]!.evidenceReview.path },
        audit: { path: record.rounds[0]!.audit.path },
      },
      legalJudge: { verdict: 'pass', reviewer: { name: 'fixture-audit-judge' } },
      escalation: { pending: false },
    });
    expect(bundle.candidateOutputSha256).toBeUndefined();
    // Releasing again is repeat-safe.
    expect(release(task, relativePath)).toMatchObject({ status: 'released', repeated: true });
  });

  it('releases after the loop corrected a conclusion (complete)', async () => {
    const task = await releasable('pb041-reader-complete');
    const { record, relativePath } = await loopFor(task, {
      proposedConclusions: [unsupported],
      reviser: {
        name: 'fixture-reviser',
        version: '1',
        revise: () => [{ ...unsupported, evidenceIds: ['f-apn'] }],
      },
    });
    expect(record.outcome).toBe('complete');
    expect(release(task, relativePath)).toMatchObject({ status: 'released' });
  });

  it('does not release an open loop, and says the corrections are unresolved', async () => {
    const task = await releasable('pb041-reader-open');
    const { record, relativePath } = await loopFor(task, { proposedConclusions: [unsupported] });
    expect(record.stopReason).toBe('awaiting-synthesis');
    const outcome = release(task, relativePath);
    expect(outcome).toMatchObject({
      status: 'rejected',
      gate: 'review-gate',
      code: 'review-not-passing',
      reviewOutcome: { outcome: 'not-passing', verdict: 'redo' },
    });
    if (outcome.status !== 'rejected') return;
    expect(outcome.issues.join(' ')).toMatch(/unresolved corrections/);
    expect(outcome.issues.join(' ')).toMatch(
      /evidence-verifier verdict: redo \(findings: redo unsupported-recommendation x1\)/,
    );
    expect(outcome.candidate).not.toBeNull();
  });

  it('reports a loop out of rounds as budget-limited', async () => {
    const task = await releasable('pb041-reader-limit');
    const { relativePath } = await loopFor(task, {
      proposedConclusions: [unsupported],
      maxRounds: 1,
    });
    expect(release(task, relativePath)).toMatchObject({
      status: 'rejected',
      reviewOutcome: { outcome: 'not-passing', verdict: 'budget-limited' },
    });
  });

  it('carries an escalation through as pending, with what needs a person', async () => {
    const task = await releasable('pb041-reader-escalate');
    const { relativePath } = await loopFor(task, {
      judge: fixtureAuditJudge({ mode: 'throws' }),
      proposedConclusions: [{ ...unsupported, evidenceIds: ['f-apn'] }],
    });
    const outcome = release(task, relativePath);
    expect(outcome).toMatchObject({
      status: 'rejected',
      reviewOutcome: { outcome: 'not-passing', verdict: 'escalate' },
    });
    if (outcome.status !== 'rejected') return;
    expect(outcome.issues.join(' ')).toMatch(/escalation pending: legal-judge judge-failed/);
  });

  it('is rejected as mismatched when released against another verification record', async () => {
    const task = await releasable('pb041-reader-mismatch');
    const { relativePath } = await loopFor(task);
    // Same evidence, verified again on a later day: a different PB-038 record.
    const later = verifyTaskClaims(task.ws, {
      taskId: task.taskId,
      extractionPath: task.extractionPath,
      reviewer,
      verifiedOn: '2026-11-16',
    }).recordRelativePath;
    expect(later).not.toBe(task.verificationPath);
    expect(release(task, relativePath, later)).toMatchObject({
      status: 'rejected',
      code: 'review-mismatched',
    });
  });

  it('is unavailable when the named loop record does not exist', async () => {
    const task = await releasable('pb041-reader-missing');
    expect(release(task, `audit/correction-loop-${'a'.repeat(64)}.json`)).toMatchObject({
      status: 'rejected',
      code: 'review-unavailable',
      reviewOutcome: {
        outcome: 'unavailable',
        reason: expect.stringContaining('no correction-loop record'),
      },
    });
  });

  it('fails as reader-failed when the loop record was altered', async () => {
    const task = await releasable('pb041-reader-tamper');
    const { path, relativePath } = await loopFor(task);
    writeFileSync(path, '{"tampered":true}', 'utf8');
    expect(release(task, relativePath)).toMatchObject({
      status: 'rejected',
      code: 'review-reader-failed',
    });
  });
});
