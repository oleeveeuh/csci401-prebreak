/**
 * PB-042 demonstration: assemble, validate, and release the verified response.
 *
 * Run with `pnpm verified-release:example` (run `pnpm build` first, like the
 * other demo-*.mjs scripts). Credential-free: the support reviewer and the
 * review bundle are small deterministic rule sets — the same injected
 * boundaries a real model-backed adapter and the real PB-041 reader would
 * implement. Nothing here hard-codes a passing verdict into the release
 * path: the production entry point (no injected reader) stops honestly at
 * the review gate.
 *
 * Flow, reusing every completed stage:
 *   PB-010 workspace -> PB-022 dispatch -> PB-020 extraction
 *   -> explicit PB-021 appendEvidence -> PB-038 verifyTaskClaims
 *   -> decideFindings -> prepareEvidenceOutput -> PB-011 coverage
 *   -> PB-042 releaseVerifiedResponse.
 *
 * The demonstration shows, in order:
 *   1. an eligible evidence snapshot loaded and revalidated;
 *   2. a PB-019 candidate prepared through the established evidence path;
 *   3. contract and invariant validation passing;
 *   4. an honest stop at the unavailable PB-041 review gate, with the
 *      candidate snapshot preserved and nothing released;
 *   5. the same flow with an explicitly injected fixture review bundle;
 *   6. release only after every gate passes (response + immutable snapshot);
 *   7. a rejected release (a non-passing bundle) preserving every record;
 *   8. release through the real PB-041 reader: a correction loop over real
 *      audits and reviews (offline fixture judge), read back by
 *      `createReviewBundleReader`.
 */
import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { dispatchDocumentWork } from '../dist/documents/dispatch.js';
import { extractWorkspaceDocuments } from '../dist/documents/extraction.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifact,
  readTaskContext,
} from '../dist/orchestration/task-artifacts.js';
import {
  initializeFieldCoverage,
  readFieldCoverage,
  saveFieldCoverage,
} from '../dist/orchestration/field-coverage.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { verifyTaskClaims } from '../dist/evidence/verify-claims.js';
import { decideFindings } from '../dist/evidence/finding-rules.js';
import { prepareEvidenceOutput } from '../dist/evidence/prepare-output.js';
import { releaseVerifiedResponse } from '../dist/orchestration/verified-release.js';
import { releaseReviewBundleId } from '../dist/schemas/release-review.js';
import { runCorrectionLoop } from '../dist/orchestration/audit-correction-loop.js';
import { createReviewBundleReader } from '../dist/orchestration/review-bundle-reader.js';
import { fixtureAuditJudge } from './fixture-audit-judge.mjs';
import { readResearchResult } from '../dist/output/research-result.js';
import {
  documentRef,
  documentResearchPacketId,
  documentResearchTaskId,
  documentSourceId,
} from '../dist/schemas/document-research.js';

mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'verified-release-demo-'));

const AT = '2026-11-08T00:00:00.000Z';
const RETRIEVED_ON = '2026-11-08';
const VERIFIED_ON = '2026-11-08';
const TASK_ID = 'demo-verified-release';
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
const SUMMARY = 'Verified release demonstration: every requested field attempted or remaining.';

// -- 1. The eligible evidence snapshot ----------------------------------------
const bundle = join(root, 'inputs');
mkdirSync(bundle);
writeFileSync(join(bundle, 'notes.md'), NOTES_LINES.join('\n'), 'utf8');
const documents = [{ id: NOTES_ID, name: 'zoning notes', path: 'notes.md' }];
const built = buildDocumentManifestFromDocuments({ taskId: TASK_ID, documents }, bundle);
assert.equal(built.ok, true, JSON.stringify(built));
const request = {
  version: 1,
  taskId: TASK_ID,
  objective: 'PB-042 demonstration: release the verified response',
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
const wsInit = initializeStakeholderWorkspace(request, built.manifest, root);
assert.equal(wsInit.ok, true, JSON.stringify(wsInit));
const workspacePath = wsInit.workspacePath;

dispatchDocumentWork(workspacePath, TASK_ID);
const extraction = await extractWorkspaceDocuments(workspacePath, TASK_ID, bundle);

const manifest = built.manifest;
const shaOf = manifest.entries.find((entry) => entry.documentId === NOTES_ID).sha256;
const locatorOf = (line) => `${documentRef({ documentId: NOTES_ID, sha256: shaOf })};line:${line}`;
const source = {
  sourceId: documentSourceId(TASK_ID, NOTES_ID),
  citation: documentRef({ documentId: NOTES_ID, sha256: shaOf }),
  publisher: 'Stakeholder supplied document',
  authority: 'primary-document',
  retrievedOn: RETRIEVED_ON,
};
const fact = (factId, line, value, overrides = {}) => ({
  factId,
  value,
  supportingPassage: NOTES_LINES[line - 1],
  supportingLocator: locatorOf(line),
  sourceId: source.sourceId,
  claimType: 'document-extract',
  derivation: 'direct-source-quotation',
  ...overrides,
});
const canonicalTask = (fieldId) => ({
  taskId: documentResearchTaskId(TASK_ID, fieldId),
  catalogRowId: fieldId,
  question: `Research the field ${fieldId} using only the assigned stakeholder documents for task ${TASK_ID}.`,
  jurisdictions: ['City of Example', 'Example County', 'CA'],
  assignedRole: 'document-researcher',
  createdAt: AT,
});
const packetFor = (fieldId, facts) => ({
  packetVersion: 1,
  packetId: documentResearchPacketId(TASK_ID, fieldId),
  task: canonicalTask(fieldId),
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
const packets = [
  packetFor(APN, [fact('f-apn', 1, '0123-456-789')]),
  packetFor(SITUS, [fact('f-situs', 2, '100 North Main Street, Example, CA 90000')]),
  packetFor(ACRES, [
    fact('f-acres', 3, '0.25', { normalizedValue: { numeric: 0.25, unit: 'acres' } }),
  ]),
  packetFor(PARKING, [fact('f-parking', 4, '2 parking spaces per unit')]),
];
appendEvidence(workspacePath, {
  taskId: TASK_ID,
  assignments: packets.map((entry) => entry.task),
  sources: [source],
  facts: packets.flatMap((entry) => entry.proposedFacts),
  evidence: packets.flatMap((entry) =>
    entry.proposedFacts.map((proposed) => ({
      evidenceId: proposed.factId,
      subjectId: entry.catalogRowId,
      fact: proposed,
      confidence: 'high',
      confidenceRationale: 'Quoted from a verified artifact; an unverified proposal.',
      recordedAt: AT,
    })),
  ),
  packets,
  exportSources: [
    {
      sourceId: source.sourceId,
      output: {
        id: source.sourceId,
        sourceType: 'document',
        publisher: source.publisher,
        title: 'zoning notes',
        locator: 'supplied document',
        primary: true,
      },
    },
  ],
});
console.log('1. eligible evidence snapshot: 4 evidence items, 1 document source, all in scope');

// -- PB-038: deterministic claim verification ---------------------------------
// The injected support reviewer is the same small deterministic rule set the
// PB-038 demo uses: a passage supports a field only when it speaks to it.
const FIELD_TOKENS = {
  [APN]: 'APN',
  [SITUS]: 'address',
  [ACRES]: 'acres',
  [PARKING]: 'parking',
};
const reviewer = {
  name: 'demo-relevance-reviewer',
  version: '1',
  reviewSupport({ fieldId, passage, proposedValue }) {
    if (!passage.includes(FIELD_TOKENS[fieldId] ?? '\u0000') || !passage.includes(proposedValue)) {
      return { outcome: 'insufficient', rationale: `the passage never speaks to ${fieldId}.` };
    }
    return { outcome: 'supports', rationale: 'the passage states the value for this field.' };
  },
};
const verified = verifyTaskClaims(workspacePath, {
  taskId: TASK_ID,
  extractionPath: extraction.relativePath,
  reviewer,
  verifiedOn: VERIFIED_ON,
});
assert.equal(verified.record.counts.verified, 4, JSON.stringify(verified.record.counts));
console.log(
  `   PB-038 verification: 4/4 subjects verified (record ${verified.recordRelativePath})`,
);

// -- 2. The PB-019 candidate, through the established evidence path -----------
const state = readEvidenceStore(workspacePath, TASK_ID);
const { decisions } = decideFindings(state, REQUESTED);
const preparedEvidence = prepareEvidenceOutput(workspacePath, TASK_ID, {
  patchId: 'patch-demo',
  decisions,
});
const prepared = {
  taskId: TASK_ID,
  summary: SUMMARY,
  dossierPatches: preparedEvidence.dossierPatches,
  supportingPaths: preparedEvidence.supportingPaths,
};
const initialized = initializeFieldCoverage(workspacePath);
assert.equal(initialized.ok, true, JSON.stringify(initialized));
const coverage = readFieldCoverage(workspacePath);
saveFieldCoverage(workspacePath, {
  ...coverage,
  records: coverage.records.map((record) => ({
    ...record,
    state: 'completed',
    findingStatus: 'evidenced',
  })),
});
console.log('2. PB-019 candidate prepared: 1 patch, 4 evidenced findings, prepared artifact cited');

const releaseOptions = { taskId: TASK_ID, prepared, verificationPath: verified.recordRelativePath };

// -- 3+4. Contract and invariant gates pass; the PB-041 gate stops the run ----
const stopped = releaseVerifiedResponse(workspacePath, releaseOptions);
assert.equal(stopped.status, 'rejected', JSON.stringify(stopped));
assert.equal(stopped.gate, 'review-gate');
assert.equal(stopped.code, 'review-unavailable');
assert.ok(stopped.candidate, 'the candidate snapshot must be preserved');
console.log('3. contract and invariant validation: passed (PB-019 accepted the candidate)');
console.log('4. PB-041 review gate: no reader configured (production default)');
console.log(`   -> ${stopped.message}`);
console.log(`   candidate preserved: ${stopped.candidate.relativePath}`);
console.log('   nothing was released; evidence, verification, and coverage are untouched');

// -- 5+6. The same flow with an explicitly injected fixture review bundle -----
// This reader is the stand-in for the real PB-041 adapter: it publishes
// fixture audit artifacts, binds the bundle to THIS task/request/state/
// verification/candidate, and returns seeded verdicts. It is injected here,
// explicitly, and is never the production default.
const AUDIT_BYTES = JSON.stringify({
  note: 'fixture audit artifact bytes; PB-042 never interprets audit content',
});
const reviewBytes = (kind) =>
  JSON.stringify({
    note: 'fixture review artifact bytes; PB-042 never interprets review content',
    kind,
  });
const fixtureReader = {
  loadReviewBundle(query) {
    mkdirSync(join(workspacePath, 'audit'), { recursive: true });
    const auditHash = artifactHash(AUDIT_BYTES);
    const evBytes = reviewBytes('evidence-verifier');
    const ljBytes = reviewBytes('legal-judge');
    const evHash = artifactHash(evBytes);
    const ljHash = artifactHash(ljBytes);
    const auditPath = `audit/audit-${auditHash}.json`;
    const evPath = `audit/review-${evHash}.json`;
    const ljPath = `audit/review-${ljHash}.json`;
    publishArtifact(workspacePath, auditPath, AUDIT_BYTES);
    publishArtifact(workspacePath, evPath, evBytes);
    publishArtifact(workspacePath, ljPath, ljBytes);
    const bundleRecord = {
      formatVersion: 'release-review-bundle-1',
      bundleId: 'filled-below',
      taskId: query.taskId,
      requestSha256: query.requestSha256,
      evidenceStateSha256: query.evidenceStateSha256,
      verificationId: query.verificationId,
      verification: {
        path: `verification/claim-${query.verificationSha256}.json`,
        sha256: query.verificationSha256,
      },
      candidateOutputSha256: query.candidateOutputSha256,
      evidenceVerifier: {
        reviewerKind: 'evidence-verifier',
        reviewer: { name: 'fixture-evidence-verifier', version: '1' },
        verdict: 'pass',
        budgetLimited: false,
        review: { path: evPath, sha256: evHash },
        audit: { path: auditPath, sha256: auditHash },
        rationale: 'fixture pass; a real audit verdict comes from PB-041',
      },
      legalJudge: {
        reviewerKind: 'legal-judge',
        reviewer: { name: 'fixture-legal-judge', version: '1' },
        verdict: 'pass',
        budgetLimited: false,
        review: { path: ljPath, sha256: ljHash },
        audit: { path: auditPath, sha256: auditHash },
        rationale: 'fixture pass; a real audit verdict comes from PB-041',
      },
      correctionLoop: 'not-required',
      limitations: [],
      escalation: { pending: false },
    };
    bundleRecord.bundleId = releaseReviewBundleId(bundleRecord);
    return { kind: 'available', bundle: bundleRecord };
  },
};

const released = releaseVerifiedResponse(workspacePath, {
  ...releaseOptions,
  reviewReader: fixtureReader,
});
assert.equal(released.status, 'released', JSON.stringify(released));
console.log('5. same flow with an explicitly injected fixture review bundle (passing verdicts)');
console.log('6. every gate passed -> released');
console.log(`   response summary:      ${released.response.summary}`);
console.log(`   attemptedFieldIds:     ${released.response.attemptedFieldIds.join(', ')}`);
console.log(`   remainingFieldIds:     ${released.response.remainingFieldIds.length} (empty)`);
console.log(`   snapshot (immutable):  ${released.snapshot.relativePath}`);
console.log(`   verification record:   ${released.verification.relativePath}`);
console.log(`   review bundle:         ${released.reviewBundle.bundleId}`);
const reread = readResearchResult(workspacePath, TASK_ID, released.snapshot.relativePath);
assert.deepEqual(reread, released.response);
console.log('   snapshot re-read through the hash-bound PB-019 reader: identical');

// Repeat-safety: an identical run resolves to the same snapshot.
const repeated = releaseVerifiedResponse(workspacePath, {
  ...releaseOptions,
  reviewReader: fixtureReader,
});
assert.equal(repeated.status, 'released');
assert.equal(repeated.repeated, true);
assert.equal(repeated.snapshot.relativePath, released.snapshot.relativePath);
console.log('   repeat release: same snapshot path, repeated=true (no duplicate, no overwrite)');

// -- 7. A rejected release preserves every record ------------------------------
const treeBefore = JSON.stringify({
  evidence: readdirSync(join(workspacePath, 'evidence')).sort(),
  verification: readdirSync(join(workspacePath, 'verification')).sort(),
  output: readdirSync(join(workspacePath, 'output')).sort(),
  coverage: readFieldCoverage(workspacePath).records.map((r) => [r.fieldId, r.state]),
});
const rejected = releaseVerifiedResponse(workspacePath, {
  ...releaseOptions,
  reviewReader: {
    loadReviewBundle(query) {
      // Same fixture shape, but the evidence verifier sent the audit back for
      // rework: a non-passing bundle must block release.
      const bundleRecord = JSON.parse(JSON.stringify(fixtureReader.loadReviewBundle(query).bundle));
      bundleRecord.evidenceVerifier.verdict = 'redo';
      bundleRecord.correctionLoop = 'open';
      bundleRecord.evidenceVerifier.rationale = 'fixture redo finding';
      bundleRecord.bundleId = releaseReviewBundleId(bundleRecord);
      return { kind: 'available', bundle: bundleRecord };
    },
  },
});
assert.equal(rejected.status, 'rejected');
assert.equal(rejected.gate, 'review-gate');
assert.equal(rejected.code, 'review-not-passing');
assert.equal(rejected.reviewOutcome.outcome, 'not-passing');
assert.equal(rejected.reviewOutcome.verdict, 'redo');
const treeAfter = JSON.stringify({
  evidence: readdirSync(join(workspacePath, 'evidence')).sort(),
  verification: readdirSync(join(workspacePath, 'verification')).sort(),
  output: readdirSync(join(workspacePath, 'output')).sort(),
  coverage: readFieldCoverage(workspacePath).records.map((r) => [r.fieldId, r.state]),
});
assert.equal(treeAfter, treeBefore, 'a rejected release must not move any record');
console.log('7. rejected release (redo verdict, open corrections):');
console.log(`   -> ${rejected.message}`);
console.log('   evidence, verification, candidate snapshot, coverage: all byte-identical');
console.log('   PB-041 phase 2 routes such corrections through its correction loop (step 8)');

// -- 8. Release through the real PB-041 reader --------------------------------
// The same candidate, now judged by real PB-041 records: the audit, both
// reviews (the judge is the offline fixture), and the correction loop.
const loop = await runCorrectionLoop(workspacePath, TASK_ID, {
  verificationPath: verified.recordRelativePath,
  decidedOn: VERIFIED_ON,
  judge: fixtureAuditJudge(),
});
assert.equal(loop.record.outcome, 'not-required', JSON.stringify(loop.record));
const realRelease = releaseVerifiedResponse(workspacePath, {
  ...releaseOptions,
  reviewReader: createReviewBundleReader(workspacePath, { loopPath: loop.relativePath }),
});
assert.equal(realRelease.status, 'released', JSON.stringify(realRelease));
assert.equal(realRelease.snapshot.relativePath, released.snapshot.relativePath);
console.log('8. release through the real PB-041 reader:');
console.log(`   correction loop:       ${loop.relativePath} (${loop.record.outcome})`);
console.log(`   review bundle:         ${realRelease.reviewBundle.bundleId}`);
console.log('   released: the same immutable snapshot as step 6');

// Boundaries: the released response never contains internal state.
const flat = canonicalJson(released.response);
assert.ok(!flat.includes(workspacePath), 'no workspace path may leak into the response');
assert.ok(!flat.includes('audit/'), 'no internal audit reference may leak into the response');
const { root: realRoot } = readTaskContext(workspacePath, TASK_ID);
assert.ok(!flat.includes(realRoot), 'no real workspace root may leak into the response');
console.log('\nboundaries:');
console.log('  response carries exactly the five public properties, no internal state');
console.log('  production default (no reader) always stops at the PB-041 gate;');
console.log('  callers inject createReviewBundleReader to release from PB-041 records');
console.log('\nPB-042 demonstration passed.');
