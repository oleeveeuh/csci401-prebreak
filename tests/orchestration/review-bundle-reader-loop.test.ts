/**
 * PB-049 x PB-041 phase 2: the release-review reader over correction loops.
 *
 * A loop writes one audit per round, so when a loop ends on the release's
 * verification, `EntitlementReviewBundleReader` releases from the loop's
 * final round and carries its outcome. The fixture mirrors
 * tests/orchestration/verified-release.test.ts (an eligible two-field task,
 * PB-038-verified); the loop runs over real audits and reviews with the
 * offline fixture judge. Credential-free.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { EntitlementReviewBundleReader } from '../../src/orchestration/review-bundle-reader.js';
import { parseReleaseReviewBundle } from '../../src/schemas/release-review.js';
import { artifactHash, canonicalJson } from '../../src/orchestration/task-artifacts.js';
import { readEvidenceStore as readStore } from '../../src/evidence/store.js';
import type { ProposedConclusion } from '../../src/schemas/entitlement-audit.js';
import { tempRoots } from '../helpers/lead-fixtures.js';
// @ts-expect-error The fixture module is plain ESM with no type declarations.
import { fixtureAuditJudge } from '../../scripts/fixture-audit-judge.mjs';

const roots = tempRoots('pb049-loop-reader-');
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

const release = (task: Releasable, verificationPath = task.verificationPath) =>
  releaseVerifiedResponse(task.ws, {
    taskId: task.taskId,
    prepared: task.prepared,
    verificationPath,
    reviewReader: new EntitlementReviewBundleReader(task.ws),
  });

const rewriteToCite = {
  name: 'fixture-reviser',
  version: '1',
  revise: () => [{ ...unsupported, evidenceIds: ['f-apn'] }],
};

/** The reader's bundle for this task's own verification, parsed. */
function bundleOf(task: Releasable) {
  const verification = JSON.parse(
    readFileSync(join(readTaskContext(task.ws, task.taskId).root, task.verificationPath), 'utf8'),
  ) as { verificationId: string; stateSha256: string };
  const result = new EntitlementReviewBundleReader(task.ws).loadReviewBundle({
    taskId: task.taskId,
    requestSha256: artifactHash(canonicalJson(readTaskContext(task.ws, task.taskId).request)),
    evidenceStateSha256: artifactHash(canonicalJson(readStore(task.ws, task.taskId))),
    verificationId: verification.verificationId,
    verificationSha256: task.verificationPath.match(/([a-f0-9]{64})/)![1]!,
    candidateOutputSha256: null,
  });
  return result;
}

describe('PB-049: releasing from a PB-041 correction loop', () => {
  it('releases from the final round of a loop that corrected a conclusion', async () => {
    const task = await releasable('pb049-loop-complete');
    const { record } = await loopFor(task, {
      proposedConclusions: [unsupported],
      reviser: rewriteToCite,
    });
    expect(record).toMatchObject({ outcome: 'complete' });
    expect(record.rounds).toHaveLength(2);
    // Two audits now match this verification; the loop says which is final.
    const outcome = release(task);
    expect(outcome).toMatchObject({ status: 'released', taskId: task.taskId });
    const result = bundleOf(task);
    expect(result.kind).toBe('available');
    if (result.kind !== 'available') return;
    const bundle = parseReleaseReviewBundle(result.bundle);
    expect(bundle).toMatchObject({
      correctionLoop: 'complete',
      evidenceVerifier: {
        verdict: 'pass',
        audit: { path: record.rounds[1]!.audit.path },
        review: { path: record.rounds[1]!.evidenceReview.path },
      },
      legalJudge: { review: { path: record.rounds[1]!.legalReview.path } },
    });
  });

  it('carries a single-round loop as not-required, the same as phase 1 would', async () => {
    const task = await releasable('pb049-loop-pass');
    const { record } = await loopFor(task);
    expect(record.outcome).toBe('not-required');
    expect(release(task)).toMatchObject({ status: 'released' });
  });

  it('refuses an open loop, naming the unresolved corrections', async () => {
    const task = await releasable('pb049-loop-open');
    await loopFor(task, { proposedConclusions: [unsupported] });
    const outcome = release(task);
    expect(outcome).toMatchObject({
      status: 'rejected',
      code: 'review-not-passing',
      reviewOutcome: { outcome: 'not-passing', verdict: 'redo' },
    });
    if (outcome.status !== 'rejected') return;
    expect(outcome.issues.join(' ')).toMatch(/unresolved corrections/);
  });

  it('reports a loop out of rounds as budget-limited, not just open', async () => {
    const task = await releasable('pb049-loop-limit');
    await loopFor(task, { proposedConclusions: [unsupported], maxRounds: 1 });
    expect(release(task)).toMatchObject({
      status: 'rejected',
      reviewOutcome: { outcome: 'not-passing', verdict: 'budget-limited' },
    });
  });

  it('follows a continued loop to its newest record', async () => {
    const task = await releasable('pb049-loop-continued');
    const first = await loopFor(task, { proposedConclusions: [unsupported] });
    expect(first.record.outcome).toBe('open');
    const next = await loopFor(task, { continueFrom: first.relativePath, reviser: rewriteToCite });
    expect(next.record.outcome).toBe('complete');
    expect(release(task)).toMatchObject({ status: 'released' });
  });

  it('refuses to choose between two loops that both end on this verification', async () => {
    const task = await releasable('pb049-loop-two');
    await loopFor(task);
    await loopFor(task, { proposedConclusions: [unsupported], reviser: rewriteToCite });
    expect(release(task)).toMatchObject({
      status: 'rejected',
      code: 'review-unavailable',
      reviewOutcome: {
        outcome: 'unavailable',
        reason: expect.stringMatching(/2 correction loops end on this verification/),
      },
    });
  });

  it('fails closed on an unreadable loop record instead of falling back to phase 1', async () => {
    const task = await releasable('pb049-loop-tamper');
    // A loop that stopped budget-limited, over a single audit: phase 1 alone
    // would find one audit and map it, losing the loop's outcome.
    const { path } = await loopFor(task, { proposedConclusions: [unsupported], maxRounds: 1 });
    writeFileSync(path, '{"tampered":true}', 'utf8');
    expect(release(task)).toMatchObject({
      status: 'rejected',
      code: 'review-unavailable',
      reviewOutcome: { reason: expect.stringMatching(/correction-loop record .* is not readable/) },
    });
  });

  it('refuses a loop record whose final round names a review of another audit', async () => {
    const task = await releasable('pb049-loop-forged');
    // A passing evidence review of a different audit of this task.
    const other = await loopFor(task);
    const otherReview = other.record.rounds[0]!.evidenceReview;
    rmSync(other.path);
    const { record, path } = await loopFor(task, {
      proposedConclusions: [unsupported],
      reviser: rewriteToCite,
    });
    // A well-formed, correctly hashed record whose final round names that
    // other audit's review: every hash checks out, the binding does not.
    const forged = {
      ...record,
      rounds: [record.rounds[0]!, { ...record.rounds[1]!, evidenceReview: otherReview }],
    };
    const bytes = canonicalJson(forged);
    const root = readTaskContext(task.ws, task.taskId).root;
    writeFileSync(join(root, `audit/correction-loop-${artifactHash(bytes)}.json`), bytes);
    rmSync(path);
    expect(release(task)).toMatchObject({
      status: 'rejected',
      code: 'review-unavailable',
      reviewOutcome: {
        reason: expect.stringMatching(
          /evidence-verifier review that does not belong to its final audit/,
        ),
      },
    });
  });

  it('ignores a loop that ends on another verification record', async () => {
    const task = await releasable('pb049-loop-other');
    await loopFor(task);
    const later = verifyTaskClaims(task.ws, {
      taskId: task.taskId,
      extractionPath: task.extractionPath,
      reviewer,
      verifiedOn: '2026-11-16',
    }).recordRelativePath;
    // No loop and no audit for the later record: phase 1 reports no match.
    expect(release(task, later)).toMatchObject({
      status: 'rejected',
      code: 'review-unavailable',
      reviewOutcome: { reason: expect.stringMatching(/no published PB-041 audit matches/) },
    });
  });
});
