/**
 * PB-038 demonstration: deterministic research-claim verification.
 *
 * Run with `pnpm claim-verification:example` (run `pnpm build` first, exactly
 * like the other demo-*.mjs scripts). Credential-free: the specialist's reply
 * is a scripted object standing in for a live model, and the support reviewer
 * is a small deterministic rule set — the same injected boundary a real
 * model-backed adapter would implement.
 *
 * Flow, reusing every completed stage:
 *   PB-010 workspace -> PB-022 dispatch -> PB-020 extraction -> PB-023 OCR
 *   -> PB-035 document research (scripted specialist, provenance-validated)
 *   -> explicit PB-021 appendEvidence -> PB-038 verifyTaskClaims.
 *
 * The stored proposals then come back with all four internal verdicts:
 *
 *   parcel.situs_address      VERIFIED      — quoted passage supports the field
 *   land_use.base_zoning_code CONTRADICTED  — one candidate verifies, one is
 *                                             contradicted; both are preserved
 *   parcel.apn                UNSUPPORTED   — the passage is real but never
 *                                             speaks to the field
 *   standards.parking         UNVERIFIABLE  — the cited OCR page is
 *                                             low-confidence, so the text
 *                                             cannot be retrieved reliably
 *
 * The demonstration also shows the boundaries: a run with no support reviewer
 * verifies nothing; repeated verification reuses one artifact; and neither
 * the evidence store nor any PB-019 export changes. Verification is separate
 * from research, evidence storage, and export.
 */
import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdtempSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { dispatchDocumentWork } from '../dist/documents/dispatch.js';
import { extractWorkspaceDocuments } from '../dist/documents/extraction.js';
import { runConditionalOcr } from '../dist/documents/ocr.js';
import { runDocumentResearch } from '../dist/orchestration/document-research.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { verifyTaskClaims } from '../dist/evidence/verify-claims.js';
import { canonicalJson } from '../dist/orchestration/task-artifacts.js';
import {
  documentRef,
  documentResearchPacketId,
  documentResearchTaskId,
  documentSourceId,
} from '../dist/schemas/document-research.js';
// @ts-expect-error The synthetic fixture module is plain ESM with no type declarations.
import { syntheticPdf } from './synthetic-pdf.mjs';

mkdirSync(resolve('tmp'), { recursive: true });
const root = mkdtempSync(join(resolve('tmp'), 'claim-verification-demo-'));

const AT = '2026-11-01T00:00:00.000Z';
const RETRIEVED_ON = '2026-11-01';
const VERIFIED_ON = '2026-11-01';
const TASK_ID = 'demo-claim-verification';
const JURISDICTIONS = ['City of Example', 'Example County', 'CA'];
const NOTES = 'zoning-notes';
const DEED = 'grant-deed';

const NOTES_LINES = [
  'Parcel 0123-456-789 is zoned R-2 (Medium Density Residential).',
  'The situs address is 100 North Main Street, Example, CA 90000.',
  'Districts R-2 and R-4 appear in the municipal table; this parcel is zoned R-2.',
  'Recorder note: the prior zoning was R-4 before the 2024 rezoning.',
];
const DEED_TEXT =
  'SYNTHETIC deed fixture: APN 0123-456-789, situs 100 N Main St, Example, CA 90000';

// -- The PB-010 workspace -----------------------------------------------------
const request = {
  version: 1,
  taskId: TASK_ID,
  objective: 'PB-038 demonstration: verify research claims against their cited evidence',
  subject: {
    apn: '0123-456-789',
    address: '100 North Main Street, Example, CA 90000',
    jurisdiction: 'City of Example',
    county: 'Example County',
    state: 'CA',
  },
  projectContext: {},
  requestedFieldIds: [
    'land_use.base_zoning_code',
    'parcel.situs_address',
    'parcel.apn',
    'standards.parking',
  ],
  existingFindings: [],
  documents: [
    { id: NOTES, name: 'zoning notes', path: 'notes.md' },
    { id: DEED, name: 'grant deed', path: 'deed.pdf' },
  ],
};
const bundle = join(root, 'inputs');
mkdirSync(bundle);
// The two supplied documents: one plain-text, one scanned image-only PDF that
// PB-020 will classify ocr-needed and PB-023 will recognize (low confidence on
// purpose, so the demonstration can show the conservative path).
const fs = await import('node:fs');
fs.writeFileSync(join(bundle, 'notes.md'), NOTES_LINES.join('\n'), 'utf8');
fs.writeFileSync(join(bundle, 'deed.pdf'), syntheticPdf('image'));

const builtManifest = buildDocumentManifestFromDocuments(
  { taskId: TASK_ID, documents: request.documents },
  bundle,
);
assert.equal(builtManifest.ok, true, JSON.stringify(builtManifest));
const wsInit = initializeStakeholderWorkspace(request, builtManifest.manifest, root);
assert.equal(wsInit.ok, true, JSON.stringify(wsInit));
const workspacePath = wsInit.workspacePath;

// -- PB-022 -> PB-020 -> PB-023 ------------------------------------------------
const dispatch = dispatchDocumentWork(workspacePath, TASK_ID);
assert.ok(dispatch.relativePath, 'dispatch produced no receipt');
const extraction = await extractWorkspaceDocuments(workspacePath, TASK_ID, bundle);
assert.equal(extraction.results.length, 2);
const ocr = await runConditionalOcr(workspacePath, TASK_ID, bundle, {
  extractionPath: extraction.relativePath,
  engine: {
    name: 'demo-ocr',
    version: '1',
    async recognizePage({ pdfBytes }) {
      assert.ok(pdfBytes.subarray(0, 1024).includes('%PDF-'), 'engine received unverified bytes');
      return { text: DEED_TEXT, confidence: 0.5 }; // deliberately low-confidence
    },
  },
});
assert.ok(ocr.relativePath, 'OCR produced no snapshot');

// -- PB-035: the specialist's reply (scripted; every quote must resolve) -------
const manifest = builtManifest.manifest;
const shaOf = (documentId) =>
  manifest.entries.find((entry) => entry.documentId === documentId).sha256;
const locator = (documentId, kind, position) =>
  `${documentRef({ documentId, sha256: shaOf(documentId) })};${kind}:${position}`;
const source = (documentId) => ({
  sourceId: documentSourceId(TASK_ID, documentId),
  citation: documentRef({ documentId, sha256: shaOf(documentId) }),
  publisher: 'Stakeholder supplied document',
  authority: 'primary-document',
  retrievedOn: RETRIEVED_ON,
});

const fact = (factId, sourceRecord, passage, loc, value) => ({
  factId,
  value,
  supportingPassage: passage,
  supportingLocator: loc,
  sourceId: sourceRecord.sourceId,
  claimType: 'document-extract',
  derivation: 'direct-source-quotation',
});
const baseTask = (fieldId) => ({
  taskId: documentResearchTaskId(TASK_ID, fieldId),
  catalogRowId: fieldId,
  question: `Research the field ${fieldId} using only the assigned stakeholder documents for task ${TASK_ID}.`,
  jurisdictions: JURISDICTIONS,
  assignedRole: 'document-researcher',
  createdAt: AT,
});
const asPacket = (fieldId, facts, sources, extra = {}) => ({
  packetVersion: 1,
  packetId: documentResearchPacketId(TASK_ID, fieldId),
  task: baseTask(fieldId),
  catalogRowId: fieldId,
  resolutionStatus: 'evidenced',
  value: facts[0]?.value,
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
  ...extra,
});

const notesSource = source(NOTES);
const deedSource = source(DEED);
const situsFact = fact(
  'f-situs',
  notesSource,
  NOTES_LINES[1],
  locator(NOTES, 'line', 2),
  '100 North Main Street, Example, CA 90000',
);
const zoningCurrent = fact(
  'f-zone-current',
  notesSource,
  NOTES_LINES[0],
  locator(NOTES, 'line', 1),
  'R-2',
);
const zoningPrior = fact(
  'f-zone-prior',
  notesSource,
  NOTES_LINES[3],
  locator(NOTES, 'line', 4),
  'R-4',
);
const apnFact = fact('f-apn', notesSource, NOTES_LINES[1], locator(NOTES, 'line', 2), '90000');
const parkingFact = fact(
  'f-parking',
  deedSource,
  DEED_TEXT,
  locator(DEED, 'ocr-page', 1),
  'APN 0123-456-789',
);

const zoningConflict = {
  conflictId: 'conflict-demo-zoning',
  subjectId: 'land_use.base_zoning_code',
  evidenceIds: ['f-zone-current', 'f-zone-prior'],
  description: 'The current designation and the recorder note disagree.',
  recordedAt: AT,
};

// A HarnessRuntime whose single specialist reply carries all four packets.
// PB-035's provenance validator runs over it exactly as it would over a live
// model: every quotation must resolve to an artifact locator at the cited
// page/line, every source must be an assigned document, and low-confidence
// OCR quotations must be disclosed.
const scriptedResult = {
  formatVersion: 'document-research-1',
  taskId: TASK_ID,
  assignmentSha256: '(filled in from the task letter)',
  packets: [
    asPacket('parcel.situs_address', [situsFact], [notesSource]),
    asPacket('land_use.base_zoning_code', [zoningCurrent, zoningPrior], [notesSource], {
      resolutionStatus: 'conflicting',
      conflicts: [zoningConflict],
    }),
    asPacket('parcel.apn', [apnFact], [notesSource]),
    asPacket('standards.parking', [parkingFact], [deedSource], {
      limitations: {
        toolLimitations: [],
        inputLimitations: ['The deed text is machine-read (OCR).'],
      },
    }),
  ],
};
class ScriptedSpecialist {
  info = { packageName: 'demo', packageVersion: '0', profile: 'scripted-demo' };
  #started = false;
  get tools() {
    return [];
  }
  get denials() {
    return [];
  }
  async start() {
    this.#started = true;
  }
  registerTool() {}
  configurePermissions() {}
  async run() {
    throw new Error('the Lead does not call run()');
  }
  async launchSubagent(request) {
    if (!this.#started) throw new Error('scripted runtime is not started');
    const match = /assignmentSha256: ([0-9a-f]{64})/.exec(request.task);
    assert.notEqual(match, null, 'task letter carries no assignment hash');
    return {
      finalText: JSON.stringify({ ...scriptedResult, assignmentSha256: match[1] }),
      structured: undefined,
      sessionId: 'scripted-specialist',
      childSessionIds: [],
      usage: { toolCalls: 4, elapsedMs: 120 },
    };
  }
  async callTool() {
    throw new Error('the researcher has no application-callable tools here');
  }
  async close() {}
}
const runtime = new ScriptedSpecialist();
await runtime.start();
const research = await runDocumentResearch(workspacePath, runtime, {
  taskId: TASK_ID,
  fieldIds: request.requestedFieldIds,
  dispatchPath: dispatch.relativePath,
  extractionPath: extraction.relativePath,
  ocrPath: ocr.relativePath,
  retrievedOn: RETRIEVED_ON,
  now: () => new Date(AT),
});
assert.equal(research.status, 'completed', JSON.stringify(research));
console.log('PB-035 specialist reply: validated (4 provenance-checked packets)');
console.log('  published result:', research.resultRelativePath);

// -- PB-021: the caller stores the proposals explicitly ------------------------
const appended = appendEvidence(workspacePath, research.proposals);
console.log(
  'PB-021 evidence store: batch appended (first write, repeated:',
  appended.repeated,
  ')',
);
// Snapshot AFTER the legitimate PB-021 append, so the boundary check below
// measures what VERIFICATION changed and nothing else.
const storeBefore = canonicalJson(readEvidenceStore(workspacePath, TASK_ID));
const outputEntriesBefore = readdirSync(join(workspacePath, 'output')).length;

// -- PB-038: deterministic claim verification ----------------------------------
// The injected support reviewer is a small deterministic rule set: a passage
// supports a field only when it actually speaks to it, and a passage that
// marks the value as the PRIOR zoning contradicts a current-zoning claim.
// A model-backed adapter would implement this same interface.
const FIELD_TOKENS = {
  'land_use.base_zoning_code': ['zoned', 'zoning'],
  'parcel.situs_address': ['address', 'situs'],
  'parcel.apn': ['APN'],
  'standards.parking': ['parking'],
};
const normalize = (text) => text.replace(/\s+/g, ' ').trim();
const reviewer = {
  name: 'demo-relevance-reviewer',
  version: '1',
  reviewSupport({ fieldId, passage, proposedValue }) {
    const spoken = (FIELD_TOKENS[fieldId] ?? []).some((token) => passage.includes(token));
    const hasValue = normalize(passage).includes(normalize(proposedValue));
    if (!spoken) {
      return {
        outcome: 'insufficient',
        rationale: `the passage never speaks to ${fieldId}; a value being present is not support.`,
      };
    }
    if (!hasValue) {
      return {
        outcome: 'insufficient',
        rationale: 'the passage does not carry the proposed value.',
      };
    }
    if (fieldId === 'land_use.base_zoning_code' && /prior zoning was/i.test(passage)) {
      return {
        outcome: 'contradicts',
        rationale: 'the passage marks the value as the PRIOR zoning, not the current designation.',
      };
    }
    return { outcome: 'supports', rationale: 'the passage states the value for this field.' };
  },
};

console.log('\nverification run (with the demo support reviewer):');
const verified = verifyTaskClaims(workspacePath, {
  taskId: TASK_ID,
  extractionPath: extraction.relativePath,
  ocrPath: ocr.relativePath,
  reviewer,
  verifiedOn: VERIFIED_ON,
});
for (const subject of verified.record.subjects) {
  const parts = subject.candidates
    .map((candidate) => `${candidate.factId}=${candidate.verdict}`)
    .join(' ');
  console.log(
    `  ${subject.subjectId.padEnd(28)} ${subject.verdict.padEnd(14)} candidates: ${parts || '(none)'}`,
  );
  for (const assessment of verified.assessments.filter(
    (entry) => entry.subjectPacketId === subject.packetIds[0],
  )) {
    console.log(`    advisory bridge (${assessment.assessmentId}): ${assessment.verdict}`);
  }
}
console.log('  record:', verified.recordRelativePath);
console.log('  counts:', JSON.stringify(verified.record.counts));

console.log('\nverification run (no support reviewer configured):');
const unaudited = verifyTaskClaims(workspacePath, {
  taskId: TASK_ID,
  extractionPath: extraction.relativePath,
  ocrPath: ocr.relativePath,
  verifiedOn: VERIFIED_ON,
});
console.log(
  '  verified claims:',
  unaudited.record.counts.verified,
  '— containment and retrieval alone never verify.',
);

console.log('\nrepeat verification of unchanged inputs:');
const repeat = verifyTaskClaims(workspacePath, {
  taskId: TASK_ID,
  extractionPath: extraction.relativePath,
  ocrPath: ocr.relativePath,
  reviewer,
  verifiedOn: VERIFIED_ON,
});
console.log('  same record reused:', repeat.repeated, repeat.recordRelativePath);

// -- Boundaries: nothing else moved --------------------------------------------
console.log('\nboundaries:');
console.log(
  '  evidence store unchanged by verification:',
  canonicalJson(readEvidenceStore(workspacePath, TASK_ID)) === storeBefore,
);
console.log(
  '  PB-019 exports written by verification:',
  readdirSync(join(workspacePath, 'output')).length > outputEntriesBefore,
);
console.log(
  '  verification artifacts:',
  readdirSync(join(workspacePath, 'verification')).join(', '),
);
console.log(
  '  stored evidence stays proposals:',
  readEvidenceStore(workspacePath, TASK_ID).evidence.every((item) =>
    item.confidenceRationale.includes('proposal'),
  ),
);

assert.deepEqual(verified.record.counts, {
  subjects: 4,
  verified: 1,
  unsupported: 1,
  contradicted: 1,
  unverifiable: 1,
});
assert.equal(unaudited.record.counts.verified, 0);
assert.equal(repeat.repeated, true);
assert.notEqual(repeat.recordRelativePath, unaudited.recordRelativePath);
console.log('\nPB-038 demonstration passed.');
