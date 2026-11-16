/**
 * PB-042 tests: the verified-release gates, credential-free throughout.
 *
 * The fixture chain reuses every completed stage exactly as production
 * would: PB-010 workspace -> PB-022 dispatch -> PB-020 extraction ->
 * explicit PB-021 appendEvidence -> PB-038 verifyTaskClaims (injected
 * deterministic support reviewer) -> decideFindings -> prepareEvidenceOutput
 * -> PB-011 coverage -> releaseVerifiedResponse. The PB-041 review boundary
 * is an explicitly injected fixture reader whose seeded verdicts never ship
 * as a production default: the production path (no reader) must always stop
 * honestly at the review gate.
 *
 * The suites are kept distinct on purpose:
 *   - release context and eligibility   (workspace, PB-040 completion, scope)
 *   - contract and invariant gates      (PB-019 + PB-042 invariants)
 *   - claim verification gate           (PB-038 verdicts)
 *   - review gate                       (the provisional PB-041 boundary)
 * Whether any seeded audit or legal verdict is SUBSTANTIVELY correct is
 * PB-041's job and is never asserted here.
 *
 * Note on attempted/remaining overlap and duplicates: the persisted coverage
 * makes those states structurally unreachable through the release flow (one
 * final record per requested field, in request order), so the reachable
 * violations are tested here — a duplicated coverage record fails the
 * context gate, and PB-040's completion check rejects non-terminal records.
 * The list-level rules themselves are pinned by PB-005's validateOutput
 * tests and re-checked by the response-invariants gate.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  artifactHash,
  canonicalJson,
  publishArtifact,
  readTaskContext,
} from '../../src/orchestration/task-artifacts.js';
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
import { ResearchPacket, type ResearchTask } from '../../src/schemas/research-packet.js';
import { Finding } from '../../src/schemas/finding.js';
import type { ClaimVerdict } from '../../src/schemas/verification.js';
import type { OutputSource } from '../../src/schemas/output.js';
import {
  initializeFieldCoverage,
  readFieldCoverage,
  saveFieldCoverage,
} from '../../src/orchestration/field-coverage.js';
import {
  releaseVerifiedResponse,
  type ReviewBundleReader,
  type VerifiedReleaseOutcome,
} from '../../src/orchestration/verified-release.js';
import {
  releaseReviewBundleId,
  type ReleaseReviewBundle,
} from '../../src/schemas/release-review.js';
import { readResearchResult } from '../../src/output/research-result.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb042-');
const newRoot = roots.newRoot;
afterEach(roots.cleanupRoots);

const AT = '2026-11-08T00:00:00.000Z';
const RETRIEVED_ON = '2026-11-08';
const VERIFIED_ON = '2026-11-08';
const JURISDICTIONS = ['City of Example', 'Example County', 'CA'];
const NOTES_ID = 'zoning-notes';
const NOTES_LINES = [
  'Parcel 0123-456-789 is recorded with the county as APN 0123-456-789.',
  'The situs address is 100 North Main Street, Example, CA 90000.',
  'The parcel covers 0.25 acres.',
  'The site requires 2 parking spaces per unit.',
  'The county caps the parcel at 0.5 acres by arithmetic derivation.',
];
const APN = 'parcel.apn';
const SITUS = 'parcel.situs_address';
const ACRES = 'parcel.gross_acres';
const PARKING = 'standards.parking';
const REQUESTED = [APN, SITUS, ACRES, PARKING];
const SUMMARY = 'Fixture release: every requested field honestly attempted or remaining.';

interface Task {
  taskId: string;
  ws: string;
  bundle: string;
  root: string;
}

function buildTask(taskId: string, requestedFieldIds: string[] = REQUESTED): Task {
  const bundle = newRoot();
  const root = newRoot();
  writeFileSync(join(bundle, 'notes.md'), NOTES_LINES.join('\n'), 'utf8');
  const documents = [{ id: NOTES_ID, name: 'zoning notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const request = {
    version: 1,
    taskId,
    objective: 'PB-042 release gate test task',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: {},
    requestedFieldIds,
    existingFindings: [],
    documents,
  };
  const ws = initializeStakeholderWorkspace(request, built.manifest, root);
  if (!ws.ok) throw new Error(`workspace init failed: ${JSON.stringify(ws)}`);
  return { taskId, ws: ws.workspacePath, bundle, root };
}

/** PB-022 -> PB-020 for the one text document (no OCR in this fixture). */
async function process(task: Task): Promise<string> {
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
  jurisdictions: JURISDICTIONS,
  assignedRole: 'document-researcher',
  createdAt: AT,
});

function fact(
  factId: string,
  source: SourceRecord,
  line: number,
  value: string,
  overrides: Partial<ProposedFact> = {},
): ProposedFact {
  return {
    factId,
    value,
    supportingPassage: NOTES_LINES[line - 1]!,
    supportingLocator: locatorOf(task0, line),
    sourceId: source.sourceId,
    claimType: 'document-extract',
    derivation: 'direct-source-quotation',
    ...overrides,
  };
}

// The locator builder needs a task; the fixture facts are built per task via
// this module-level holder set by eligibleTask (single-task-per-test style).
let task0: Task;

function packetFor(
  task: Task,
  fieldId: string,
  facts: ProposedFact[],
  source: SourceRecord,
): ResearchPacket {
  return ResearchPacket.parse({
    packetVersion: 1,
    packetId: documentResearchPacketId(task.taskId, fieldId),
    task: canonicalTask(task, fieldId),
    catalogRowId: fieldId,
    resolutionStatus: 'evidenced',
    value: facts[0]?.value,
    proposedFacts: facts,
    sources: [source],
    supportingPassages: facts.map((entry) => ({
      factId: entry.factId,
      sourceId: entry.sourceId,
      passage: entry.supportingPassage,
      locator: entry.supportingLocator,
    })),
    conflicts: [],
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: AT,
  });
}

const reviewerAll: PassageSupportReviewer = {
  name: 'fixture-relevance-reviewer',
  version: '1',
  reviewSupport({ fieldId, passage, proposedValue }) {
    const tokens: Record<string, string> = {
      [APN]: 'APN',
      [SITUS]: 'address',
      [ACRES]: 'acres',
      [PARKING]: 'parking',
    };
    const spoken = passage.includes(tokens[fieldId] ?? '\u0000-no-token-');
    if (!spoken || !passage.includes(proposedValue)) {
      return {
        outcome: 'insufficient',
        rationale: `the passage never speaks to ${fieldId} or does not carry the value.`,
      };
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

interface EligibleTask extends Task {
  extractionPath: string;
  prepared: Record<string, unknown>;
  verificationPath: string;
  verificationId: string;
}

interface EligibleOptions {
  /** Requested fields; defaults to the four-field fixture scope. */
  requested?: string[];
  /** The subset of requested fields that actually gets stored evidence. */
  stored?: string[];
}

const FIELD_FACTS: Record<string, { factId: string; line: number; value: string }> = {
  [APN]: { factId: 'f-apn', line: 1, value: '0123-456-789' },
  [SITUS]: { factId: 'f-situs', line: 2, value: '100 North Main Street, Example, CA 90000' },
  [ACRES]: { factId: 'f-acres', line: 3, value: '0.25' },
  [PARKING]: { factId: 'f-parking', line: 4, value: '2 parking spaces per unit' },
};

/**
 * The fully eligible fixture: evidenced fields, all PB-038-verified, coverage
 * complete, prepared through the established evidence path. Fields that are
 * requested but not stored are supported so tests can build scope ghosts.
 */
async function eligibleTask(
  taskId = 'pb042-release-task',
  options: EligibleOptions = {},
): Promise<EligibleTask> {
  const requested = options.requested ?? REQUESTED;
  const stored = options.stored ?? requested;
  const task = buildTask(taskId, requested);
  task0 = task;
  const extractionPath = await process(task);
  const source = documentSource(task);
  const packets = stored.map((fieldId) => {
    const spec = FIELD_FACTS[fieldId];
    if (spec === undefined) throw new Error(`no fixture fact for ${fieldId}`);
    const proposed =
      fieldId === ACRES
        ? fact(spec.factId, source, spec.line, spec.value, {
            normalizedValue: { numeric: 0.25, unit: 'acres' },
          })
        : fact(spec.factId, source, spec.line, spec.value);
    return packetFor(task, fieldId, [proposed], source);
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
  expect(verified.record.counts.verified).toBe(stored.length);

  const state = readEvidenceStore(task.ws, task.taskId);
  const { decisions } = decideFindings(state, requested);
  expect(decisions).toHaveLength(stored.length);
  const evidencePrepared = prepareEvidenceOutput(task.ws, task.taskId, {
    patchId: 'patch-fixture',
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
      stored.includes(record.fieldId)
        ? {
            ...record,
            state: 'completed' as const,
            findingStatus: 'evidenced' as const,
          }
        : record,
    ),
  });
  return {
    ...task,
    extractionPath,
    prepared,
    verificationPath: verified.recordRelativePath,
    verificationId: verified.record.verificationId,
  };
}

interface LimitationTask {
  task: Task;
  prepared: Record<string, unknown>;
  verificationPath: string;
  /** PB-038's verdict for the limitation field's subject. */
  parkingVerdict: ClaimVerdict;
}

/**
 * The limitation fixture: three evidenced verified fields plus a
 * requires-document parking packet whose `inputLimitations` decide whether
 * PB-038's status-form check holds (an honest limitation) or fails
 * (an unsupported record).
 */
async function limitationTask(
  taskId: string,
  parkingLimitations: { inputLimitations: string[] },
): Promise<LimitationTask> {
  const task = buildTask(taskId);
  task0 = task;
  const extractionPath = await process(task);
  const source = documentSource(task);
  const packets = [
    packetFor(task, APN, [fact('f-apn', source, 1, '0123-456-789')], source),
    packetFor(
      task,
      SITUS,
      [fact('f-situs', source, 2, '100 North Main Street, Example, CA 90000')],
      source,
    ),
    packetFor(
      task,
      ACRES,
      [fact('f-acres', source, 3, '0.25', { normalizedValue: { numeric: 0.25, unit: 'acres' } })],
      source,
    ),
    ResearchPacket.parse({
      packetVersion: 1,
      packetId: documentResearchPacketId(task.taskId, PARKING),
      task: canonicalTask(task, PARKING),
      catalogRowId: PARKING,
      resolutionStatus: 'requires-document',
      proposedFacts: [],
      sources: [],
      supportingPassages: [],
      conflicts: [],
      openQuestions: [
        {
          questionId: 'q-parking',
          subjectId: PARKING,
          question: 'What is the required parking ratio?',
          blocker: 'The parking study is not among the supplied documents.',
          requestedDocuments: ['parking study'],
          raisedAt: AT,
        },
      ],
      limitations: parkingLimitations,
      usage: { toolCalls: 0, elapsedMs: 0 },
      producedAt: AT,
    }),
  ];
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
  expect(verified.record.counts.verified).toBe(3);
  const parkingSubject = verified.record.subjects.find((s) => s.subjectId === PARKING);
  const parkingVerdict = parkingSubject?.verdict as ClaimVerdict;
  const parkingPacketId = packets[3]!.packetId;
  const state = readEvidenceStore(task.ws, task.taskId);
  const parkingDecision = {
    finding: Finding.parse({
      fieldId: PARKING,
      status: 'requires-document',
      sourceIds: [],
      inputFactIds: [],
      candidates: [],
      documentTypes: ['parking study'],
      reason: 'A parking study would answer the ratio.',
    }),
    evidenceIds: [],
    packetIds: [parkingPacketId],
    valueMappings: [],
    rationale: 'Explicit limitation from the packet.',
  };
  const { decisions } = decideFindings(state, REQUESTED);
  const evidencePrepared = prepareEvidenceOutput(task.ws, task.taskId, {
    patchId: 'patch-fixture',
    decisions: [...decisions, parkingDecision],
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
    records: coverage.records.map((record) => ({
      ...record,
      state: 'completed' as const,
      findingStatus:
        record.fieldId === PARKING ? ('requires-document' as const) : ('evidenced' as const),
    })),
  });
  return {
    task,
    prepared,
    verificationPath: verified.recordRelativePath,
    parkingVerdict,
  };
}

// ─── The injected PB-041 fixture boundary ────────────────────────────────────

const FIXTURE_AUDIT_BYTES = JSON.stringify({
  note: 'fixture audit artifact bytes; PB-042 never interprets audit content',
});
/** Distinct honest bytes per reviewer, so the two review references differ. */
const fixtureReviewBytes = (reviewer: string): string =>
  JSON.stringify({
    note: 'fixture review artifact bytes; PB-042 never interprets review content',
    reviewer,
  });

interface ReviewSeed {
  unavailable?: string;
  throwWith?: string;
  /** Return a bundle that violates the contract (schema must catch it). */
  malformed?: boolean;
  /** Publish an artifact whose bytes do not hash to its recorded sha256. */
  tamperArtifact?: boolean;
  /** Post-build mutation; bundleId recomputed so only release bindings break. */
  rebind?: (bundle: ReleaseReviewBundle, query: ReleaseQueryShape) => void;
  evidenceVerifierVerdict?: 'pass' | 'redo' | 'escalate';
  legalJudgeVerdict?: 'pass' | 'redo' | 'escalate';
  legalJudgeBudgetLimited?: boolean;
  correctionLoop?: 'complete' | 'open' | 'budget-limited' | 'not-required';
}

interface ReleaseQueryShape {
  taskId: string;
  requestSha256: string;
  evidenceStateSha256: string;
  verificationId: string;
  verificationSha256: string;
  candidateOutputSha256: string | null;
}

/**
 * The ONLY place a seeded PB-041 verdict exists: a test-injected reader.
 * Nothing in src/ imports or defaults to this.
 */
function seededReviewReader(root: string, seed: ReviewSeed = {}): ReviewBundleReader {
  return {
    loadReviewBundle(query) {
      if (seed.unavailable !== undefined) {
        return { kind: 'unavailable', reason: seed.unavailable };
      }
      if (seed.throwWith !== undefined) throw new Error(seed.throwWith);
      const auditHash = artifactHash(FIXTURE_AUDIT_BYTES);
      const evBytes = fixtureReviewBytes('evidence-verifier');
      const ljBytes = fixtureReviewBytes('legal-judge');
      const evHash = artifactHash(evBytes);
      const ljHash = artifactHash(ljBytes);
      const auditPath = `audit/audit-${auditHash}.json`;
      const evPath = `audit/review-${evHash}.json`;
      const ljPath = `audit/review-${ljHash}.json`;
      mkdirSync(join(root, 'audit'), { recursive: true });
      publishArtifact(root, auditPath, FIXTURE_AUDIT_BYTES);
      publishArtifact(root, evPath, evBytes);
      // The tamper case: the artifact at ljPath carries bytes that do not
      // hash to the path-embedded/recorded sha256, so only the release-time
      // content check can catch it.
      publishArtifact(root, ljPath, seed.tamperArtifact === true ? `tampered:${ljBytes}` : ljBytes);
      const evVerdict = seed.evidenceVerifierVerdict ?? ('pass' as const);
      const ljVerdict = seed.legalJudgeVerdict ?? ('pass' as const);
      const escalated = evVerdict === 'escalate' || ljVerdict === 'escalate';
      const bundle = {
        formatVersion: 'release-review-bundle-1' as const,
        bundleId: 'filled-below',
        taskId: query.taskId,
        requestSha256: query.requestSha256,
        evidenceStateSha256: query.evidenceStateSha256,
        verificationId: query.verificationId,
        verification: {
          path: `verification/claim-${query.verificationSha256}.json`,
          sha256: query.verificationSha256,
        },
        ...(query.candidateOutputSha256 !== null
          ? { candidateOutputSha256: query.candidateOutputSha256 }
          : {}),
        evidenceVerifier: {
          reviewerKind: 'evidence-verifier' as const,
          reviewer: { name: 'fixture-evidence-verifier', version: '1' },
          verdict: evVerdict,
          budgetLimited: false,
          review: { path: evPath, sha256: evHash },
          audit: { path: auditPath, sha256: auditHash },
          rationale: 'fixture verdict; substantive review is a PB-041 concern',
        },
        legalJudge: {
          reviewerKind: 'legal-judge' as const,
          reviewer: { name: 'fixture-legal-judge', version: '1' },
          verdict: ljVerdict,
          budgetLimited: seed.legalJudgeBudgetLimited ?? false,
          review: { path: ljPath, sha256: ljHash },
          audit: { path: auditPath, sha256: auditHash },
          rationale: 'fixture verdict; substantive review is a PB-041 concern',
        },
        correctionLoop: seed.correctionLoop ?? ('not-required' as const),
        limitations: [],
        escalation: {
          pending: escalated,
          ...(escalated ? { detail: 'fixture escalation; a reviewer escalated' } : {}),
        },
      };
      if (seed.malformed === true) {
        const hole = bundle as Record<string, unknown>;
        delete hole.legalJudge;
        return { kind: 'available', bundle: hole };
      }
      const typed = bundle as ReleaseReviewBundle;
      if (seed.rebind !== undefined) seed.rebind(typed, query);
      typed.bundleId = releaseReviewBundleId(typed);
      return { kind: 'available', bundle: typed };
    },
  };
}

const release = (task: EligibleTask, reviewReader?: ReviewBundleReader): VerifiedReleaseOutcome =>
  releaseVerifiedResponse(task.ws, {
    taskId: task.taskId,
    prepared: task.prepared,
    verificationPath: task.verificationPath,
    ...(reviewReader !== undefined ? { reviewReader } : {}),
  });

/** The fixture's single prepared patch, for building one-rule mutations. */
function firstPatchOf(prepared: Record<string, unknown>): Record<string, unknown> {
  const patches = prepared.dossierPatches as Array<Record<string, unknown>>;
  const patch = patches[0];
  if (patch === undefined) throw new Error('fixture has no prepared patch');
  return patch;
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

// ─── Release context and eligibility ─────────────────────────────────────────

describe('verified release: context and eligibility gates (PB-042)', () => {
  it('rejects a task that does not match the saved workspace', async () => {
    const task = await eligibleTask();
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: 'another-task-entirely',
      prepared: task.prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('workspace-context');
    // The scaffold creates output/ empty; nothing may have been published.
    expect(readdirSync(join(task.ws, 'output'))).toEqual([]);
  });

  it('rejects non-terminal coverage instead of redefining completion (PB-040)', async () => {
    const task = await eligibleTask();
    const coverage = readFieldCoverage(task.ws);
    // A coverage file with a pending record is well-formed but not final;
    // written directly because saveFieldCoverage refuses to reopen finals.
    writeFileSync(
      join(task.ws, 'coverage', 'field-coverage.json'),
      `${JSON.stringify(
        {
          ...coverage,
          records: coverage.records.map((record) =>
            record.fieldId === PARKING
              ? {
                  fieldId: record.fieldId,
                  domain: record.domain,
                  valueKind: record.valueKind,
                  state: 'pending',
                }
              : record,
          ),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const outcome = release(task);
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('release-eligibility');
    expect(outcome.code).toBe('coverage-incomplete');
    expect(outcome.issues.join(' ')).toContain(PARKING);
    expect(readdirSync(join(task.ws, 'output'))).toEqual([]);
  });

  it('rejects an unrequested finding before PB-019 is called', async () => {
    const task = await eligibleTask();
    const patches = (task.prepared.dossierPatches as unknown[]) ?? [];
    const unrequested = Finding.parse({
      fieldId: 'land_use.base_zoning_code',
      status: 'evidenced',
      value: { kind: 'text', value: 'R-2' },
      sourceIds: ['source-ghost'],
      inputFactIds: [],
      candidates: [],
      documentTypes: [],
    });
    const prepared = {
      ...task.prepared,
      dossierPatches: [
        ...patches,
        {
          id: 'patch-unrequested',
          facts: [unrequested],
          sources: [],
          controls: [],
          authoritySearches: [],
        },
      ],
    };
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('release-eligibility');
    expect(outcome.issues.join(' ')).toContain('unrequested');
  });

  it('rejects an internally inconsistent coverage file (duplicate records)', async () => {
    const task = await eligibleTask();
    const coverage = readFieldCoverage(task.ws);
    const duplicated = {
      ...coverage,
      records: [coverage.records[0]!, coverage.records[0]!, ...coverage.records.slice(1)],
    };
    writeFileSync(
      join(task.ws, 'coverage', 'field-coverage.json'),
      `${JSON.stringify(duplicated, null, 2)}\n`,
      'utf8',
    );
    const outcome = release(task);
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('workspace-context');
    expect(outcome.code).toBe('context-invalid');
  });
});

// ─── Contract and invariant gates ────────────────────────────────────────────

describe('verified release: contract and invariant gates (PB-042)', () => {
  it('rejects a finding whose value kind disagrees with the catalog', async () => {
    const task = await eligibleTask();
    const source = documentSource(task);
    const patch = firstPatchOf(task.prepared);
    const prepared = {
      ...task.prepared,
      dossierPatches: [
        {
          ...patch,
          facts: [
            ...((patch.facts as unknown[]) ?? []).slice(0, 3),
            Finding.parse({
              fieldId: APN,
              status: 'evidenced',
              value: { kind: 'number', value: 12345 },
              sourceIds: [source.sourceId],
              inputFactIds: [],
              candidates: [],
              documentTypes: [],
            }),
          ],
        },
      ],
    };
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('contract-validation');
    expect(outcome.issues.join(' ')).toMatch(/number.*text|text.*number|valueKind|catalog expects/);
  });

  it('rejects a dangling source citation', async () => {
    const task = await eligibleTask();
    const patch = firstPatchOf(task.prepared);
    const facts = ((patch.facts as Array<Record<string, unknown>>) ?? []).map((entry, index) =>
      index === 0 ? { ...entry, sourceIds: ['source-never-cited-anywhere'] } : entry,
    );
    const prepared = { ...task.prepared, dossierPatches: [{ ...patch, facts }] };
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('contract-validation');
    expect(outcome.issues.join(' ')).toContain('source-never-cited-anywhere');
  });

  it('rejects a completed coverage field whose finding is missing', async () => {
    const task = await eligibleTask();
    const patch = firstPatchOf(task.prepared);
    const facts = ((patch.facts as unknown[]) ?? []).slice(0, 3);
    const prepared = { ...task.prepared, dossierPatches: [{ ...patch, facts }] };
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('contract-validation');
    expect(outcome.message).toContain('coverage/finding mismatch');
  });

  it('rejects a patch source with no stored export record', async () => {
    const task = await eligibleTask();
    const source = documentSource(task);
    const patch = firstPatchOf(task.prepared);
    const prepared = {
      ...task.prepared,
      dossierPatches: [
        {
          ...patch,
          sources: [
            ...((patch.sources as unknown[]) ?? []),
            { ...exportMetadataFor(source), id: 'source-no-export-record', title: 'ghost' },
          ],
        },
      ],
    };
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('response-invariants');
    expect(outcome.issues.join(' ')).toContain('source-no-export-record');
  });

  it('rejects a value claim promoted from a field with no stored evidence', async () => {
    const ghost = 'land_use.base_zoning_code';
    const task = await eligibleTask('pb042-no-evidence-task', {
      requested: [...REQUESTED, ghost],
      stored: REQUESTED,
    });
    task0 = task;
    const source = documentSource(task);
    // Coverage claims completion, but the store holds no evidence for it.
    const coverage = readFieldCoverage(task.ws);
    saveFieldCoverage(task.ws, {
      ...coverage,
      records: coverage.records.map((record) =>
        record.fieldId === ghost
          ? { ...record, state: 'completed' as const, findingStatus: 'evidenced' as const }
          : record,
      ),
    });
    const { decisions } = decideFindings(readEvidenceStore(task.ws, task.taskId), [
      ...REQUESTED,
      ghost,
    ]);
    const evidencePrepared = prepareEvidenceOutput(task.ws, task.taskId, {
      patchId: 'patch-fixture',
      decisions,
    });
    const prepared = {
      taskId: task.taskId,
      summary: SUMMARY,
      dossierPatches: [
        ...evidencePrepared.dossierPatches,
        {
          id: 'patch-ghost',
          facts: [
            Finding.parse({
              fieldId: ghost,
              status: 'evidenced',
              value: { kind: 'text', value: 'R-2' },
              sourceIds: [source.sourceId],
              inputFactIds: [],
              candidates: [],
              documentTypes: [],
            }),
          ],
          sources: [exportMetadataFor(source)],
          controls: [],
          authoritySearches: [],
        },
      ],
      supportingPaths: evidencePrepared.supportingPaths,
    };
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('response-invariants');
    expect(outcome.issues.join(' ')).toContain('no stored evidence');
    expect(existsSync(join(task.ws, 'output', 'research-result-anything.json'))).toBe(false);
  });

  it.each([
    ['derived method prose', 'derived' as const],
    ['conflicting candidate value', 'conflicting' as const],
  ])('rejects a %s that leaks the workspace root', async (_label, status) => {
    // Regression: the leak scan once covered only summary, source metadata,
    // top-level values, and status prose — not a derived finding's required
    // method text or a conflicting candidate's value.
    const ghost = 'land_use.base_zoning_code';
    const task = await eligibleTask(`pb042-leak-${status}-task`, {
      requested: [...REQUESTED, ghost],
      stored: REQUESTED,
    });
    task0 = task;
    const source = documentSource(task);
    const coverage = readFieldCoverage(task.ws);
    saveFieldCoverage(task.ws, {
      ...coverage,
      records: coverage.records.map((record) =>
        record.fieldId === ghost
          ? { ...record, state: 'completed' as const, findingStatus: status }
          : record,
      ),
    });
    const { decisions } = decideFindings(readEvidenceStore(task.ws, task.taskId), [
      ...REQUESTED,
      ghost,
    ]);
    const evidencePrepared = prepareEvidenceOutput(task.ws, task.taskId, {
      patchId: 'patch-fixture',
      decisions,
    });
    const leaked =
      status === 'derived'
        ? Finding.parse({
            fieldId: ghost,
            status: 'derived',
            value: { kind: 'text', value: 'R-2' },
            sourceIds: [source.sourceId],
            inputFactIds: [SITUS],
            candidates: [],
            documentTypes: [],
            method: `Derived from evidence rows under ${task.ws}.`,
          })
        : Finding.parse({
            fieldId: ghost,
            status: 'conflicting',
            sourceIds: [source.sourceId],
            inputFactIds: [],
            candidates: [
              { value: { kind: 'text', value: 'R-2' }, sourceIds: [source.sourceId] },
              {
                value: { kind: 'text', value: `see ${task.ws} for rows` },
                sourceIds: [source.sourceId],
              },
            ],
            documentTypes: [],
          });
    const prepared = {
      taskId: task.taskId,
      summary: SUMMARY,
      dossierPatches: [
        ...evidencePrepared.dossierPatches,
        {
          id: 'patch-leak',
          facts: [leaked],
          sources: [exportMetadataFor(source)],
          controls: [],
          authoritySearches: [],
        },
      ],
      supportingPaths: evidencePrepared.supportingPaths,
    };
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('response-invariants');
    expect(outcome.issues.join(' ')).toContain('workspace root path');
  });

  it.each([
    // Absolute and traversal shapes fail PB-019's own path contract first.
    ['absolute path', '/etc/prebreak-escape.json', 'contract-validation'],
    ['traversal path', 'evidence/../escape.json', 'contract-validation'],
    // Task-scoped shapes parse, then fail the PB-042 invariants.
    [
      'internal audit artifact',
      'audit/audit-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json',
      'response-invariants',
    ],
    [
      'internal verification artifact',
      'verification/claim-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json',
      'response-invariants',
    ],
    [
      'missing artifact',
      'research/extractions/extraction-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.json',
      'response-invariants',
    ],
  ])('rejects an unsafe supporting path: %s', async (_label, path, expectedGate) => {
    const task = await eligibleTask();
    const prepared = {
      ...task.prepared,
      supportingPaths: [...((task.prepared.supportingPaths as string[]) ?? []), path],
    };
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe(expectedGate);
    if (expectedGate === 'contract-validation') {
      // PB-019's path contract names the rule, not the offending value.
      expect(outcome.message).toMatch(/relative input-bundle path/);
    } else {
      expect(outcome.issues.join(' ')).toContain(path);
    }
  });

  it('rejects a summary that leaks the workspace root path', async () => {
    const task = await eligibleTask();
    const prepared = { ...task.prepared, summary: `Leaked: ${task.ws}` };
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: task.verificationPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('response-invariants');
    expect(outcome.issues.join(' ')).toContain('workspace root path');
  });
});

// ─── Claim verification gate ─────────────────────────────────────────────────

describe('verified release: claim verification gate (PB-042 x PB-038)', () => {
  it('fails a stale verification record closed: evidence changed after verification', async () => {
    const task = await eligibleTask();
    task0 = task;
    const source = documentSource(task);
    appendEvidence(task.ws, {
      taskId: task.taskId,
      sources: [source],
      facts: [
        fact('f-acres-weak', source, 3, '0.25', {
          normalizedValue: { numeric: 0.25, unit: 'acres' },
        }),
      ],
      evidence: [
        {
          evidenceId: 'f-acres-weak',
          subjectId: ACRES,
          fact: fact('f-acres-weak', source, 3, '0.25', {
            normalizedValue: { numeric: 0.25, unit: 'acres' },
          }),
          confidence: 'low' as const,
          confidenceRationale: 'proposal with weak support',
          recordedAt: AT,
        },
      ],
    });
    // The store changed after verification: the release must re-verify.
    const outcome = release(task);
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('claim-verification');
    expect(outcome.code).toBe('verification-mismatch');
    expect(outcome.issues.join(' ')).toMatch(/changed after verification|re-verify/);
  });

  it('blocks an unverified value claim while the response itself is schema-valid', async () => {
    const task = await eligibleTask('pb042-unsupported-claim');
    task0 = task;
    // Re-verify with a reviewer that refuses the acres passage.
    const extractionPath = await process(task);
    const picky: PassageSupportReviewer = {
      ...reviewerAll,
      reviewSupport(request) {
        if (request.fieldId === ACRES) {
          return { outcome: 'insufficient', rationale: 'the passage never speaks to acres.' };
        }
        return reviewerAll.reviewSupport(request);
      },
    };
    const verified = verifyTaskClaims(task.ws, {
      taskId: task.taskId,
      extractionPath,
      reviewer: picky,
      verifiedOn: VERIFIED_ON,
    });
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared: task.prepared,
      verificationPath: verified.recordRelativePath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('claim-verification');
    expect(outcome.code).toBe('claims-not-verified');
    expect(outcome.issues.join(' ')).toContain(ACRES);
  });

  it('rejects a missing verification record', async () => {
    const task = await eligibleTask();
    const missing = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared: task.prepared,
      verificationPath:
        'verification/claim-ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff.json',
    });
    expect(missing.status).toBe('rejected');
    if (missing.status !== 'rejected') return;
    expect(missing.gate).toBe('claim-verification');
    expect(missing.code).toBe('verification-record-unreadable');
  });

  it('rejects a verification record from another task', async () => {
    const task = await eligibleTask('pb042-task-a');
    task0 = task;
    const other = await eligibleTask('pb042-task-b');
    const otherBytes = readFileSync(join(other.ws, other.verificationPath));
    const { root } = readTaskContext(task.ws, task.taskId);
    const foreignPath = `verification/claim-${artifactHash(otherBytes)}.json`;
    publishArtifact(root, foreignPath, otherBytes.toString('utf8'));
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared: task.prepared,
      verificationPath: foreignPath,
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('claim-verification');
    expect(outcome.code).toBe('verification-mismatch');
    expect(outcome.issues.join(' ')).toContain('belongs to task pb042-task-b');
    // A foreign record is stale for this task too: the release must re-verify.
    expect(outcome.issues.join(' ')).toMatch(/changed after verification/);
  });

  it('fails a derived claim closed: PB-038 cannot verify arithmetic by design', async () => {
    const task = await eligibleTask('pb042-derived-claim');
    task0 = task;
    const source = documentSource(task);
    // The derivation's passage IS verbatim at its locator, so every
    // retrieval/quotation check passes and the ONLY failing rule is PB-038's
    // documented limit: arithmetic derivations are never verified.
    const derived = fact('f-acres-derived', source, 5, '0.5', {
      normalizedValue: { numeric: 0.5, unit: 'acres' },
      claimType: 'calculated-quantity',
      derivation: 'arithmetic-from-cited-inputs',
    });
    appendEvidence(task.ws, {
      taskId: task.taskId,
      sources: [source],
      facts: [derived],
      evidence: [
        {
          evidenceId: derived.factId,
          subjectId: ACRES,
          fact: derived,
          confidence: 'high' as const,
          confidenceRationale: 'deterministic arithmetic proposal',
          recordedAt: AT,
        },
      ],
    });
    // The store changed; re-verify so staleness does not mask the derived rule.
    const extractionPath = await process(task);
    const verified = verifyTaskClaims(task.ws, {
      taskId: task.taskId,
      extractionPath,
      reviewer: reviewerAll,
      verifiedOn: VERIFIED_ON,
    });
    // Re-prepare from the changed store: the acres field now conflicts.
    const state = readEvidenceStore(task.ws, task.taskId);
    const { decisions } = decideFindings(state, REQUESTED);
    const evidencePrepared = prepareEvidenceOutput(task.ws, task.taskId, {
      patchId: 'patch-fixture',
      decisions,
    });
    const prepared = {
      taskId: task.taskId,
      summary: SUMMARY,
      dossierPatches: evidencePrepared.dossierPatches,
      supportingPaths: evidencePrepared.supportingPaths,
    };
    // The acres finding is now conflicting; the (final) saved coverage was
    // written as evidenced, so update the file directly to the honest state.
    const coverage = readFieldCoverage(task.ws);
    writeFileSync(
      join(task.ws, 'coverage', 'field-coverage.json'),
      `${JSON.stringify(
        {
          ...coverage,
          records: coverage.records.map((record) =>
            record.fieldId === ACRES ? { ...record, findingStatus: 'conflicting' } : record,
          ),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const outcome = releaseVerifiedResponse(task.ws, {
      taskId: task.taskId,
      prepared,
      verificationPath: verified.recordRelativePath,
    });
    // Every retrieval and quotation check passed, but PB-038 refuses to
    // verify the arithmetic derivation, so the acres claim must fail the
    // claim gate — independently of the (valid) response schema.
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('claim-verification');
    expect(outcome.code).toBe('claims-not-verified');
    expect(outcome.issues.join(' ')).toContain(ACRES);
    expect(outcome.issues.join(' ')).toMatch(/unverifiable/);
  });

  it('releases honest limitation statuses explicitly, and only then', async () => {
    const task = await limitationTask('pb042-limitation-task', {
      inputLimitations: ['The parking study is missing.'],
    });
    task0 = task.task;
    // PB-038 keeps the negative status unverifiable (never a verified
    // absence), and the release gate accepts exactly that honest outcome.
    expect(task.parkingVerdict).toBe('unverifiable');

    // Without the review boundary: honest stop, candidate preserved.
    const blocked = releaseVerifiedResponse(task.task.ws, {
      taskId: task.task.taskId,
      prepared: task.prepared,
      verificationPath: task.verificationPath,
    });
    expect(blocked.status).toBe('rejected');
    if (blocked.status !== 'rejected') return;
    expect(blocked.gate).toBe('review-gate');
    expect(blocked.code).toBe('review-unavailable');
    expect(blocked.candidate).not.toBeNull();

    // With an explicitly injected passing bundle: the limitation releases.
    const released = releaseVerifiedResponse(task.task.ws, {
      taskId: task.task.taskId,
      prepared: task.prepared,
      verificationPath: task.verificationPath,
      reviewReader: seededReviewReader(task.task.ws),
    });
    expect(released.status).toBe('released');
    if (released.status !== 'released') return;
    const parking = released.response.dossierPatches
      .flatMap((patch) => patch.facts)
      .find((entry) => entry.fieldId === PARKING);
    expect(parking?.status).toBe('requires-document');
  });

  it('blocks a limitation whose recorded support form does not hold', async () => {
    // A requires-document packet that names the document but not why the
    // search was blocked fails PB-038's status-form check -> unsupported ->
    // the release gate refuses the limitation, schema-valid or not.
    const task = await limitationTask('pb042-limitation-form-task', { inputLimitations: [] });
    task0 = task.task;
    expect(task.parkingVerdict).toBe('unsupported');
    const outcome = releaseVerifiedResponse(task.task.ws, {
      taskId: task.task.taskId,
      prepared: task.prepared,
      verificationPath: task.verificationPath,
      reviewReader: seededReviewReader(task.task.ws),
    });
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('claim-verification');
    expect(outcome.code).toBe('claims-not-verified');
    expect(outcome.issues.join(' ')).toContain(PARKING);
    expect(outcome.issues.join(' ')).toMatch(/recorded support does not hold/);
  });
});

// ─── Review gate ─────────────────────────────────────────────────────────────

describe('verified release: review gate (PB-042 x PB-041 boundary)', () => {
  it('never defaults to pass: the production path stops at the unavailable gate', async () => {
    const task = await eligibleTask();
    const before = hashTree(task.ws);
    const outcome = release(task);
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('review-gate');
    expect(outcome.code).toBe('review-unavailable');
    expect(outcome.reviewOutcome).toEqual({
      outcome: 'unavailable',
      reason: expect.stringContaining('no ReviewBundleReader is configured'),
    });
    // The candidate snapshot is preserved and readable.
    expect(outcome.candidate).not.toBeNull();
    if (outcome.candidate === null) return;
    const reread = readResearchResult(task.ws, task.taskId, outcome.candidate.relativePath);
    expect(reread.summary).toBe(SUMMARY);
    // Nothing else in the workspace moved: the only new file is the
    // candidate snapshot itself; evidence, coverage, and verification are
    // byte-identical.
    const after = hashTree(task.ws);
    const candidateLine = `output/research-result-${outcome.candidate.sha256}.json`;
    const beforeLines = new Set(before.split('\n'));
    const newLines = after.split('\n').filter((line) => line.length > 0 && !beforeLines.has(line));
    expect(newLines).toHaveLength(1);
    expect(newLines[0]).toContain(candidateLine);
    expect(existsSync(join(task.ws, outcome.candidate.relativePath))).toBe(true);
  });

  it('releases only with an explicitly injected passing bundle, and repeats safely', async () => {
    const task = await eligibleTask();
    const reader = seededReviewReader(task.ws);
    const first = release(task, reader);
    expect(first.status).toBe('released');
    if (first.status !== 'released') return;
    expect(Object.keys(first.response).sort()).toEqual([
      'attemptedFieldIds',
      'dossierPatches',
      'remainingFieldIds',
      'summary',
      'supportingPaths',
    ]);
    expect([...first.response.attemptedFieldIds].sort()).toEqual([...REQUESTED].sort());
    expect(first.response.remainingFieldIds).toEqual([]);
    expect(first.repeated).toBe(false);
    expect(first.verification.verificationId).toBe(task.verificationId);
    expect(first.reviewBundle.formatVersion).toBe('release-review-bundle-1');

    const second = release(task, reader);
    expect(second.status).toBe('released');
    if (second.status !== 'released') return;
    expect(second.repeated).toBe(true);
    expect(second.snapshot.relativePath).toBe(first.snapshot.relativePath);
    const reread = readResearchResult(task.ws, task.taskId, first.snapshot.relativePath);
    expect(reread).toEqual(first.response);
  });

  it.each([
    [
      'redo evidence-verifier verdict',
      { evidenceVerifierVerdict: 'redo' as const, correctionLoop: 'open' as const },
      'redo',
    ],
    [
      'escalated legal judge',
      { legalJudgeVerdict: 'escalate' as const, correctionLoop: 'complete' as const },
      'escalate',
    ],
    [
      'budget-limited legal judge',
      { legalJudgeBudgetLimited: true, correctionLoop: 'complete' as const },
      'budget-limited',
    ],
    ['open correction loop', { correctionLoop: 'open' as const }, 'redo'],
    [
      'budget-limited correction loop',
      { correctionLoop: 'budget-limited' as const },
      'budget-limited',
    ],
  ])('blocks on %s', async (_label, seed, expectedVerdict) => {
    const task = await eligibleTask();
    const outcome = release(task, seededReviewReader(task.ws, seed as ReviewSeed));
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('review-gate');
    expect(outcome.code).toBe('review-not-passing');
    expect(outcome.reviewOutcome?.outcome).toBe('not-passing');
    if (outcome.reviewOutcome?.outcome === 'not-passing') {
      expect(outcome.reviewOutcome.verdict).toBe(expectedVerdict);
    }
    // The candidate stays preserved for the corrected re-run.
    expect(outcome.candidate).not.toBeNull();
  });

  it('blocks malformed review bundles', async () => {
    const task = await eligibleTask();
    const outcome = release(task, seededReviewReader(task.ws, { malformed: true }));
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('review-gate');
    expect(outcome.code).toBe('review-malformed');
    expect(outcome.reviewOutcome?.outcome).toBe('invalid');
  });

  it('blocks a bundle whose referenced artifact bytes were swapped', async () => {
    const task = await eligibleTask();
    const outcome = release(task, seededReviewReader(task.ws, { tamperArtifact: true }));
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') return;
    expect(outcome.gate).toBe('review-gate');
    expect(outcome.code).toBe('review-mismatched');
    expect(outcome.reviewOutcome?.outcome).toBe('mismatched');
    expect(outcome.issues.join(' ')).toMatch(/does not hash to its recorded sha256/);
  });

  it('rejects bundles bound to another task, request, evidence state, verification, or candidate', async () => {
    const task = await eligibleTask('pb042-binding-task');
    const cases: Array<[string, (bundle: ReleaseReviewBundle) => void]> = [
      [
        'task',
        (bundle) => {
          bundle.taskId = 'pb042-other-task';
        },
      ],
      [
        'request',
        (bundle) => {
          bundle.requestSha256 = 'd'.repeat(64);
        },
      ],
      [
        'evidence state',
        (bundle) => {
          bundle.evidenceStateSha256 = 'a'.repeat(64);
        },
      ],
      [
        'verification id',
        (bundle) => {
          bundle.verificationId = 'claim-verify-other000000000';
        },
      ],
      [
        'verification hash',
        (bundle) => {
          bundle.verification = {
            path: `verification/claim-${'b'.repeat(64)}.json`,
            sha256: 'b'.repeat(64),
          };
        },
      ],
      [
        'candidate',
        (bundle) => {
          bundle.candidateOutputSha256 = 'c'.repeat(64);
        },
      ],
    ];
    for (const [label, mutate] of cases) {
      const outcome = release(
        task,
        seededReviewReader(task.ws, { rebind: (bundle) => mutate(bundle) }),
      );
      expect(outcome.status, label).toBe('rejected');
      if (outcome.status !== 'rejected') return;
      expect(outcome.gate, label).toBe('review-gate');
      expect(outcome.code, label).toBe('review-mismatched');
      expect(outcome.issues.join(' '), label).toMatch(/belongs to task|hash differs|verifies/);
    }
  });

  it('blocks when the reader reports no bundle or fails', async () => {
    const task = await eligibleTask();
    const unavailable = release(
      task,
      seededReviewReader(task.ws, {
        unavailable: 'PB-041 has not produced a bundle for this task yet',
      }),
    );
    expect(unavailable.status).toBe('rejected');
    if (unavailable.status !== 'rejected') return;
    expect(unavailable.code).toBe('review-unavailable');
    expect(unavailable.issues.join(' ')).toContain('not produced a bundle');

    const failed = release(task, seededReviewReader(task.ws, { throwWith: 'reader exploded' }));
    expect(failed.status).toBe('rejected');
    if (failed.status !== 'rejected') return;
    expect(failed.gate).toBe('review-gate');
    expect(failed.code).toBe('review-reader-failed');
    expect(failed.reviewOutcome?.outcome).toBe('unavailable');
  });
});

// ─── Preservation and resume ─────────────────────────────────────────────────

describe('verified release: preservation, resume, and determinism (PB-042)', () => {
  it('a rejected release preserves evidence, verification, candidate, and prior exports', async () => {
    const task = await eligibleTask();
    // An earlier, fully released export exists.
    const released = release(task, seededReviewReader(task.ws));
    expect(released.status).toBe('released');
    if (released.status !== 'released') return;
    const before = hashTree(task.ws);

    // A later attempt with a non-passing bundle must not erase anything.
    const rejected = release(
      task,
      seededReviewReader(task.ws, { evidenceVerifierVerdict: 'redo', correctionLoop: 'open' }),
    );
    expect(rejected.status).toBe('rejected');
    if (rejected.status !== 'rejected') return;
    expect(rejected.gate).toBe('review-gate');
    // Byte-identical workspace: the candidate re-published at the same path
    // (identical bytes) and every earlier record still present.
    expect(hashTree(task.ws)).toBe(before);
    const reread = readResearchResult(task.ws, task.taskId, released.snapshot.relativePath);
    expect(reread).toEqual(released.response);

    // The failed gate did not erase earlier-stage records: the PB-038
    // verification record and the PB-021 store are still intact and readable.
    const state = readEvidenceStore(task.ws, task.taskId);
    expect(state.evidence).toHaveLength(4);
    expect(existsSync(join(task.ws, task.verificationPath))).toBe(true);
  });

  it('a claim-gate rejection preserves the candidate and the stale verification record', async () => {
    const task = await eligibleTask();
    const released = release(task, seededReviewReader(task.ws));
    expect(released.status).toBe('released');
    const before = hashTree(task.ws);

    // New evidence arrives after the released run: the next release must
    // fail stale at the claim gate, with the prior export untouched.
    task0 = task;
    const source = documentSource(task);
    appendEvidence(task.ws, {
      taskId: task.taskId,
      sources: [source],
      facts: [fact('f-parking-2', source, 4, '2 parking spaces per unit')],
      evidence: [
        {
          evidenceId: 'f-parking-2',
          subjectId: PARKING,
          fact: fact('f-parking-2', source, 4, '2 parking spaces per unit'),
          confidence: 'medium' as const,
          confidenceRationale: 'proposal; verify before release',
          recordedAt: AT,
        },
      ],
    });
    const stale = release(task, seededReviewReader(task.ws));
    expect(stale.status).toBe('rejected');
    if (stale.status !== 'rejected') return;
    expect(stale.gate).toBe('claim-verification');
    // Nothing was published: a claim-gate rejection stops before the
    // candidate snapshot, and the prior export survives untouched.
    expect(stale.candidate).toBeNull();
    if (released.status !== 'released') return;
    const after = hashTree(task.ws);
    const priorPath = `output/research-result-${released.snapshot.sha256}.json`;
    expect(after).toContain(priorPath);
    expect(after.split('\n').length).toBeGreaterThan(before.split('\n').length);
    expect(readResearchResult(task.ws, task.taskId, released.snapshot.relativePath)).toEqual(
      released.response,
    );
  });

  it('two identical runs resolve deterministically to one snapshot', async () => {
    const task = await eligibleTask();
    const first = release(task, seededReviewReader(task.ws));
    const second = release(task, seededReviewReader(task.ws));
    expect(first.status).toBe('released');
    expect(second.status).toBe('released');
    if (first.status !== 'released' || second.status !== 'released') return;
    expect(first.snapshot.relativePath).toBe(second.snapshot.relativePath);
    expect(canonicalJson(first.response)).toBe(canonicalJson(second.response));
    expect(second.repeated).toBe(true);
  });
});
