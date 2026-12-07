/**
 * PB-038 tests: deterministic claim verification over stored proposals.
 *
 * Credential-free throughout. Every proposal enters through the real PB-021
 * store (or the PB-035 runner with a scripted specialist), every document
 * locator resolves through the reused PB-020/PB-023 verified readers, and
 * the support reviewer is an injected deterministic stub — the service core
 * never sees a model. The one rule under test everywhere: verification is
 * separate from research, evidence storage, and export, and none of those
 * are mutated by it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  artifactHash,
  canonicalJson,
  readTaskContext,
} from '../../src/orchestration/task-artifacts.js';
import { dispatchDocumentWork } from '../../src/documents/dispatch.js';
import { extractWorkspaceDocuments } from '../../src/documents/extraction.js';
import { runConditionalOcr, type OcrEngine } from '../../src/documents/ocr.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { runDocumentResearch } from '../../src/orchestration/document-research.js';
import { scoutProposals } from '../../src/orchestration/case-scout.js';
import {
  appendEvidence,
  readEvidenceStore,
  readEvidenceStoreFromContext,
  EvidenceBatch,
} from '../../src/evidence/store.js';
import { prepareEvidenceOutput } from '../../src/evidence/prepare-output.js';
import {
  buildClaimVerificationSupport,
  verifySubjectClaims,
  verifyTaskClaims,
  type ClaimVerificationSupport,
  type PassageSupportReviewer,
} from '../../src/evidence/verify-claims.js';
import {
  documentRef,
  documentResearchPacketId,
  documentResearchTaskId,
  documentSourceId,
} from '../../src/schemas/document-research.js';
import {
  claimVerificationId,
  parseClaimVerificationRecord as parseRecord,
  verificationVerdictFor,
} from '../../src/schemas/verification.js';
import type { ConflictRecord, ProposedFact, SourceRecord } from '../../src/schemas/evidence.js';
import { ResearchPacket, type ResearchTask } from '../../src/schemas/research-packet.js';
import type { TypedValueMapping } from '../../src/schemas/verification.js';
import { CaseScoutAssignment, scoutFindingsId } from '../../src/schemas/scout-assignment.js';
import { parseScoutFindings } from '../../src/schemas/scout-findings.js';
import {
  BudgetController,
  defaultBudgetLimits,
} from '../../src/orchestration/budget-controller.js';
// PB-051 only: the real reviewer over a stub transport, to prove its failures cross the seam.
import { ClaudeSupportReviewer } from '../../src/harness/claude-support-reviewer.js';
import { ScriptedRuntime, tempRoots } from '../helpers/lead-fixtures.js';
// @ts-expect-error The synthetic fixture module is plain ESM with no type declarations.
import { syntheticPdf } from '../../scripts/synthetic-pdf.mjs';

const roots = tempRoots('pb038-');
const newRoot = roots.newRoot;
afterEach(roots.cleanupRoots);

const AT = '2026-10-31T00:00:00.000Z';
const RETRIEVED_ON = '2026-10-31';
const VERIFIED_ON = '2026-11-01';
const JURISDICTIONS = ['City of Example', 'Example County', 'CA'];
const TASK_ID = 'pb038-verify-task';
const ZONING = 'land_use.base_zoning_code';
const APN = 'parcel.apn';
const NOTES_ID = 'zoning-notes';
const DEED_ID = 'grant-deed';
const NOTES_LINES = [
  'Parcel 0123-456-789 is zoned R-2 (Medium Density Residential).',
  'The situs address is 100 North Main Street, Example, CA 90000.',
  'Districts R-2 and R-4 appear in the municipal table; this parcel is zoned R-2.',
  'Recorder note: the prior zoning was R-4 before the 2024 rezoning.',
];
const DEED_TEXT =
  'SYNTHETIC deed fixture: APN 0123-456-789, situs 100 N Main St, Example, CA 90000';

interface Task {
  taskId: string;
  ws: string;
  bundle: string;
}

function ocrEngine(confidence: number): OcrEngine {
  return {
    name: 'synthetic-ocr',
    version: '1',
    async recognizePage({ pdfBytes }) {
      if (!pdfBytes.subarray(0, 1024).includes('%PDF-')) {
        throw new Error('engine received unverified bytes');
      }
      return { text: DEED_TEXT, confidence };
    },
  };
}

function buildTask(taskId: string = TASK_ID): Task {
  const bundle = newRoot();
  writeFileSync(join(bundle, 'notes.md'), NOTES_LINES.join('\n'), 'utf8');
  writeFileSync(join(bundle, 'deed.pdf'), syntheticPdf('image'));
  const documents = [
    { id: NOTES_ID, name: 'zoning notes', path: 'notes.md' },
    { id: DEED_ID, name: 'grant deed', path: 'deed.pdf' },
  ];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const request = {
    version: 1,
    taskId,
    objective: 'PB-038 verification test task',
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
  };
  const ws = initializeStakeholderWorkspace(request, built.manifest, newRoot());
  if (!ws.ok) throw new Error(`workspace init failed: ${JSON.stringify(ws)}`);
  return { taskId, ws: ws.workspacePath, bundle };
}

/** Run the established PB-022 -> PB-020 -> PB-023 chain over a task. */
async function process(
  task: Task,
  deedConfidence = 0.97,
): Promise<{ dispatchPath: string; extractionPath: string; ocrPath?: string }> {
  const dispatch = dispatchDocumentWork(task.ws, task.taskId);
  const extraction = await extractWorkspaceDocuments(task.ws, task.taskId, task.bundle);
  const ocr = await runConditionalOcr(task.ws, task.taskId, task.bundle, {
    extractionPath: extraction.relativePath,
    engine: ocrEngine(deedConfidence),
  });
  return {
    dispatchPath: dispatch.relativePath,
    extractionPath: extraction.relativePath,
    ...(ocr.relativePath !== null ? { ocrPath: ocr.relativePath } : {}),
  };
}

function shaOf(task: Task, documentId: string): string {
  const context = readTaskContext(task.ws, task.taskId);
  const entry = context.manifest.entries.find((candidate) => candidate.documentId === documentId);
  if (entry === undefined || entry.sha256 === null) {
    throw new Error(`no confirmed sha256 for ${documentId}`);
  }
  return entry.sha256;
}

const locatorOf = (
  task: Task,
  documentId: string,
  kind: 'page' | 'line' | 'ocr-page',
  position: number,
): string => `${documentRef({ documentId, sha256: shaOf(task, documentId) })};${kind}:${position}`;

const documentSource = (task: Task, documentId: string): SourceRecord => ({
  sourceId: documentSourceId(task.taskId, documentId),
  citation: documentRef({ documentId, sha256: shaOf(task, documentId) }),
  publisher: 'Stakeholder supplied document',
  authority: 'primary-document',
  retrievedOn: RETRIEVED_ON,
});

const canonicalTask = (task: Task, fieldId: string): ResearchTask => ({
  taskId: documentResearchTaskId(task.taskId, fieldId),
  catalogRowId: fieldId,
  question: `Research the field ${fieldId} using only the assigned stakeholder documents for task ${task.taskId}.`,
  jurisdictions: JURISDICTIONS,
  assignedRole: 'document-researcher',
  createdAt: AT,
});

function fact(
  factId: string,
  source: SourceRecord,
  passage: string,
  locator: string,
  value: string,
  overrides: Partial<ProposedFact> = {},
): ProposedFact {
  return {
    factId,
    value,
    supportingPassage: passage,
    supportingLocator: locator,
    sourceId: source.sourceId,
    claimType: 'document-extract',
    derivation: 'direct-source-quotation',
    ...overrides,
  };
}

function packet(
  task: Task,
  fieldId: string,
  facts: ProposedFact[],
  sources: SourceRecord[],
  opts: Partial<ResearchPacket> = {},
): ResearchPacket {
  return ResearchPacket.parse({
    packetVersion: 1,
    packetId: documentResearchPacketId(task.taskId, fieldId),
    task: canonicalTask(task, fieldId),
    catalogRowId: fieldId,
    resolutionStatus: 'evidenced',
    ...(facts[0] !== undefined ? { value: facts[0]!.value } : {}),
    proposedFacts: facts,
    sources,
    supportingPassages: facts.map((entry) => ({
      factId: entry.factId,
      sourceId: entry.sourceId,
      passage: entry.supportingPassage,
      locator: entry.supportingLocator,
    })),
    conflicts: [],
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: AT,
    ...opts,
  });
}

interface StoredClaim {
  fact: ProposedFact;
  subjectId: string;
  confidence?: 'low' | 'medium' | 'high';
}

/** Store proposals exactly the way the PB-035 handoff would. */
function store(task: Task, packets: ResearchPacket[], claims: StoredClaim[] = []): void {
  appendEvidence(task.ws, {
    taskId: task.taskId,
    assignments: packets.map((entry) => entry.task),
    sources: packets.flatMap((entry) => entry.sources),
    evidence: claims.map((claim) => ({
      evidenceId: claim.fact.factId,
      subjectId: claim.subjectId,
      fact: claim.fact,
      confidence: claim.confidence ?? 'medium',
      confidenceRationale: 'Quoted from a verified artifact; an unverified proposal.',
      recordedAt: AT,
    })),
    conflicts: packets.flatMap((entry) => entry.conflicts),
    packets,
  });
}

const stored = (
  factRecord: ProposedFact,
  subjectId: string,
  confidence?: 'low' | 'medium' | 'high',
): StoredClaim => ({
  fact: factRecord,
  subjectId,
  ...(confidence !== undefined ? { confidence } : {}),
});

const reviewerAll = (
  outcome: 'supports' | 'contradicts' | 'insufficient',
): PassageSupportReviewer => ({
  name: 'stub-reviewer',
  version: '1',
  reviewSupport: () => ({ outcome, rationale: `the stub reviewer ${outcome} the passage.` }),
});

const reviewerByValue = (
  outcomes: Record<string, 'supports' | 'contradicts' | 'insufficient'>,
): PassageSupportReviewer => ({
  name: 'stub-reviewer',
  version: '1',
  reviewSupport: (request) => ({
    outcome: outcomes[request.proposedValue] ?? 'insufficient',
    rationale: `stub verdict for ${request.proposedValue}.`,
  }),
});

interface VerifyOptions {
  extractionPath: string;
  ocrPath?: string | undefined;
  reviewer?: PassageSupportReviewer | undefined;
  mappings?: TypedValueMapping[] | undefined;
}

function verify(task: Task, options: VerifyOptions) {
  return verifyTaskClaims(task.ws, {
    taskId: task.taskId,
    extractionPath: options.extractionPath,
    ...(options.ocrPath !== undefined ? { ocrPath: options.ocrPath } : {}),
    ...(options.mappings !== undefined ? { typedValueMappings: options.mappings } : {}),
    ...(options.reviewer !== undefined ? { reviewer: options.reviewer } : {}),
    verifiedOn: VERIFIED_ON,
  });
}

function subjectOf<R extends { record: { subjects: { subjectId: string }[] } }>(
  run: R,
  subjectId: string,
): R['record']['subjects'][number] {
  const subject = run.record.subjects.find((entry) => entry.subjectId === subjectId);
  if (subject === undefined) throw new Error(`no subject ${subjectId} in the record`);
  return subject;
}

function hashTree(root: string, relative = ''): string {
  const entries = readdirSync(join(root, relative), { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  const lines: string[] = [];
  for (const entry of entries) {
    const next = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) lines.push(hashTree(root, next));
    else lines.push(`${next}:${artifactHash(readFileSync(join(root, next)))}`);
  }
  return lines.join('\n');
}

describe('claim verification (PB-038)', () => {
  it('verifies a directly supported typed value', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const zoningFact = fact(
      'fact-zone',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    const zoningPacket = packet(task, ZONING, [zoningFact], [source]);
    store(task, [zoningPacket], [stored(zoningFact, ZONING)]);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
      mappings: [{ evidenceId: zoningFact.factId, value: { kind: 'text', value: 'R-2' } }],
    });
    const subject = subjectOf(run, ZONING);
    expect(subject.verdict).toBe('verified');
    expect(subject.candidates).toHaveLength(1);
    expect(subject.candidates[0]).toMatchObject({
      factId: 'fact-zone',
      evidenceId: 'fact-zone',
      verdict: 'verified',
      lowConfidenceOcr: false,
    });
    expect(subject.candidates[0]!.checks.every((check) => check.passed)).toBe(true);
    expect(run.record.counts).toMatchObject({ subjects: 1, verified: 1, unsupported: 0 });
    // The record is content-addressed, schema-valid, and readable from disk.
    expect(run.record.verificationId).toMatch(/^claim-verify-[0-9a-f]{16}$/);
    expect(existsSync(run.recordPath)).toBe(true);
    const reread = parseRecord(JSON.parse(readFileSync(run.recordPath, 'utf8')));
    expect(reread.verificationId).toBe(run.record.verificationId);
    // The advisory bridge keeps its existing verdict contract.
    expect(run.assessments).toHaveLength(1);
    expect(run.assessments[0]!.verdict).toBe('verified');
    expect(verificationVerdictFor('unsupported')).toBe('rejected');
    expect(verificationVerdictFor('contradicted')).toBe('rejected');
    expect(verificationVerdictFor('unverifiable')).toBe('needs-review');
  });

  it('reports unsupported when the passage does not support the field', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const zoningFact = fact(
      'fact-zone',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    store(task, [packet(task, ZONING, [zoningFact], [source])], [stored(zoningFact, ZONING)]);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('insufficient'),
    });
    const subject = subjectOf(run, ZONING);
    expect(subject.verdict).toBe('unsupported');
    expect(subject.candidates[0]!.verdict).toBe('unsupported');
    const review = subject.candidates[0]!.checks.find((check) => check.checkId.endsWith('#review'));
    expect(review?.passed).toBe(false);
    expect(review?.note).toContain('insufficient');
  });

  it('reports contradicted when the passage supports an incompatible value', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    // The value R-4 IS inside the passage; the passage asserts R-2 for the parcel.
    const zoningFact = fact(
      'fact-zone',
      source,
      NOTES_LINES[2]!,
      locatorOf(task, NOTES_ID, 'line', 3),
      'R-4',
    );
    store(task, [packet(task, ZONING, [zoningFact], [source])], [stored(zoningFact, ZONING)]);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('contradicts'),
    });
    const subject = subjectOf(run, ZONING);
    expect(subject.verdict).toBe('contradicted');
    expect(subject.candidates[0]!.verdict).toBe('contradicted');
    const review = subject.candidates[0]!.checks.find((check) => check.checkId.endsWith('#review'));
    expect(review?.note).toContain('incompatible value');
    // The advisory bridge reports the rejection; the record keeps the reason.
    expect(run.assessments[0]!.verdict).toBe('rejected');
  });

  it('returns unverifiable for missing or unreadable evidence', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const ghost = fact(
      'fact-ghost',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'page', 99),
      'R-2',
    );
    store(task, [packet(task, ZONING, [ghost], [source])], [stored(ghost, ZONING)]);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    const candidate = subjectOf(run, ZONING).candidates[0]!;
    expect(candidate.verdict).toBe('unverifiable');
    expect(candidate.checks.some((check) => check.note?.includes('does not resolve'))).toBe(true);
    // An extraction path that is not the published artifact fails its verified read.
    const bogus = `research/extractions/extraction-${'0'.repeat(64)}.json`;
    expect(() =>
      verify(task, { extractionPath: bogus, reviewer: reviewerAll('supports') }),
    ).toThrow();
  });

  it('rejects hash and locator mismatches', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const staleHashLocator = `${documentRef({ documentId: NOTES_ID, sha256: '0'.repeat(64) })};line:1`;
    const stale = fact('fact-stale', source, NOTES_LINES[0]!, staleHashLocator, 'R-2');
    store(task, [packet(task, ZONING, [stale], [source])], [stored(stale, ZONING)]);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    expect(subjectOf(run, ZONING).candidates[0]!.verdict).toBe('unverifiable');
    // Tampering with the published artifact is caught by the hash-bound reader.
    const context = readTaskContext(task.ws, task.taskId);
    const artifactPath = join(context.root, paths.extractionPath);
    const tampered = JSON.parse(readFileSync(artifactPath, 'utf8'));
    tampered.results[0]!.segments[0]!.text = 'TAMPERED';
    writeFileSync(artifactPath, canonicalJson(tampered));
    expect(() =>
      verify(task, { extractionPath: paths.extractionPath, reviewer: reviewerAll('supports') }),
    ).toThrow(/hash|baseline|mismatch/i);
  });

  it('rejects wrong-task, wrong-source, and unrequested-field proposals', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const zoningFact = fact(
      'fact-zone',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    const outsideSource: SourceRecord = {
      sourceId: 'map',
      citation: 'County parcel map',
      publisher: 'Example County',
      authority: 'agency-database',
      retrievedOn: RETRIEVED_ON,
    };
    const wrongSource = fact(
      'fact-wrong-source',
      outsideSource,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    appendEvidence(task.ws, {
      taskId: task.taskId,
      assignments: [canonicalTask(task, ZONING)],
      sources: [source, outsideSource],
      evidence: [zoningFact, wrongSource].map((entry) => ({
        evidenceId: entry.factId,
        subjectId: ZONING,
        fact: entry,
        confidence: 'medium' as const,
        confidenceRationale: 'Quoted; unverified proposal.',
        recordedAt: AT,
      })),
      packets: [packet(task, ZONING, [zoningFact], [source])],
    });
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    const subject = subjectOf(run, ZONING);
    const byFact = new Map(subject.candidates.map((entry) => [entry.factId, entry]));
    // Wrong source: the locator names the notes document; the fact claims the map.
    expect(byFact.get('fact-wrong-source')!.verdict).toBe('unverifiable');
    expect(
      byFact
        .get('fact-wrong-source')!
        .checks.some((check) => check.note?.includes('is not the cited document')),
    ).toBe(true);
    expect(run.record.unresolvedSourceIds).toContain('map');

    // Wrong task and unrequested field cannot be stored, so they are checked
    // against the pure verifier with a doctored state, as defense in depth.
    const context = readTaskContext(task.ws, task.taskId);
    const state = readEvidenceStore(task.ws, task.taskId);
    const support: ClaimVerificationSupport = {
      request: context.request,
      manifest: context.manifest,
      state: { ...state, assignments: [] },
      ...buildClaimVerificationSupport(context, task.taskId, paths.extractionPath, null),
    };
    const wrongTask = verifySubjectClaims(ZONING, support, {
      typedValueMappings: [],
      reviewer: reviewerAll('supports'),
    });
    expect(
      wrongTask.checks.some((check) => check.checkId.endsWith('#task-identity') && !check.passed),
    ).toBe(true);
    expect(wrongTask.verdict).toBe('unverifiable');

    const unrequested: ClaimVerificationSupport = {
      ...support,
      state: {
        ...state,
        evidence: [
          ...state.evidence,
          {
            evidenceId: 'e-outside',
            subjectId: 'parcel.zoning_overlay',
            fact: { ...zoningFact, factId: 'fact-outside' },
            confidence: 'medium',
            confidenceRationale: 'Quoted; unverified proposal.',
            recordedAt: AT,
          },
        ],
      },
    };
    const outside = verifySubjectClaims('parcel.zoning_overlay', unrequested, {
      typedValueMappings: [],
      reviewer: reviewerAll('supports'),
    });
    expect(outside.candidates[0]!.checks[0]!.note).toContain('outside the requested scope');
    expect(outside.verdict).toBe('unverifiable');
  });

  it('does not accept a value that only appears outside the cited passage', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    // '90000' appears on line 2; the claim cites line 1.
    const zipFact = fact(
      'fact-zip',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      '90000',
    );
    store(task, [packet(task, ZONING, [zipFact], [source])], [stored(zipFact, ZONING)]);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    const candidate = subjectOf(run, ZONING).candidates[0]!;
    expect(candidate.verdict).toBe('unsupported');
    expect(
      candidate.checks.some((check) =>
        check.note?.includes('does not appear inside the cited passage'),
      ),
    ).toBe(true);
  });

  it('verifies conflicting candidates independently and preserves every verdict', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const current = fact(
      'fact-current',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    const prior = fact(
      'fact-prior',
      source,
      NOTES_LINES[3]!,
      locatorOf(task, NOTES_ID, 'line', 4),
      'R-4',
    );
    const conflict: ConflictRecord = {
      conflictId: 'conflict-zoning',
      subjectId: ZONING,
      evidenceIds: ['fact-current', 'fact-prior'],
      description: 'Two passages disagree on the zoning designation.',
      recordedAt: AT,
    };
    const conflictingPacket = packet(task, ZONING, [current, prior], [source], {
      resolutionStatus: 'conflicting',
      conflicts: [conflict],
    });
    store(task, [conflictingPacket], [stored(current, ZONING), stored(prior, ZONING)]);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    const subject = subjectOf(run, ZONING);
    expect(subject.candidates.map((entry) => entry.verdict)).toEqual(['verified', 'verified']);
    expect(subject.conflicts[0]!.verdict).toBe('verified');
    expect(subject.conflicts[0]!.checks[0]!.note).toContain('preserved, not resolved');
    expect(subject.verdict).toBe('verified');
    expect(run.record.counts).toMatchObject({ verified: 1 });

    // One side contradicted: both candidates stay in the record with their own
    // verdicts; nothing is deleted, overwritten, or resolved into a winner.
    const run2 = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerByValue({ 'R-2': 'supports', 'R-4': 'contradicts' }),
    });
    const subject2 = subjectOf(run2, ZONING);
    const byFact = new Map(subject2.candidates.map((entry) => [entry.factId, entry]));
    expect(byFact.get('fact-current')!.verdict).toBe('verified');
    expect(byFact.get('fact-prior')!.verdict).toBe('contradicted');
    expect(subject2.conflicts[0]!.verdict).toBe('unverifiable');
    expect(subject2.verdict).toBe('contradicted');
  });

  it('handles low-confidence OCR conservatively', async () => {
    const task = buildTask();
    const paths = await process(task, 0.5);
    const source = documentSource(task, DEED_ID);
    const deedFact = fact(
      'fact-deed',
      source,
      DEED_TEXT,
      locatorOf(task, DEED_ID, 'ocr-page', 1),
      '0123-456-789',
    );
    store(task, [packet(task, APN, [deedFact], [source])], [stored(deedFact, APN, 'low')]);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      ocrPath: paths.ocrPath,
      reviewer: reviewerAll('supports'),
    });
    const candidate = subjectOf(run, APN).candidates[0]!;
    expect(candidate.lowConfidenceOcr).toBe(true);
    expect(candidate.verdict).toBe('unverifiable');
    expect(candidate.checks.some((check) => check.note?.includes('low-confidence'))).toBe(true);

    // The same claim over a high-confidence recognition verifies: the flag,
    // not the OCR itself, decides.
    const task2 = buildTask('pb038-high-conf');
    const paths2 = await process(task2, 0.99);
    const source2 = documentSource(task2, DEED_ID);
    const deedFact2 = fact(
      'fact-deed',
      source2,
      DEED_TEXT,
      locatorOf(task2, DEED_ID, 'ocr-page', 1),
      '0123-456-789',
    );
    store(task2, [packet(task2, APN, [deedFact2], [source2])], [stored(deedFact2, APN)]);
    const run2 = verify(task2, {
      extractionPath: paths2.extractionPath,
      ocrPath: paths2.ocrPath,
      reviewer: reviewerAll('supports'),
    });
    expect(subjectOf(run2, APN).candidates[0]).toMatchObject({
      verdict: 'verified',
      lowConfidenceOcr: false,
    });
  });

  it('cannot verify negative statuses without their required support', async () => {
    const task = buildTask();
    const paths = await process(task);
    const disclosed = packet(task, ZONING, [], [], {
      resolutionStatus: 'not-found',
      authoritiesSearched: [
        { name: 'zoning notes', authority: 'primary-document', query: 'base zoning', found: false },
      ],
      limitations: {
        toolLimitations: [],
        inputLimitations: ['The supplied notes are not the zoning ordinance.'],
      },
    });
    store(task, [disclosed]);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    const subject = subjectOf(run, ZONING);
    // The form checks pass (it says what was searched and admits the limit),
    // but the absence claim itself is never verified.
    expect(subject.checks.find((check) => check.checkId.endsWith('#status-form'))!.passed).toBe(
      true,
    );
    expect(subject.checks.find((check) => check.checkId.endsWith('#substantive'))!.passed).toBe(
      false,
    );
    expect(subject.verdict).toBe('unverifiable');

    // Without its required support the record cannot even stand as stated.
    const task2 = buildTask('pb038-bare-notfound');
    const paths2 = await process(task2);
    const bare = packet(task2, ZONING, [], [], { resolutionStatus: 'not-found' });
    store(task2, [bare]);
    const run2 = verify(task2, {
      extractionPath: paths2.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    const subject2 = subjectOf(run2, ZONING);
    expect(subject2.checks.find((check) => check.checkId.endsWith('#status-form'))!.passed).toBe(
      false,
    );
    expect(subject2.verdict).toBe('unsupported');
  });

  it('repeats to the same identity without duplicating artifacts', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const zoningFact = fact(
      'fact-zone',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    store(task, [packet(task, ZONING, [zoningFact], [source])], [stored(zoningFact, ZONING)]);
    const options: VerifyOptions = {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    };
    const first = verify(task, options);
    const second = verify(task, options);
    expect(first.repeated).toBe(false);
    expect(second.repeated).toBe(true);
    expect(second.recordRelativePath).toBe(first.recordRelativePath);
    expect(second.record.verificationId).toBe(first.record.verificationId);
    const dir = join(readTaskContext(task.ws, task.taskId).root, 'verification');
    expect(readdirSync(dir)).toHaveLength(1);
    // The identity tracks the inputs, never the wall clock: a different run
    // date is a different record, published beside the first, never over it.
    const third = verifyTaskClaims(task.ws, {
      taskId: task.taskId,
      extractionPath: options.extractionPath,
      ...(options.reviewer !== undefined ? { reviewer: options.reviewer } : {}),
      verifiedOn: '2026-11-02',
    });
    expect(third.recordRelativePath).not.toBe(first.recordRelativePath);
    expect(readdirSync(dir)).toHaveLength(2);
    // And the identity is a pure function of the documented inputs.
    expect(
      claimVerificationId({
        taskId: task.taskId,
        stateSha256: first.record.stateSha256,
        extractionPath: first.record.extractionPath,
        ocrPath: first.record.ocrPath,
        typedValueMappings: first.record.typedValueMappings,
        reviewer: first.record.reviewer,
        verifiedOn: first.record.verifiedOn,
      }),
    ).toBe(first.record.verificationId);
  });

  it('mutates neither PB-021 evidence nor PB-019 exports', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const zoningFact = fact(
      'fact-zone',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    appendEvidence(task.ws, {
      taskId: task.taskId,
      assignments: [canonicalTask(task, ZONING)],
      sources: [source],
      exportSources: [
        {
          sourceId: source.sourceId,
          output: {
            id: source.sourceId,
            sourceType: 'provided-document',
            publisher: source.publisher,
            title: 'zoning notes',
            locator: source.citation,
            primary: false,
          },
        },
      ],
      evidence: [
        {
          evidenceId: zoningFact.factId,
          subjectId: ZONING,
          fact: zoningFact,
          confidence: 'medium',
          confidenceRationale: 'Quoted; unverified proposal.',
          recordedAt: AT,
        },
      ],
      packets: [packet(task, ZONING, [zoningFact], [source])],
    });
    // A PB-019 preparation exists before verification runs.
    prepareEvidenceOutput(task.ws, task.taskId, {
      patchId: 'patch-1',
      decisions: [
        {
          finding: {
            fieldId: ZONING,
            status: 'evidenced',
            sourceIds: [source.sourceId],
            inputFactIds: [],
            candidates: [],
            documentTypes: [],
            value: { kind: 'text', value: 'R-2' },
          },
          evidenceIds: [zoningFact.factId],
          packetIds: [],
          valueMappings: [{ evidenceId: zoningFact.factId, value: { kind: 'text', value: 'R-2' } }],
          rationale: 'Explicit synthetic mapping; verification is separate.',
        },
      ],
    });
    const context = readTaskContext(task.ws, task.taskId);
    const stateBefore = canonicalJson(readEvidenceStore(task.ws, task.taskId));
    const evidenceTreeBefore = hashTree(join(context.root, 'evidence'));
    const outputTreeBefore = hashTree(join(context.root, 'output'));

    verify(task, { extractionPath: paths.extractionPath, reviewer: reviewerAll('supports') });

    expect(canonicalJson(readEvidenceStore(task.ws, task.taskId))).toBe(stateBefore);
    expect(hashTree(join(context.root, 'evidence'))).toBe(evidenceTreeBefore);
    expect(hashTree(join(context.root, 'output'))).toBe(outputTreeBefore);
    // The only new state is the verification record itself.
    expect(existsSync(join(context.root, 'verification'))).toBe(true);
  });

  it('keeps pre-PB-038 evidence records readable and unverifiable, not verified', async () => {
    const task = buildTask();
    const paths = await process(task);
    const batch = EvidenceBatch.parse(
      JSON.parse(
        readFileSync(new URL('../fixtures/pb-021/evidence.json', import.meta.url), 'utf8'),
      ),
    );
    const appended = appendEvidence(task.ws, { ...batch, taskId: task.taskId });
    const storeBefore = canonicalJson(appended.state);
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    // The fixture's sources ('map', 'lookup') are not workspace documents, so
    // its claims are honestly unverifiable here — and the store is unchanged.
    expect(run.record.counts).toMatchObject({ subjects: 1, unverifiable: 1 });
    expect(run.record.unresolvedSourceIds).toEqual(expect.arrayContaining(['map', 'lookup']));
    expect(canonicalJson(readEvidenceStore(task.ws, task.taskId))).toBe(storeBefore);
  });

  it('accepts valid PB-035 and PB-037 proposals into one verification run', async () => {
    const task = buildTask();
    const paths = await process(task);
    // PB-035: the real runner with a scripted specialist whose reply quotes
    // the artifacts exactly.
    const source = documentSource(task, NOTES_ID);
    const zoningFact = fact(
      'fact-zone',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    const runtime = new ScriptedRuntime(task.ws, (request) => ({
      text: JSON.stringify({
        formatVersion: 'document-research-1',
        taskId: task.taskId,
        assignmentSha256: /assignmentSha256: ([0-9a-f]{64})/.exec(request.task)![1]!,
        packets: [packet(task, ZONING, [zoningFact], [source])],
      }),
    }));
    await runtime.start();
    const research = await runDocumentResearch(task.ws, runtime, {
      taskId: task.taskId,
      fieldIds: [ZONING],
      dispatchPath: paths.dispatchPath,
      extractionPath: paths.extractionPath,
      ...(paths.ocrPath !== undefined ? { ocrPath: paths.ocrPath } : {}),
      retrievedOn: RETRIEVED_ON,
    });
    expect(research.status).toBe('completed');
    if (research.status !== 'completed') throw new Error('document research did not complete');

    // PB-037: a scout's source candidates enter the same store through the
    // deterministic handoff (assignments + sources, never facts).
    const question = 'Which sources govern the base zoning code?';
    const assignment = CaseScoutAssignment.parse({
      formatVersion: 'case-scout-assignment-1',
      taskId: task.taskId,
      role: 'zoning-scout',
      question,
      fieldIds: [ZONING],
      tools: ['web_search'],
      expectedResult: 'scout-findings-1',
      budget: defaultBudgetLimits(),
      jurisdictions: JURISDICTIONS,
      retrievedOn: RETRIEVED_ON,
      createdAt: AT,
    });
    const findings = parseScoutFindings({
      recordVersion: 1,
      findingsId: scoutFindingsId(task.taskId, 'zoning-scout', question),
      taskId: task.taskId,
      question,
      scoutedBy: 'zoning-scout',
      sourceCandidates: [
        {
          candidateId: 'cand-1',
          citation: 'Testville Municipal Code 18.20.030',
          publisher: 'City of Testville',
          authority: 'municipal-code',
          jurisdiction: 'City of Example',
          relevance: 'Contains the base zoning designation.',
          retrievedOn: RETRIEVED_ON,
        },
      ],
      createdAt: AT,
      fieldIds: [ZONING],
      completion: 'complete',
      limitations: [],
      failures: [],
    });
    const handoff = scoutProposals(findings, assignment);
    expect(handoff.ineligibleProposals).toHaveLength(0);
    appendEvidence(task.ws, research.proposals);
    appendEvidence(task.ws, handoff.proposals);
    const verification = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    // The PB-035 packet verifies; the scout's source is listed for PB-039,
    // never treated as verified, and no claim is invented for it.
    expect(subjectOf(verification, ZONING).verdict).toBe('verified');
    expect(verification.record.unresolvedSourceIds.length).toBeGreaterThan(0);
    expect(verification.record.counts).toMatchObject({ subjects: 1, verified: 1 });
  });

  it('does not let containment, no reviewer, or a malformed proposal bypass verification', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    // Dishonest quotation: the value R-4 IS in the passage, but the passage
    // asserts R-2 for this parcel. Containment alone must never verify it.
    const zoningFact = fact(
      'fact-dishonest',
      source,
      NOTES_LINES[2]!,
      locatorOf(task, NOTES_ID, 'line', 3),
      'R-4',
    );
    store(task, [packet(task, ZONING, [zoningFact], [source])], [stored(zoningFact, ZONING)]);
    const withoutReviewer = verify(task, { extractionPath: paths.extractionPath });
    expect(subjectOf(withoutReviewer, ZONING).candidates[0]!.verdict).toBe('unverifiable');
    expect(withoutReviewer.record.limitations.join(' ')).toContain(
      'No support reviewer was configured',
    );
    const caught = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('contradicts'),
    });
    expect(subjectOf(caught, ZONING).candidates[0]!.verdict).toBe('contradicted');

    // A malformed proposal never reaches verification at all: the PB-035
    // validator rejects it whole, and the store stays as it was.
    const stateBefore = canonicalJson(readEvidenceStore(task.ws, task.taskId));
    const lying = packet(
      task,
      APN,
      [
        fact(
          'fact-lying',
          source,
          NOTES_LINES[0]!,
          locatorOf(task, NOTES_ID, 'line', 1),
          '0123-456-789',
        ),
      ],
      [source],
    );
    lying.catalogRowId = APN;
    lying.task = canonicalTask(task, APN);
    lying.supportingPassages[0]!.passage = 'A passage that appears nowhere in the artifact';
    const runtime = new ScriptedRuntime(task.ws, (request) => ({
      text: JSON.stringify({
        formatVersion: 'document-research-1',
        taskId: task.taskId,
        assignmentSha256: /assignmentSha256: ([0-9a-f]{64})/.exec(request.task)![1]!,
        packets: [lying],
      }),
    }));
    await runtime.start();
    const rejected = await runDocumentResearch(task.ws, runtime, {
      taskId: task.taskId,
      fieldIds: [APN],
      dispatchPath: paths.dispatchPath,
      extractionPath: paths.extractionPath,
      ...(paths.ocrPath !== undefined ? { ocrPath: paths.ocrPath } : {}),
      retrievedOn: RETRIEVED_ON,
    });
    expect(rejected.status).toBe('rejected');
    expect(canonicalJson(readEvidenceStore(task.ws, task.taskId))).toBe(stateBefore);
    // And the verification record for the unchanged state is byte-identical.
    const again = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('contradicts'),
    });
    expect(again.repeated).toBe(true);
  });

  it('rejects typed mappings that disagree with the cited passage', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const zoningFact = fact(
      'fact-zone',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    store(task, [packet(task, ZONING, [zoningFact], [source])], [stored(zoningFact, ZONING)]);
    // Wrong kind for the catalog field: 'land_use.base_zoning_code' is text.
    const wrongKind = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
      mappings: [{ evidenceId: zoningFact.factId, value: { kind: 'number', value: 2 } }],
    });
    expect(subjectOf(wrongKind, ZONING).candidates[0]!.verdict).toBe('unsupported');
    // A text mapping the passage does not carry is refused too.
    const wrongValue = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
      mappings: [{ evidenceId: zoningFact.factId, value: { kind: 'text', value: 'R-4' } }],
    });
    expect(subjectOf(wrongValue, ZONING).candidates[0]!.verdict).toBe('unsupported');
  });
});

describe('claim verification regressions (PB-038)', () => {
  it('stays unverifiable (never crashes) when two packets propose for one field', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const factA = fact(
      'fact-a',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    const factB = fact(
      'fact-b',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    const packetA = packet(task, ZONING, [factA], [source]);
    const packetB = {
      ...packet(task, ZONING, [factB], [source]),
      packetId: 'packet-b-same-field',
      task: { ...canonicalTask(task, ZONING), taskId: 'doc-research-b-same-field' },
    };
    appendEvidence(task.ws, {
      taskId: task.taskId,
      assignments: [packetA.task, packetB.task],
      sources: [source],
      evidence: [factA, factB].map((entry) => ({
        evidenceId: entry.factId,
        subjectId: ZONING,
        fact: entry,
        confidence: 'medium' as const,
        confidenceRationale: 'Quoted; unverified proposal.',
        recordedAt: AT,
      })),
      packets: [packetA, packetB],
    });
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    const subject = subjectOf(run, ZONING);
    // Each candidate still verifies independently; the ambiguity between the
    // two proposals keeps the SUBJECT from being verified, and the record
    // stays schema-consistent instead of crashing the run.
    expect(subject.candidates.map((entry) => entry.verdict)).toEqual(['verified', 'verified']);
    expect(subject.checks.find((check) => check.checkId.endsWith('#single-proposal'))!.passed).toBe(
      false,
    );
    expect(subject.verdict).toBe('unverifiable');
    expect(() => parseRecord(run.record)).not.toThrow();
  });
});

describe('claim verification review regressions (PB-038)', () => {
  it('checks a fact stored under two evidence IDs once, not twice', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const zoningFact = fact(
      'fact-zone',
      source,
      NOTES_LINES[0]!,
      locatorOf(task, NOTES_ID, 'line', 1),
      'R-2',
    );
    // The PB-021 store legally accepts the same fact under two evidence IDs.
    appendEvidence(task.ws, {
      taskId: task.taskId,
      assignments: [canonicalTask(task, ZONING)],
      sources: [source],
      evidence: [
        {
          evidenceId: 'ev-1',
          subjectId: ZONING,
          fact: zoningFact,
          confidence: 'medium' as const,
          confidenceRationale: 'Quoted; unverified proposal.',
          recordedAt: AT,
        },
        {
          evidenceId: 'ev-2',
          subjectId: ZONING,
          fact: zoningFact,
          confidence: 'medium' as const,
          confidenceRationale: 'Quoted; unverified proposal.',
          recordedAt: AT,
        },
      ],
      packets: [packet(task, ZONING, [zoningFact], [source])],
    });
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    const subject = subjectOf(run, ZONING);
    expect(subject.candidates).toHaveLength(1);
    expect(subject.candidates[0]!.evidenceId).toBe('ev-1');
    expect(subject.candidates[0]!.verdict).toBe('verified');
    expect(subject.notes.join(' ')).toContain('under 2 evidence items');
    expect(() => parseRecord(run.record)).not.toThrow();
  });

  it('keeps distinct check IDs for distinct long fact IDs sharing a prefix', async () => {
    const task = buildTask();
    const paths = await process(task);
    const longA = `fact-${'a'.repeat(90)}-tail-one`;
    const longB = `fact-${'a'.repeat(90)}-tail-two`;
    const context = readTaskContext(task.ws, task.taskId);
    const state = readEvidenceStoreFromContext(context, task.taskId);
    const source = documentSource(task, NOTES_ID);
    const support: ClaimVerificationSupport = {
      request: context.request,
      manifest: context.manifest,
      state: {
        ...state,
        evidence: [
          {
            evidenceId: longA,
            subjectId: 'parcel.zoning_overlay',
            fact: fact(longA, source, NOTES_LINES[0]!, locatorOf(task, NOTES_ID, 'line', 1), 'R-2'),
            confidence: 'medium',
            confidenceRationale: 'Quoted; unverified proposal.',
            recordedAt: AT,
          },
          {
            evidenceId: longB,
            subjectId: 'parcel.zoning_overlay',
            fact: fact(longB, source, NOTES_LINES[0]!, locatorOf(task, NOTES_ID, 'line', 1), 'R-2'),
            confidence: 'medium',
            confidenceRationale: 'Quoted; unverified proposal.',
            recordedAt: AT,
          },
        ],
      },
      ...buildClaimVerificationSupport(context, task.taskId, paths.extractionPath, null),
    };
    const subject = verifySubjectClaims('parcel.zoning_overlay', support, {
      typedValueMappings: [],
      reviewer: reviewerAll('supports'),
    });
    const checkIds = subject.candidates.flatMap((entry) =>
      entry.checks.map((check) => check.checkId),
    );
    expect(new Set(checkIds).size).toBe(checkIds.length);
    expect(checkIds.every((id) => id.length <= 128)).toBe(true);
  });

  it('returns unverifiable (never throws) for a conflict citing unknown evidence', async () => {
    const task = buildTask();
    const paths = await process(task);
    const context = readTaskContext(task.ws, task.taskId);
    const state = readEvidenceStoreFromContext(context, task.taskId);
    const support: ClaimVerificationSupport = {
      request: context.request,
      manifest: context.manifest,
      state: {
        ...state,
        conflicts: [
          {
            conflictId: 'conflict-ghost',
            subjectId: ZONING,
            evidenceIds: ['ev-missing-1', 'ev-missing-2'],
            description: 'Cites evidence the store does not hold.',
            recordedAt: AT,
          },
        ],
      },
      ...buildClaimVerificationSupport(context, task.taskId, paths.extractionPath, null),
    };
    const subject = verifySubjectClaims(ZONING, support, {
      typedValueMappings: [],
      reviewer: reviewerAll('supports'),
    });
    expect(subject.conflicts[0]!.verdict).toBe('unverifiable');
    expect(subject.conflicts[0]!.checks[0]!.passed).toBe(false);
    expect(subject.verdict).toBe('unverifiable');
  });

  it('verifies an adopted reading of a quotation through its typed value', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const line = NOTES_LINES[0]!;
    // The stored fact is the whole quotation; the packet reads one span of it.
    const quotation = fact('fact-quote', source, line, locatorOf(task, NOTES_ID, 'line', 1), line);
    store(
      task,
      [packet(task, ZONING, [quotation], [source], { value: 'R-2' })],
      [stored(quotation, ZONING)],
    );
    const requests: { typedValue: unknown; proposedValue: string }[] = [];
    const reviewer: PassageSupportReviewer = {
      name: 'stub-reviewer',
      version: '1',
      reviewSupport: (request) => {
        requests.push({ typedValue: request.typedValue, proposedValue: request.proposedValue });
        return { outcome: 'supports', rationale: 'the line zones the parcel R-2.' };
      },
    };
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer,
      mappings: [{ evidenceId: 'fact-quote', value: { kind: 'text', value: 'R-2' } }],
    });
    const subject = subjectOf(run, ZONING);
    expect(requests).toEqual([{ typedValue: { kind: 'text', value: 'R-2' }, proposedValue: line }]);
    const anchor = subject.checks.find((check) => check.checkId.endsWith('value-anchor'));
    expect(anchor?.passed).toBe(true);
    expect(subject.verdict).toBe('verified');
  });

  it('still refuses a packet value that no proposed fact contains', async () => {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const line = NOTES_LINES[0]!;
    const quotation = fact('fact-quote', source, line, locatorOf(task, NOTES_ID, 'line', 1), line);
    store(
      task,
      [packet(task, ZONING, [quotation], [source], { value: 'R-4' })],
      [stored(quotation, ZONING)],
    );
    const run = verify(task, {
      extractionPath: paths.extractionPath,
      reviewer: reviewerAll('supports'),
    });
    const subject = subjectOf(run, ZONING);
    const anchor = subject.checks.find((check) => check.checkId.endsWith('value-anchor'));
    expect(anchor?.passed).toBe(false);
    expect(subject.verdict).toBe('unsupported');
  });
});

describe('a failed support review call (PB-051)', () => {
  /**
   * Four claims that all pass the deterministic checks and reach the
   * reviewer, in this order: fact-1, fact-2, fact-3 (zoning), then fact-4
   * (the APN). Subjects are verified in ID order and claims in evidence order.
   */
  async function fourClaims(): Promise<{ task: Task; extractionPath: string }> {
    const task = buildTask();
    const paths = await process(task);
    const source = documentSource(task, NOTES_ID);
    const line = (position: number): string => locatorOf(task, NOTES_ID, 'line', position);
    const first = fact('fact-1', source, NOTES_LINES[0]!, line(1), 'R-2');
    const second = fact('fact-2', source, NOTES_LINES[3]!, line(4), 'R-4');
    const third = fact('fact-3', source, NOTES_LINES[2]!, line(3), 'R-2');
    const apn = fact('fact-4', source, NOTES_LINES[0]!, line(1), '0123-456-789');
    const conflict: ConflictRecord = {
      conflictId: 'conflict-zoning',
      subjectId: ZONING,
      evidenceIds: ['fact-1', 'fact-2'],
      description: 'Two passages disagree on the zoning designation.',
      recordedAt: AT,
    };
    store(
      task,
      [
        packet(task, ZONING, [first, second, third], [source], {
          resolutionStatus: 'conflicting',
          conflicts: [conflict],
        }),
        packet(task, APN, [apn], [source]),
      ],
      [stored(first, ZONING), stored(second, ZONING), stored(third, ZONING), stored(apn, APN)],
    );
    return { task, extractionPath: paths.extractionPath };
  }

  const VERDICTS: Record<string, 'supports' | 'contradicts'> = {
    'R-2': 'supports',
    'R-4': 'contradicts',
    '0123-456-789': 'supports',
  };

  /** An error shaped the way the seam asks a reviewer to report a failed call. */
  const failedCall = (category: string, skipped = false): Error =>
    Object.assign(new Error('REVIEWER-ERROR-TEXT must never reach the record'), {
      supportReviewFailure: { category, skipped },
    });

  /** A stub that answers by value and fails on the calls it is told to. */
  function reviewerFailingOn(failures: Record<number, Error>): PassageSupportReviewer & {
    calls: string[];
  } {
    const calls: string[] = [];
    return {
      calls,
      name: 'stub-reviewer',
      version: '1',
      reviewSupport: (request) => {
        calls.push(request.proposedValue);
        const failure = failures[calls.length];
        if (failure !== undefined) throw failure;
        return {
          outcome: VERDICTS[request.proposedValue] ?? 'insufficient',
          rationale: `stub verdict for ${request.proposedValue}.`,
        };
      },
    };
  }

  /** The real Claude reviewer over a stub transport: `statuses[n]` answers call n+1. */
  function claudeReviewer(statuses: number[]): {
    reviewer: ClaudeSupportReviewer;
    budget: BudgetController;
    sent: string[];
  } {
    const sent: string[] = [];
    const budget = new BudgetController(defaultBudgetLimits());
    const reviewer = new ClaudeSupportReviewer({
      apiKey: 'test-only',
      config: { model: 'claude-sonnet-5-5' },
      budget,
      // A failed call is what these tests are about, so a transient status
      // is not retried here (claude-retry.test.ts covers the retry).
      retry: { maxRetries: 0 },
      transport: ({ body }) => {
        const request = JSON.parse(
          (JSON.parse(body) as { messages: { content: string }[] }).messages[0]!.content,
        ) as { proposedValue: string };
        sent.push(request.proposedValue);
        const status = statuses[sent.length - 1] ?? 200;
        if (status !== 200) return { status, text: '{"error":"PROVIDER-BODY-TEXT"}' };
        return {
          status,
          text: JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            stop_reason: 'end_turn',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  outcome: VERDICTS[request.proposedValue] ?? 'insufficient',
                  rationale: `stub verdict for ${request.proposedValue}.`,
                }),
              },
            ],
            usage: { input_tokens: 1000, output_tokens: 100 },
          }),
        };
      },
    });
    return { reviewer, budget, sent };
  }

  const candidatesOf = (run: ReturnType<typeof verify>) =>
    new Map(
      run.record.subjects.flatMap((subject) =>
        subject.candidates.map((entry) => [entry.factId, entry] as const),
      ),
    );
  const reviewNote = (candidate: { checks: { checkId: string; note?: string | undefined }[] }) =>
    candidate.checks.find((check) => check.checkId.endsWith('#review'))?.note ?? '';

  it('leaves the one claim unverifiable, reviews the rest, and still writes the record', async () => {
    const { task, extractionPath } = await fourClaims();
    const reviewer = reviewerFailingOn({ 3: failedCall('rate-limited') });
    const run = verify(task, { extractionPath, reviewer });

    // Every claim was sent for review, the failed one included.
    expect(reviewer.calls).toEqual(['R-2', 'R-4', 'R-2', '0123-456-789']);
    const candidates = candidatesOf(run);
    expect(candidates.get('fact-1')!.verdict).toBe('verified');
    expect(candidates.get('fact-2')!.verdict).toBe('contradicted');
    expect(candidates.get('fact-4')!.verdict).toBe('verified');
    expect(subjectOf(run, APN).verdict).toBe('verified');

    // The failed review is not a verdict on the evidence.
    const failed = candidates.get('fact-3')!;
    expect(failed.verdict).toBe('unverifiable');
    expect(reviewNote(failed)).toBe(
      'the support review call failed (rate-limited) and returned no verdict; the passage was not judged, so the claim is unverifiable',
    );
    expect(failed.checks.find((check) => check.checkId.endsWith('#review'))!.passed).toBe(false);

    // The record is on disk, valid, and says how many reviews failed and why.
    expect(existsSync(run.recordPath)).toBe(true);
    const onDisk = readFileSync(run.recordPath, 'utf8');
    const reread = parseRecord(JSON.parse(onDisk));
    expect(reread.limitations).toContain(
      '1 support review call failed without a verdict (rate-limited: 1). Each affected claim is unverifiable: a failed or skipped review is not a judgment of its passage.',
    );
    expect(run.reviewFailures).toEqual([{ category: 'rate-limited', skipped: false, count: 1 }]);
    // Only the category crossed the seam; the error's own text did not.
    expect(onDisk).not.toContain('REVIEWER-ERROR-TEXT');
  });

  it('does the same under the Claude reviewer when the third call gets HTTP 529', async () => {
    const { task, extractionPath } = await fourClaims();
    const { reviewer, budget, sent } = claudeReviewer([200, 200, 529, 200]);
    const run = verify(task, { extractionPath, reviewer });

    expect(sent).toHaveLength(4);
    const candidates = candidatesOf(run);
    expect([...candidates.values()].map((entry) => [entry.factId, entry.verdict])).toEqual([
      ['fact-1', 'verified'],
      ['fact-2', 'contradicted'],
      ['fact-3', 'unverifiable'],
      ['fact-4', 'verified'],
    ]);
    expect(reviewNote(candidates.get('fact-3')!)).toContain(
      'the support review call failed (provider-unavailable)',
    );
    expect(existsSync(run.recordPath)).toBe(true);
    expect(run.record.reviewer).toEqual({ name: reviewer.name, version: reviewer.version });
    expect(run.record.limitations.join('\n')).toContain(
      '1 support review call failed without a verdict (provider-unavailable: 1)',
    );
    expect(readFileSync(run.recordPath, 'utf8')).not.toContain('PROVIDER-BODY-TEXT');

    // The shared controller holds all four calls: three measured, and the
    // failed one at its reservation.
    const measured = (3 * (1000 * 2 + 100 * 10)) / 1_000_000;
    const total = budget.snapshot().estimatedCostUsd;
    expect(total).toBeGreaterThan(measured);
    expect(total).toBeCloseTo(reviewer.spending.estimatedCostUsd, 6);
  });

  it('sends no further review calls after a rejected credential, and says which claims were skipped', async () => {
    const { task, extractionPath } = await fourClaims();
    const { reviewer, budget, sent } = claudeReviewer([200, 401]);
    const run = verify(task, { extractionPath, reviewer });

    // Two requests went out; the two remaining claims were never sent.
    expect(sent).toEqual(['R-2', 'R-4']);
    expect(reviewer.spending.requests).toBe(2);
    const candidates = candidatesOf(run);
    expect(candidates.get('fact-1')!.verdict).toBe('verified');
    expect(candidates.get('fact-2')!.verdict).toBe('unverifiable');
    expect(reviewNote(candidates.get('fact-2')!)).toContain(
      'the support review call failed (credential-rejected)',
    );
    for (const factId of ['fact-3', 'fact-4']) {
      expect(candidates.get(factId)!.verdict).toBe('unverifiable');
      expect(reviewNote(candidates.get(factId)!)).toBe(
        'support review was not attempted: review calls stopped after an earlier failure (credential-rejected); the passage was not judged, so the claim is unverifiable',
      );
    }
    expect(run.record.limitations).toContain(
      '1 support review call failed without a verdict (credential-rejected: 1); 2 claims were not sent for review because review calls stopped after an earlier failure (credential-rejected: 2). Each affected claim is unverifiable: a failed or skipped review is not a judgment of its passage.',
    );
    expect(run.reviewFailures).toEqual([
      { category: 'credential-rejected', skipped: false, count: 1 },
      { category: 'credential-rejected', skipped: true, count: 2 },
    ]);
    // The skipped claims cost nothing: one measured call plus one reservation.
    expect(budget.snapshot().estimatedCostUsd).toBeCloseTo(reviewer.spending.estimatedCostUsd, 6);
    expect(existsSync(run.recordPath)).toBe(true);
  });

  it('never turns a failed review into verified, unsupported, or contradicted', async () => {
    const { task, extractionPath } = await fourClaims();
    const reviewer = reviewerFailingOn({
      1: failedCall('timeout'),
      2: failedCall('reply-truncated'),
      3: failedCall('verdict-invalid'),
      4: failedCall('provider-unavailable'),
    });
    const run = verify(task, { extractionPath, reviewer });
    for (const candidate of candidatesOf(run).values()) {
      expect(candidate.verdict).toBe('unverifiable');
    }
    expect(run.record.counts).toMatchObject({
      verified: 0,
      unsupported: 0,
      contradicted: 0,
      unverifiable: 2,
    });
    expect(run.record.limitations.join('\n')).toContain(
      '4 support review calls failed without a verdict (provider-unavailable: 1, reply-truncated: 1, timeout: 1, verdict-invalid: 1)',
    );
  });

  it('still fails the run on a reviewer error that is not a declared review failure', async () => {
    const { task, extractionPath } = await fourClaims();
    const offline = reviewerFailingOn({ 2: new Error('reviewer offline') });
    expect(() => verify(task, { extractionPath, reviewer: offline })).toThrow('reviewer offline');
    // A category that is not a fixed slug is refused, not written into a record.
    const freeText = reviewerFailingOn({ 1: failedCall('Bad header value: sk-ant-dummy') });
    expect(() => verify(task, { extractionPath, reviewer: freeText })).toThrow(
      'REVIEWER-ERROR-TEXT',
    );
    // Neither run published a record.
    const verificationDir = join(task.ws, 'verification');
    const published = existsSync(verificationDir)
      ? readdirSync(verificationDir).filter((name) => name.startsWith('claim-'))
      : [];
    expect(published).toEqual([]);
  });

  it('adds nothing to the record when every review succeeds', async () => {
    const { task, extractionPath } = await fourClaims();
    const run = verify(task, { extractionPath, reviewer: reviewerFailingOn({}) });
    expect(run.reviewFailures).toEqual([]);
    expect(run.record.limitations).toEqual([
      'Source retrieval and authority validation outside the saved manifest belong to PB-039; claims citing such sources are unverifiable here.',
    ]);
  });
});
