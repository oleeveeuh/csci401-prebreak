/**
 * PB-049 part B: the real ReviewBundleReader over PB-041's published records.
 *
 * The workspace fixture reuses the PB-042 release-gate chain exactly as
 * production does (document manifest -> workspace -> evidence -> PB-038 ->
 * PB-011 coverage), then runs PB-041 phase 1 for real — the audit, the
 * read-only evidence verifier, and the judge review with the offline fixture
 * judge — and injects the adapter at the release call site. No network, no
 * model, no default reader anywhere: the production default still stops at
 * `review-unavailable` (covered by the PB-042 suite).
 *
 * The committed records under `tests/fixtures/pb-041/` are REAL PB-041
 * records published by this exact pipeline, under their content-addressed
 * names. The drift test re-publishes them and byte-compares, so any change
 * to the audit or review contracts shows up as a fixture diff instead of a
 * silent shape change. Regenerate with WRITE_FIXTURES=1 pnpm vitest run
 * tests/orchestration/review-bundle-reader.test.ts.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { afterEach, describe, expect, it } from 'vitest';
import { EntitlementReviewBundleReader } from '../../src/orchestration/review-bundle-reader.js';
import {
  releaseVerifiedResponse,
  type ReviewBundleReader,
  type VerifiedReleaseOutcome,
} from '../../src/orchestration/verified-release.js';
import {
  releaseReviewBundleId,
  type ReleaseReviewBundle,
} from '../../src/schemas/release-review.js';
import {
  buildEntitlementAudit,
  reviewAuditEvidence,
  reviewAuditWithJudge,
} from '../../src/orchestration/entitlement-audit.js';
import type { ProposedConclusion } from '../../src/schemas/entitlement-audit.js';
// @ts-expect-error plain ESM
import { fixtureAuditJudge } from '../../scripts/fixture-audit-judge.mjs';
import { dispatchDocumentWork } from '../../src/documents/dispatch.js';
import { extractWorkspaceDocuments } from '../../src/documents/extraction.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { appendEvidence, readEvidenceStore } from '../../src/evidence/store.js';
import { prepareEvidenceOutput } from '../../src/evidence/prepare-output.js';
import { decideFindings } from '../../src/evidence/finding-rules.js';
import { verifyTaskClaims, type PassageSupportReviewer } from '../../src/evidence/verify-claims.js';
import {
  initializeFieldCoverage,
  readFieldCoverage,
  saveFieldCoverage,
} from '../../src/orchestration/field-coverage.js';
import { readTaskContext } from '../../src/orchestration/task-artifacts.js';
import {
  documentRef,
  documentResearchPacketId,
  documentResearchTaskId,
  documentSourceId,
} from '../../src/schemas/document-research.js';
import type { ProposedFact, SourceRecord } from '../../src/schemas/evidence.js';
import { ResearchPacket, type ResearchTask } from '../../src/schemas/research-packet.js';
import type { OutputSource } from '../../src/schemas/output.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb049-reader-');
afterEach(roots.cleanupRoots);

const AT = '2026-11-15T00:00:00.000Z';
const RETRIEVED_ON = '2026-11-15';
const VERIFIED_ON = '2026-11-15';
const AUDITED_ON = '2026-11-15';
const NOTES_ID = 'zoning-notes';
const NOTES_LINES = [
  'Parcel 0123-456-789 is recorded with the county as APN 0123-456-789.',
  'The situs address is 100 North Main Street, Example, CA 90000.',
  'The parcel covers 0.25 acres.',
  'The site requires 2 parking spaces per unit.',
];
const APN = 'parcel.apn';
const SITUS = 'parcel.situs_address';
const ACRES = 'parcel.gross_acres';
const PARKING = 'standards.parking';
const REQUESTED = [APN, SITUS, ACRES, PARKING];
const SUMMARY = 'PB-049 part B fixture: every requested field honestly attempted or remaining.';
const FIXTURE_DIR = resolve('tests/fixtures/pb-041');
const TASK_ID = 'pb049-reader-task';

interface Task {
  taskId: string;
  ws: string;
  bundle: string;
  root: string;
}

function buildTask(taskId: string): Task {
  const bundle = roots.newRoot();
  const root = roots.newRoot();
  writeFileSync(join(bundle, 'notes.md'), NOTES_LINES.join('\n'), 'utf8');
  const documents = [{ id: NOTES_ID, name: 'zoning notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle, {
    now: () => new Date(AT),
  });
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const request = {
    version: 1,
    taskId,
    objective: 'PB-049 part B release-reader test task',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: {},
    requestedFieldIds: REQUESTED,
    existingFindings: [],
    documents,
  };
  const ws = initializeStakeholderWorkspace(request, built.manifest, root, {
    now: () => new Date(AT),
  });
  if (!ws.ok) throw new Error(`workspace init failed: ${JSON.stringify(ws)}`);
  return { taskId, ws: ws.workspacePath, bundle, root };
}

async function runDocumentStages(task: Task): Promise<string> {
  dispatchDocumentWork(task.ws, task.taskId);
  const extraction = await extractWorkspaceDocuments(task.ws, task.taskId, task.bundle);
  return extraction.relativePath;
}

function shaOf(task: Task, documentId: string): string {
  const context = readTaskContext(task.ws, task.taskId);
  const entry = context.manifest.entries.find((candidate) => candidate.documentId === documentId);
  if (entry === undefined || entry.sha256 === null) {
    throw new Error(`no confirmed sha256 for ${documentId}`);
  }
  return entry.sha256;
}

const locatorOf = (task: Task, line: number): string =>
  `${documentRef({ documentId: NOTES_ID, sha256: shaOf(task, NOTES_ID) })};line:${line}`;

function documentSource(task: Task): SourceRecord {
  return {
    sourceId: documentSourceId(task.taskId, NOTES_ID),
    citation: documentRef({ documentId: NOTES_ID, sha256: shaOf(task, NOTES_ID) }),
    publisher: 'Stakeholder supplied document',
    authority: 'primary-document',
    retrievedOn: RETRIEVED_ON,
  };
}

const canonicalTask = (task: Task, fieldId: string): ResearchTask => ({
  taskId: documentResearchTaskId(task.taskId, fieldId),
  catalogRowId: fieldId,
  question: `Research the field ${fieldId} using only the assigned stakeholder documents for task ${task.taskId}.`,
  jurisdictions: ['City of Example', 'Example County', 'CA'],
  assignedRole: 'document-researcher',
  createdAt: AT,
});

function fact(
  task: Task,
  factId: string,
  source: SourceRecord,
  line: number,
  value: string,
): ProposedFact {
  return {
    factId,
    value,
    supportingPassage: NOTES_LINES[line - 1]!,
    supportingLocator: locatorOf(task, line),
    sourceId: source.sourceId,
    claimType: 'document-extract',
    derivation: 'direct-source-quotation',
  };
}

const FIELD_FACTS: Record<string, { factId: string; line: number; value: string }> = {
  [APN]: { factId: 'f-apn', line: 1, value: '0123-456-789' },
  [SITUS]: { factId: 'f-situs', line: 2, value: '100 North Main Street, Example, CA 90000' },
  [ACRES]: { factId: 'f-acres', line: 3, value: '0.25' },
  [PARKING]: { factId: 'f-parking', line: 4, value: '2 parking spaces per unit' },
};

const reviewerAll: PassageSupportReviewer = {
  name: 'fixture-relevance-reviewer',
  version: '1',
  reviewSupport({ passage, proposedValue }) {
    if (!passage.includes(proposedValue)) {
      return { outcome: 'insufficient', rationale: 'the passage does not carry the value.' };
    }
    return { outcome: 'supports', rationale: 'the passage states the value for this field.' };
  },
};

const exportMetadataFor = (source: SourceRecord): OutputSource => ({
  id: source.sourceId,
  sourceType: 'document',
  publisher: source.publisher,
  title: 'zoning notes',
  locator: 'supplied document',
  primary: true,
});

interface AuditedTask {
  task: Task;
  prepared: Record<string, unknown>;
  verificationPath: string;
  verificationId: string;
  auditPath: string;
  evidenceReviewPath: string;
  judgeReviewPath: string;
}

/**
 * The fully eligible, fully audited fixture: evidenced verified fields,
 * complete coverage, a published PB-041 audit, and both reviewer verdicts
 * (the offline rules judge, which passes this clean primary-document
 * fixture).
 */
async function auditedTask(
  taskId = TASK_ID,
  proposedConclusions: ProposedConclusion[] = [],
): Promise<AuditedTask> {
  const task = buildTask(taskId);
  const extractionPath = await runDocumentStages(task);
  const source = documentSource(task);
  const packets = REQUESTED.map((fieldId) => {
    const spec = FIELD_FACTS[fieldId]!;
    const proposed =
      fieldId === ACRES
        ? {
            ...fact(task, spec.factId, source, spec.line, spec.value),
            normalizedValue: { numeric: 0.25, unit: 'acres' },
          }
        : fact(task, spec.factId, source, spec.line, spec.value);
    return ResearchPacket.parse({
      packetVersion: 1,
      packetId: documentResearchPacketId(task.taskId, fieldId),
      task: canonicalTask(task, fieldId),
      catalogRowId: fieldId,
      resolutionStatus: 'evidenced',
      value: proposed.value,
      proposedFacts: [proposed],
      sources: [source],
      supportingPassages: [
        {
          factId: proposed.factId,
          sourceId: proposed.sourceId,
          passage: proposed.supportingPassage,
          locator: proposed.supportingLocator,
        },
      ],
      conflicts: [],
      usage: { toolCalls: 0, elapsedMs: 0 },
      producedAt: AT,
    });
  });
  appendEvidence(task.ws, {
    taskId: task.taskId,
    assignments: packets.map((entry) => entry.task),
    sources: [source],
    facts: packets.flatMap((entry) => entry.proposedFacts),
    evidence: packets.flatMap((entry) =>
      entry.proposedFacts.map((proposed) => ({
        evidenceId: proposed.factId,
        subjectId: entry.catalogRowId,
        fact: proposed,
        confidence: 'high' as const,
        confidenceRationale: 'Quoted from a verified artifact; an unverified proposal.',
        recordedAt: AT,
      })),
    ),
    packets,
    exportSources: [{ sourceId: source.sourceId, output: exportMetadataFor(source) }],
  });

  const verified = verifyTaskClaims(task.ws, {
    taskId: task.taskId,
    extractionPath,
    reviewer: reviewerAll,
    verifiedOn: VERIFIED_ON,
  });
  expect(verified.record.counts.verified).toBe(REQUESTED.length);

  const state = readEvidenceStore(task.ws, task.taskId);
  const { decisions } = decideFindings(state, REQUESTED);
  const evidencePrepared = prepareEvidenceOutput(task.ws, task.taskId, {
    patchId: 'patch-pb049',
    decisions,
  });
  const prepared = {
    taskId: task.taskId,
    summary: SUMMARY,
    dossierPatches: evidencePrepared.dossierPatches,
    supportingPaths: evidencePrepared.supportingPaths,
  };

  const initialized = initializeFieldCoverage(task.ws);
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  const coverage = readFieldCoverage(task.ws);
  saveFieldCoverage(task.ws, {
    ...coverage,
    records: coverage.records.map((record) =>
      REQUESTED.includes(record.fieldId)
        ? { ...record, state: 'completed' as const, findingStatus: 'evidenced' as const }
        : record,
    ),
  });

  const audit = buildEntitlementAudit(task.ws, task.taskId, {
    verificationPath: verified.recordRelativePath,
    auditedOn: AUDITED_ON,
    ...(proposedConclusions.length > 0 ? { proposedConclusions } : {}),
  });
  const evidenceReview = reviewAuditEvidence(task.ws, task.taskId, {
    auditPath: audit.relativePath,
    reviewedOn: AUDITED_ON,
  });
  const judgeReview = await reviewAuditWithJudge(task.ws, task.taskId, {
    auditPath: audit.relativePath,
    reviewedOn: AUDITED_ON,
    judge: fixtureAuditJudge({ mode: 'rules' }),
  });
  return {
    task,
    prepared,
    verificationPath: verified.recordRelativePath,
    verificationId: verified.record.verificationId,
    auditPath: audit.relativePath,
    evidenceReviewPath: evidenceReview.relativePath,
    judgeReviewPath: judgeReview.relativePath,
  };
}

const release = (audited: AuditedTask, reviewReader?: ReviewBundleReader): VerifiedReleaseOutcome =>
  releaseVerifiedResponse(audited.task.ws, {
    taskId: audited.task.taskId,
    prepared: audited.prepared,
    verificationPath: audited.verificationPath,
    ...(reviewReader !== undefined ? { reviewReader } : {}),
  });

describe('PB-049 part B: release succeeds only through real PB-041 records', () => {
  it('releases with the adapter over real audit and review records', async () => {
    const audited = await auditedTask();
    const reader = new EntitlementReviewBundleReader(audited.task.ws);

    // The adapter's bundle is the deterministic identity of the real records.
    const verificationSha256 = /([a-f0-9]{64})\.json$/.exec(audited.verificationPath)![1]!;
    const loaded = reader.loadReviewBundle({
      taskId: TASK_ID,
      requestSha256: '',
      evidenceStateSha256: '',
      verificationId: audited.verificationId,
      verificationSha256,
      candidateOutputSha256: null,
    });
    expect(loaded.kind).toBe('available');
    if (loaded.kind !== 'available') return;
    const bundle = loaded.bundle as ReleaseReviewBundle;
    expect(bundle.bundleId).toBe(releaseReviewBundleId(bundle));
    expect(bundle.evidenceVerifier.verdict).toBe('pass');
    expect(bundle.legalJudge.verdict).toBe('pass');
    expect(bundle.correctionLoop).toBe('not-required');
    expect(bundle.escalation.pending).toBe(false);
    expect(bundle.evidenceStateSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(bundle.requestSha256).toMatch(/^[a-f0-9]{64}$/);

    const outcome = release(audited, reader);
    expect(outcome.status).toBe('released');
    if (outcome.status !== 'released') return;
    expect(outcome.reviewBundle.bundleId).toBe(bundle.bundleId);
    expect(outcome.reviewBundle.formatVersion).toBe('release-review-bundle-1');
    expect(outcome.taskId).toBe(TASK_ID);
  }, 60_000);

  it('stops honestly at review-unavailable when no records exist for the candidate', async () => {
    const audited = await auditedTask('pb049-no-records');
    const bare = buildTask('pb049-bare');
    // A reader over a workspace with no audit directory at all.
    const outcome = release(audited, new EntitlementReviewBundleReader(bare.ws));
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('review-gate');
    expect(outcome.code).toBe('review-unavailable');
  }, 60_000);

  it('refuses an audit whose verification identity is not this release', async () => {
    const audited = await auditedTask('pb049-stale-audit');
    // Re-verify with a different reviewer identity: a new PB-038 record and a
    // new verificationId for the same task. The published audit still names
    // the first record, so the release query (carrying the new identity)
    // matches nothing, and the reader refuses rather than guessing.
    const reverified = verifyTaskClaims(audited.task.ws, {
      taskId: audited.task.taskId,
      extractionPath: await runDocumentStages(audited.task),
      reviewer: { ...reviewerAll, version: '2' },
      verifiedOn: VERIFIED_ON,
    });
    expect(reverified.record.verificationId).not.toBe(audited.verificationId);
    const outcome = releaseVerifiedResponse(audited.task.ws, {
      taskId: audited.task.taskId,
      prepared: audited.prepared,
      verificationPath: reverified.recordRelativePath,
      reviewReader: new EntitlementReviewBundleReader(audited.task.ws),
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('review-gate');
    expect(outcome.code).toBe('review-unavailable');
    expect(outcome.issues.join(' ')).toMatch(/no published PB-041 audit matches/);
  }, 60_000);

  it('fails closed when a published audit no longer hashes to its name', async () => {
    const audited = await auditedTask('pb049-tampered');
    // Tamper the audit bytes in place: same content-addressed path, different
    // content. The hash-bound read must refuse it.
    writeFileSync(
      join(audited.task.ws, audited.auditPath),
      readFileSync(join(audited.task.ws, audited.auditPath), 'utf8').replace(
        '"fields"',
        '"tampered"',
      ),
    );
    const outcome = release(audited, new EntitlementReviewBundleReader(audited.task.ws));
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('review-gate');
    expect(outcome.code).toBe('review-unavailable');
  }, 60_000);

  it('rejects a rebound real bundle as review-mismatched, and a holed one as review-malformed', async () => {
    const audited = await auditedTask('pb049-rebound');
    const reader = new EntitlementReviewBundleReader(audited.task.ws);
    const loaded = reader.loadReviewBundle({
      taskId: audited.task.taskId,
      requestSha256: '',
      evidenceStateSha256: '',
      verificationId: audited.verificationId,
      verificationSha256: /([a-f0-9]{64})\.json$/.exec(audited.verificationPath)![1]!,
      candidateOutputSha256: null,
    });
    expect(loaded.kind).toBe('available');
    if (loaded.kind !== 'available') return;
    const real = loaded.bundle as ReleaseReviewBundle;
    expect(real.bundleId).toBe(releaseReviewBundleId(real));

    // Rebound to another task (identity recomputed honestly) — the gate must
    // reject it as mismatched: even real records cannot release another task.
    const rebound = { ...real, taskId: 'pb049-other-task' } as ReleaseReviewBundle;
    const wrapper: ReviewBundleReader = {
      loadReviewBundle: () => ({
        kind: 'available',
        bundle: { ...rebound, bundleId: releaseReviewBundleId(rebound) },
      }),
    };
    const outcome = release(audited, wrapper);
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.code).toBe('review-mismatched');

    // A hole punched in an otherwise real bundle is malformed at the gate.
    const holed = { ...real } as Record<string, unknown>;
    delete holed.legalJudge;
    const holeWrapper: ReviewBundleReader = {
      loadReviewBundle: () => ({ kind: 'available', bundle: holed }),
    };
    const holedOutcome = release(audited, holeWrapper);
    expect(holedOutcome.status).toBe('rejected');
    if (holedOutcome.status !== 'rejected') return;
    expect(holedOutcome.code).toBe('review-malformed');
  }, 60_000);

  it('reports a judge redo as review-not-passing with an open correction loop', async () => {
    const audited = await auditedTask('pb049-redo', [
      {
        section: 'recommendation',
        basis: 'observed',
        statement:
          'The county will approve the four-unit subdivision without further study (fixture prediction).',
        fieldIds: [APN],
        evidenceIds: ['f-apn'],
      },
    ]);
    const outcome = release(audited, new EntitlementReviewBundleReader(audited.task.ws));
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('review-gate');
    expect(outcome.code).toBe('review-not-passing');
    expect(outcome.issues.join(' ')).toMatch(/legal-judge verdict: redo/);
  }, 60_000);
});

describe('PB-049 part B: committed fixtures are the real records, byte for byte', () => {
  it('republishes the committed audit and reviews from the same pipeline', async () => {
    const audited = await auditedTask();
    const published = new Map<string, Buffer>([
      [audited.auditPath, readFileSync(join(audited.task.ws, audited.auditPath))],
      [audited.evidenceReviewPath, readFileSync(join(audited.task.ws, audited.evidenceReviewPath))],
      [audited.judgeReviewPath, readFileSync(join(audited.task.ws, audited.judgeReviewPath))],
    ]);
    for (const [relativePath, bytes] of published) {
      const name = /([^/]+\.json)$/.exec(relativePath)![1]!;
      expect(existsSync(join(FIXTURE_DIR, name)), `missing fixture ${name}`).toBe(true);
      expect(bytes.equals(readFileSync(join(FIXTURE_DIR, name)))).toBe(true);
    }
  }, 60_000);

  it('the committed records hash to their own content-addressed names', () => {
    const files = readdirSync(FIXTURE_DIR).filter((name) => name.endsWith('.json'));
    expect(files).toHaveLength(3);
    for (const name of files) {
      const bytes = readFileSync(join(FIXTURE_DIR, name));
      const digest = createHash('sha256').update(bytes).digest('hex');
      // The name IS the digest PB-041 embedded in its published path; the
      // committed bytes must still hash to it.
      expect(`${name.split('-')[0]}-${digest}.json`).toBe(name);
    }
    const audits = files.filter((name) => name.startsWith('audit-'));
    const reviews = files.filter((name) => name.startsWith('review-'));
    expect(audits).toHaveLength(1);
    expect(reviews).toHaveLength(2);
    const audit = JSON.parse(readFileSync(join(FIXTURE_DIR, audits[0]!), 'utf8')) as {
      auditId: string;
      taskId: string;
    };
    expect(audit.taskId).toBe(TASK_ID);
    for (const name of reviews) {
      const review = JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8')) as {
        auditId: string;
        verdict: string;
      };
      expect(review.auditId).toBe(audit.auditId);
      expect(review.verdict).toBe('pass');
    }
  });
});

// Fixture regeneration hook: WRITE_FIXTURES=1 pnpm vitest run <this file>.
if (process.env['WRITE_FIXTURES'] === '1') {
  const audited = await auditedTask();
  mkdirSync(FIXTURE_DIR, { recursive: true });
  const records: string[] = [
    audited.auditPath,
    audited.evidenceReviewPath,
    audited.judgeReviewPath,
  ];
  for (const relativePath of records) {
    const name = /([^/]+\.json)$/.exec(relativePath)![1]!;
    writeFileSync(join(FIXTURE_DIR, name), readFileSync(join(audited.task.ws, relativePath)));
  }
  console.log('PB-041 fixtures written to', FIXTURE_DIR);
}
