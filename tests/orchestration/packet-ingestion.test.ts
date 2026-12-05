/**
 * PB-039: packet-ingestion orchestration tests.
 *
 * All tests run offline with no network or model access; stage output comes from
 * the same scripted fixture resolvers used by land-use-adopt.test.ts.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendEvidence, evidenceRecordId, readEvidenceStore } from '../../src/evidence/store.js';
import { buildLandUseAssignment } from '../../src/orchestration/land-use-assembly.js';
import type { LandUseAssignment } from '../../src/orchestration/land-use.js';
import { buildPhysicalServicesAssignment } from '../../src/orchestration/physical-services-from-services.js';
import type { PhysicalServicesAssignment } from '../../src/orchestration/physical-services.js';
import {
  conflictResolutionId,
  detectAndRecordValueConflicts,
  ingestResearchBatch,
  PreconditionError,
  readSavedPacketsAndIngest,
  recordConflictResolution,
} from '../../src/orchestration/packet-ingestion.js';
import { LEAD_PACKETS_DIR } from '../../src/orchestration/lead-state.js';
import { saveResearchResult } from '../../src/output/research-result.js';
import {
  NEIGHBORTON,
  assignmentOptions,
  cleanupLookupWorkspaces,
  prepareLookupWorkspace,
  runLaw,
  runZoning,
  syntheticResult,
} from '../helpers/land-use-fixtures.js';
import {
  assignmentOptions as servicesAssignmentOptions,
  cleanupServicesWorkspaces,
  prepareServicesWorkspace,
  runServices,
  syntheticResult as servicesSyntheticResult,
} from '../helpers/physical-services-fixtures.js';

afterEach(() => {
  cleanupLookupWorkspaces();
  cleanupServicesWorkspaces();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Path to the evidence transaction directory for a workspace. */
function transactionsDir(ws: string): string {
  return join(ws, 'evidence', 'store-1', 'transactions');
}

function transactionFiles(ws: string): string[] {
  const dir = transactionsDir(ws);
  return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.json')) : [];
}

/** Prepare a workspace and run both zoning and law stages. */
async function stageWorkspace(taskId: string) {
  const w = await prepareLookupWorkspace(taskId, {
    requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
  });
  const zoning = await runZoning(w);
  const law = await runLaw(w, { mode: 'related', relatedJurisdictions: [NEIGHBORTON] });
  const built = buildLandUseAssignment(
    { zoning, law },
    assignmentOptions(w, 'land_use.base_zoning_code'),
  );
  if (built.kind !== 'assignment') throw new Error(built.reason);
  return { w, zoning, law, assignment: built.assignment as LandUseAssignment };
}

/**
 * A minimal EvidenceBatch with two evidence items for the same subjectId and
 * an explicit ConflictRecord. The store validates that both evidence IDs exist
 * in the same transaction, so the conflict must be in the same batch as the
 * evidence.
 *
 * Comparing normalized candidate values (e.g. R-1 vs R-2) to auto-detect
 * conflicts is out of scope for the first slice (PB-040).
 */
function conflictingBatch(taskId: string, fieldId: string): unknown {
  const srcId = evidenceRecordId('source', taskId, 'conflict-src');
  const factId1 = evidenceRecordId('fact', taskId, 'conflict-fact-1');
  const factId2 = evidenceRecordId('fact', taskId, 'conflict-fact-2');
  const evId1 = evidenceRecordId('evidence', taskId, 'conflict-ev-1');
  const evId2 = evidenceRecordId('evidence', taskId, 'conflict-ev-2');
  const conflictId = evidenceRecordId('conflict', taskId, 'conflict-1');

  const source = {
    sourceId: srcId,
    citation: 'Example Municipal Code §1.1',
    publisher: 'City of Example',
    authority: 'municipal-code',
    retrievedOn: '2026-11-01',
  };
  const fact1 = {
    factId: factId1,
    value: 'R-1',
    supportingPassage: 'Base zone is R-1 per §1.1',
    sourceId: srcId,
    claimType: 'regulatory-standard',
    derivation: 'direct-source-quotation',
  };
  const fact2 = {
    factId: factId2,
    value: 'R-2',
    supportingPassage: 'Base zone is R-2 per §1.2',
    sourceId: srcId,
    claimType: 'regulatory-standard',
    derivation: 'direct-source-quotation',
  };
  return {
    taskId,
    sources: [source],
    facts: [fact1, fact2],
    evidence: [
      {
        evidenceId: evId1,
        subjectId: fieldId,
        fact: fact1,
        confidence: 'high',
        confidenceRationale: 'Directly stated in §1.1',
        recordedAt: '2026-11-01T00:00:00Z',
      },
      {
        evidenceId: evId2,
        subjectId: fieldId,
        fact: fact2,
        confidence: 'medium',
        confidenceRationale: 'Conflicting §1.2',
        recordedAt: '2026-11-01T00:00:00Z',
      },
    ],
    conflicts: [
      {
        conflictId,
        subjectId: fieldId,
        evidenceIds: [evId1, evId2],
        description: 'Two sections give different base zoning codes: R-1 vs R-2',
        recordedAt: '2026-11-01T00:00:00Z',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// stage-proposals
// ---------------------------------------------------------------------------

describe('stage-proposals', () => {
  it('appends batch to the evidence store and reports repeated on second call', async () => {
    const { w, zoning } = await stageWorkspace('ingest-stage-1');

    const r1 = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'stage-proposals',
      proposals: zoning.proposals,
    });
    expect(r1.kind).toBe('stage-proposals');
    if (r1.kind !== 'stage-proposals') return;
    expect(r1.repeated).toBe(false);

    const state = readEvidenceStore(w.ws, w.taskId);
    expect(state.evidence.length).toBeGreaterThan(0);

    // Second call with the same batch is idempotent.
    const r2 = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'stage-proposals',
      proposals: zoning.proposals,
    });
    if (r2.kind !== 'stage-proposals') return;
    expect(r2.repeated).toBe(true);
    expect(transactionFiles(w.ws)).toHaveLength(1);
  });

  it('order-independent: batches A→B and B→A produce identical stored state', async () => {
    // Two fresh workspaces with the same taskId so evidenceRecordId yields
    // identical IDs; we compare the semantic evidence sets, not chain position.
    const wa = await prepareLookupWorkspace('ingest-order', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });
    const wb = await prepareLookupWorkspace('ingest-order', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });

    const zoningA = await runZoning(wa);
    const lawA = await runLaw(wa, { mode: 'related', relatedJurisdictions: [NEIGHBORTON] });
    const zoningB = await runZoning(wb);
    const lawB = await runLaw(wb, { mode: 'related', relatedJurisdictions: [NEIGHBORTON] });

    // wa: zoning → law
    ingestResearchBatch(wa.ws, wa.taskId, {
      kind: 'stage-proposals',
      proposals: zoningA.proposals,
    });
    ingestResearchBatch(wa.ws, wa.taskId, { kind: 'stage-proposals', proposals: lawA.proposals });

    // wb: law → zoning (reversed)
    ingestResearchBatch(wb.ws, wb.taskId, { kind: 'stage-proposals', proposals: lawB.proposals });
    ingestResearchBatch(wb.ws, wb.taskId, {
      kind: 'stage-proposals',
      proposals: zoningB.proposals,
    });

    const stateA = readEvidenceStore(wa.ws, wa.taskId);
    const stateB = readEvidenceStore(wb.ws, wb.taskId);

    // The store sorts records by ID; both states must hold identical sets.
    expect(stateA.evidence).toEqual(stateB.evidence);
    expect(stateA.sources).toEqual(stateB.sources);
    expect(stateA.facts).toEqual(stateB.facts);
    expect(stateA.conflicts).toEqual(stateB.conflicts);
  });

  it('stores an explicit ConflictRecord and surfaces it in the ingest result', async () => {
    const w = await prepareLookupWorkspace('ingest-conflict', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });

    const batch = conflictingBatch(w.taskId, 'land_use.base_zoning_code');
    const r = ingestResearchBatch(w.ws, w.taskId, { kind: 'stage-proposals', proposals: batch });
    if (r.kind !== 'stage-proposals') throw new Error('unexpected kind');

    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]!.description).toMatch(/R-1 vs R-2/);

    const state = readEvidenceStore(w.ws, w.taskId);
    expect(state.conflicts).toHaveLength(1);
    expect(state.evidence).toHaveLength(2);
  });

  it('invalid batch throws a parse error without writing any transaction', async () => {
    const w = await prepareLookupWorkspace('ingest-invalid', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });

    expect(() =>
      ingestResearchBatch(w.ws, w.taskId, { kind: 'stage-proposals', proposals: { bad: true } }),
    ).toThrow();

    expect(transactionFiles(w.ws)).toHaveLength(0);
  });

  // chmod(0o555) on a directory does not block writes for root (Unix) and is a
  // no-op on win32, so the simulated failure would not occur on those platforms.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'interrupted transaction (stubbed fs failure) leaves prior evidence unchanged',
    async () => {
      const { w, zoning, law } = await stageWorkspace('ingest-interrupt');

      // Write batch A successfully so there is prior state to protect.
      ingestResearchBatch(w.ws, w.taskId, { kind: 'stage-proposals', proposals: zoning.proposals });
      // Capture filenames — transaction files are content-addressed (sequence-sha256.json),
      // so identical names imply identical bytes.
      const filesBefore = transactionFiles(w.ws);
      const stateBefore = readEvidenceStore(w.ws, w.taskId);

      // Make the transactions directory read-only to simulate a mid-write failure.
      // The lock file lives one level up (store-1/write.lock) so lock acquisition
      // succeeds; the actual transaction write then fails with EACCES.
      const txDir = transactionsDir(w.ws);
      chmodSync(txDir, 0o555);

      try {
        // Assert the write actually failed.
        expect(() =>
          ingestResearchBatch(w.ws, w.taskId, {
            kind: 'stage-proposals',
            proposals: law.proposals,
          }),
        ).toThrow();
      } finally {
        chmodSync(txDir, 0o755);
      }

      // Prior evidence must be byte-identical: same content-addressed filenames,
      // same parsed evidence state.
      expect(transactionFiles(w.ws)).toEqual(filesBefore);
      const stateAfter = readEvidenceStore(w.ws, w.taskId);
      expect(stateAfter.evidence).toEqual(stateBefore.evidence);
    },
  );
});

// ---------------------------------------------------------------------------
// land-use-result
// ---------------------------------------------------------------------------

describe('land-use-result', () => {
  it('throws PreconditionError when stage evidence IDs are not yet in the store', async () => {
    const { w, assignment } = await stageWorkspace('ingest-lu-precond');
    const result = syntheticResult(assignment, { value: 'R-1' });

    // Stage evidence NOT ingested first.
    expect(() =>
      ingestResearchBatch(w.ws, w.taskId, {
        kind: 'land-use-result',
        assignment,
        result,
        options: { recordedAt: '2026-11-01T00:00:00Z' },
      }),
    ).toThrow(PreconditionError);
  });

  it('succeeds when stage proposals are ingested before the land-use result', async () => {
    const { w, zoning, law, assignment } = await stageWorkspace('ingest-lu-full');
    const result = syntheticResult(assignment, { value: 'R-1' });

    // Stage evidence first, then land-use result.
    ingestResearchBatch(w.ws, w.taskId, { kind: 'stage-proposals', proposals: zoning.proposals });
    ingestResearchBatch(w.ws, w.taskId, { kind: 'stage-proposals', proposals: law.proposals });

    const r = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'land-use-result',
      assignment,
      result,
      options: { recordedAt: '2026-11-01T00:00:00Z' },
    });

    expect(r.kind).toBe('land-use-result');
    if (r.kind !== 'land-use-result') return;
    expect(r.adoption.evidence.repeated).toBe(false);
    expect(r.adoption.reusedEvidenceIds.length).toBeGreaterThan(0);

    const state = readEvidenceStore(w.ws, w.taskId);
    expect(state.packets.map((p) => p.packetId)).toContain(assignment.packetId);
  });
});

// ---------------------------------------------------------------------------
// PB-019 output snapshot guard
// ---------------------------------------------------------------------------

describe('output snapshot guard', () => {
  it('ingestResearchBatch never writes a PB-019 output snapshot', async () => {
    const { w, zoning, law, assignment } = await stageWorkspace('ingest-no-snapshot');
    const result = syntheticResult(assignment, { value: 'R-1' });

    ingestResearchBatch(w.ws, w.taskId, { kind: 'stage-proposals', proposals: zoning.proposals });
    ingestResearchBatch(w.ws, w.taskId, { kind: 'stage-proposals', proposals: law.proposals });
    ingestResearchBatch(w.ws, w.taskId, {
      kind: 'land-use-result',
      assignment,
      result,
      options: { recordedAt: '2026-11-01T00:00:00Z' },
    });

    const outputDir = join(w.ws, 'output');
    const snapshots = existsSync(outputDir)
      ? readdirSync(outputDir).filter((n) => n.startsWith('research-result-'))
      : [];
    expect(snapshots).toHaveLength(0);
  });

  it('saveResearchResult requires coverage/field-coverage.json, which the ingestion layer never writes', async () => {
    // saveResearchResult reads coverage/field-coverage.json before writing any
    // snapshot. The ingestion layer (ingestResearchBatch) does not write that
    // file — only the field-coverage workflow (transitionField, called from the
    // workspace lead) does. Without it, saveResearchResult throws (ENOENT) before
    // any write occurs.
    //
    // This is an operational dependency, not an identity-based access control.
    // There is no code-level restriction on the caller type: code that also writes
    // a valid coverage file could call saveResearchResult successfully. The
    // architectural guarantee is that only the lead calls transitionField.
    const w = await prepareLookupWorkspace('ingest-snapshot-guard', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });

    // No field-coverage file → saveResearchResult throws before any write.
    expect(() =>
      saveResearchResult(w.ws, {
        taskId: w.taskId,
        summary: 'direct export attempt',
        dossierPatches: [],
      }),
    ).toThrow();

    const outputDir = join(w.ws, 'output');
    const snapshots = existsSync(outputDir)
      ? readdirSync(outputDir).filter((n) => n.startsWith('research-result-'))
      : [];
    expect(snapshots).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Helpers for new kinds
// ---------------------------------------------------------------------------

const WATER_FIELD = 'services.water_provider';
const PS_RECORDED_AT = '2026-11-11T00:00:00Z';

async function preparedServices(taskId: string, fieldId = WATER_FIELD) {
  const w = await prepareServicesWorkspace(taskId);
  const services = await runServices(w);
  const built = buildPhysicalServicesAssignment(
    w.ws,
    w.taskId,
    services,
    servicesAssignmentOptions(w, fieldId),
  );
  if (built.kind !== 'assignment') throw new Error(built.reason);
  return { w, services, assignment: built.assignment as PhysicalServicesAssignment };
}

function minimalProposalBatch(taskId: string, tag: string): unknown {
  const srcId = evidenceRecordId('source', taskId, `src-${tag}`);
  const factId = evidenceRecordId('fact', taskId, `fact-${tag}`);
  const evId = evidenceRecordId('evidence', taskId, `ev-${tag}`);
  const src = {
    sourceId: srcId,
    citation: `Test citation ${tag}`,
    publisher: 'Test Publisher',
    authority: 'municipal-code' as const,
    retrievedOn: '2026-11-01',
  };
  const fact = {
    factId,
    value: `value-${tag}`,
    supportingPassage: `Passage ${tag}`,
    sourceId: srcId,
    claimType: 'regulatory-standard' as const,
    derivation: 'direct-source-quotation' as const,
  };
  return {
    taskId,
    sources: [src],
    facts: [fact],
    evidence: [
      {
        evidenceId: evId,
        subjectId: 'services.gas',
        fact,
        confidence: 'high' as const,
        confidenceRationale: `Rationale ${tag}`,
        recordedAt: '2026-11-01T00:00:00Z',
      },
    ],
  };
}

function minimalSourceBatch(taskId: string, tag: string): unknown {
  const srcId = evidenceRecordId('source', taskId, `scout-src-${tag}`);
  return {
    taskId,
    sources: [
      {
        sourceId: srcId,
        citation: `Scout citation ${tag}`,
        publisher: 'Scout Publisher',
        authority: 'municipal-code' as const,
        retrievedOn: '2026-11-01',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// physical-services-result
// ---------------------------------------------------------------------------

describe('physical-services-result', () => {
  it('succeeds when PB-027 proposals are in the store first', async () => {
    const { w, services, assignment } = await preparedServices('ps-ingest-ok');
    appendEvidence(w.ws, services.proposals);

    const r = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'physical-services-result',
      assignment,
      result: servicesSyntheticResult(assignment),
      options: { recordedAt: PS_RECORDED_AT },
    });
    expect(r.kind).toBe('physical-services-result');
    if (r.kind !== 'physical-services-result') return;
    expect(r.adoption.evidence.repeated).toBe(false);
    expect(r.adoption.evidenceIds.length).toBeGreaterThan(0);

    const state = readEvidenceStore(w.ws, w.taskId);
    expect(state.packets.map((p) => p.packetId)).toContain(assignment.packetId);
    expect(state.evidence.some((e) => e.subjectId === WATER_FIELD)).toBe(true);
  });

  it('throws PreconditionError when PB-027 stage proposals are not yet in the store', async () => {
    const { w, assignment } = await preparedServices('ps-ingest-precond');
    expect(() =>
      ingestResearchBatch(w.ws, w.taskId, {
        kind: 'physical-services-result',
        assignment,
        result: servicesSyntheticResult(assignment),
        options: { recordedAt: PS_RECORDED_AT },
      }),
    ).toThrow(PreconditionError);
  });

  it('duplicate write is a no-op', async () => {
    const { w, services, assignment } = await preparedServices('ps-ingest-dup');
    appendEvidence(w.ws, services.proposals);
    const result = servicesSyntheticResult(assignment);

    ingestResearchBatch(w.ws, w.taskId, {
      kind: 'physical-services-result',
      assignment,
      result,
      options: { recordedAt: PS_RECORDED_AT },
    });
    const txCount = transactionFiles(w.ws).length;

    const r2 = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'physical-services-result',
      assignment,
      result,
      options: { recordedAt: PS_RECORDED_AT },
    });
    if (r2.kind !== 'physical-services-result') throw new Error('unexpected kind');
    expect(r2.adoption.evidence.repeated).toBe(true);
    expect(transactionFiles(w.ws)).toHaveLength(txCount);
  });

  it('malformed input throws without writing prior evidence', async () => {
    const { w, services } = await preparedServices('ps-ingest-bad');
    appendEvidence(w.ws, services.proposals);
    const before = readEvidenceStore(w.ws, w.taskId);

    expect(() =>
      ingestResearchBatch(w.ws, w.taskId, {
        kind: 'physical-services-result',
        assignment: { bad: true },
        result: { also: 'bad' },
        options: { recordedAt: PS_RECORDED_AT },
      }),
    ).toThrow();

    const after = readEvidenceStore(w.ws, w.taskId);
    expect(after.evidence).toEqual(before.evidence);
    expect(after.packets).toEqual(before.packets);
  });
});

// ---------------------------------------------------------------------------
// document-research-result
// ---------------------------------------------------------------------------

describe('document-research-result', () => {
  it('appends batch and stored items are readable via readEvidenceStore', async () => {
    const w = await prepareServicesWorkspace('dr-ingest-ok');

    const r = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'document-research-result',
      proposals: minimalProposalBatch(w.taskId, 'dr1'),
    });
    expect(r.kind).toBe('document-research-result');
    if (r.kind !== 'document-research-result') return;
    expect(r.repeated).toBe(false);
    expect(readEvidenceStore(w.ws, w.taskId).evidence.length).toBeGreaterThan(0);
  });

  it('duplicate write is a no-op', async () => {
    const w = await prepareServicesWorkspace('dr-ingest-dup');
    const batch = minimalProposalBatch(w.taskId, 'dr2');

    ingestResearchBatch(w.ws, w.taskId, { kind: 'document-research-result', proposals: batch });
    const txCount = transactionFiles(w.ws).length;

    const r2 = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'document-research-result',
      proposals: batch,
    });
    if (r2.kind !== 'document-research-result') throw new Error('unexpected kind');
    expect(r2.repeated).toBe(true);
    expect(transactionFiles(w.ws)).toHaveLength(txCount);
  });

  it('malformed input leaves prior evidence unchanged', async () => {
    const w = await prepareServicesWorkspace('dr-ingest-bad');
    ingestResearchBatch(w.ws, w.taskId, {
      kind: 'document-research-result',
      proposals: minimalProposalBatch(w.taskId, 'dr-good'),
    });
    const before = readEvidenceStore(w.ws, w.taskId);

    expect(() =>
      ingestResearchBatch(w.ws, w.taskId, {
        kind: 'document-research-result',
        proposals: { bad: true },
      }),
    ).toThrow();

    expect(readEvidenceStore(w.ws, w.taskId).evidence).toEqual(before.evidence);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'interrupted transaction leaves prior evidence unchanged',
    async () => {
      const w = await prepareServicesWorkspace('dr-ingest-interrupt');
      ingestResearchBatch(w.ws, w.taskId, {
        kind: 'document-research-result',
        proposals: minimalProposalBatch(w.taskId, 'dr-int-a'),
      });
      const filesBefore = transactionFiles(w.ws);
      const stateBefore = readEvidenceStore(w.ws, w.taskId);

      const txDir = transactionsDir(w.ws);
      chmodSync(txDir, 0o555);
      try {
        expect(() =>
          ingestResearchBatch(w.ws, w.taskId, {
            kind: 'document-research-result',
            proposals: minimalProposalBatch(w.taskId, 'dr-int-b'),
          }),
        ).toThrow();
      } finally {
        chmodSync(txDir, 0o755);
      }

      expect(transactionFiles(w.ws)).toEqual(filesBefore);
      expect(readEvidenceStore(w.ws, w.taskId).evidence).toEqual(stateBefore.evidence);
    },
  );
});

// ---------------------------------------------------------------------------
// planning-history-result
// ---------------------------------------------------------------------------

describe('planning-history-result', () => {
  it('appends batch and stored items are readable via readEvidenceStore', async () => {
    const w = await prepareServicesWorkspace('ph-ingest-ok');

    const r = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'planning-history-result',
      proposals: minimalProposalBatch(w.taskId, 'ph1'),
    });
    expect(r.kind).toBe('planning-history-result');
    if (r.kind !== 'planning-history-result') return;
    expect(r.repeated).toBe(false);
    expect(readEvidenceStore(w.ws, w.taskId).evidence.length).toBeGreaterThan(0);
  });

  it('duplicate write is a no-op', async () => {
    const w = await prepareServicesWorkspace('ph-ingest-dup');
    const batch = minimalProposalBatch(w.taskId, 'ph2');

    ingestResearchBatch(w.ws, w.taskId, { kind: 'planning-history-result', proposals: batch });
    const txCount = transactionFiles(w.ws).length;

    const r2 = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'planning-history-result',
      proposals: batch,
    });
    if (r2.kind !== 'planning-history-result') throw new Error('unexpected kind');
    expect(r2.repeated).toBe(true);
    expect(transactionFiles(w.ws)).toHaveLength(txCount);
  });

  it('malformed input leaves prior evidence unchanged', async () => {
    const w = await prepareServicesWorkspace('ph-ingest-bad');
    ingestResearchBatch(w.ws, w.taskId, {
      kind: 'planning-history-result',
      proposals: minimalProposalBatch(w.taskId, 'ph-good'),
    });
    const before = readEvidenceStore(w.ws, w.taskId);

    expect(() =>
      ingestResearchBatch(w.ws, w.taskId, {
        kind: 'planning-history-result',
        proposals: { bad: true },
      }),
    ).toThrow();

    expect(readEvidenceStore(w.ws, w.taskId).evidence).toEqual(before.evidence);
  });
});

// ---------------------------------------------------------------------------
// site-parcel-result (PB-065)
// ---------------------------------------------------------------------------

describe('site-parcel-result', () => {
  it('appends batch and stored items are readable via readEvidenceStore', async () => {
    const w = await prepareServicesWorkspace('sp-ingest-ok');

    const r = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'site-parcel-result',
      proposals: minimalProposalBatch(w.taskId, 'sp1'),
    });
    expect(r.kind).toBe('site-parcel-result');
    if (r.kind !== 'site-parcel-result') return;
    expect(r.repeated).toBe(false);
    expect(readEvidenceStore(w.ws, w.taskId).evidence.length).toBeGreaterThan(0);
  });

  it('duplicate write is a no-op', async () => {
    const w = await prepareServicesWorkspace('sp-ingest-dup');
    const batch = minimalProposalBatch(w.taskId, 'sp2');

    ingestResearchBatch(w.ws, w.taskId, { kind: 'site-parcel-result', proposals: batch });
    const txCount = transactionFiles(w.ws).length;

    const r2 = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'site-parcel-result',
      proposals: batch,
    });
    if (r2.kind !== 'site-parcel-result') throw new Error('unexpected kind');
    expect(r2.repeated).toBe(true);
    expect(transactionFiles(w.ws)).toHaveLength(txCount);
  });

  it('malformed input leaves prior evidence unchanged', async () => {
    const w = await prepareServicesWorkspace('sp-ingest-bad');
    ingestResearchBatch(w.ws, w.taskId, {
      kind: 'site-parcel-result',
      proposals: minimalProposalBatch(w.taskId, 'sp-good'),
    });
    const before = readEvidenceStore(w.ws, w.taskId);

    expect(() =>
      ingestResearchBatch(w.ws, w.taskId, {
        kind: 'site-parcel-result',
        proposals: { bad: true },
      }),
    ).toThrow();

    expect(readEvidenceStore(w.ws, w.taskId).evidence).toEqual(before.evidence);
  });
});

// ---------------------------------------------------------------------------
// case-scout-result
// ---------------------------------------------------------------------------

describe('case-scout-result', () => {
  it('appends proposals and surfaces ineligibleProposals in the result', async () => {
    const w = await prepareServicesWorkspace('cs-ingest-ok');
    const ineligible = [{ candidateId: 'bad-candidate', reason: 'missing retrievedOn' }];

    const r = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'case-scout-result',
      proposals: minimalSourceBatch(w.taskId, 'cs1'),
      ineligibleProposals: ineligible,
    });
    expect(r.kind).toBe('case-scout-result');
    if (r.kind !== 'case-scout-result') return;
    expect(r.repeated).toBe(false);
    expect(r.ineligibleProposals).toEqual(ineligible);
    expect(readEvidenceStore(w.ws, w.taskId).sources.length).toBeGreaterThan(0);
  });

  it('duplicate write is a no-op', async () => {
    const w = await prepareServicesWorkspace('cs-ingest-dup');
    const batch = minimalSourceBatch(w.taskId, 'cs2');

    ingestResearchBatch(w.ws, w.taskId, {
      kind: 'case-scout-result',
      proposals: batch,
      ineligibleProposals: [],
    });
    const txCount = transactionFiles(w.ws).length;

    const r2 = ingestResearchBatch(w.ws, w.taskId, {
      kind: 'case-scout-result',
      proposals: batch,
      ineligibleProposals: [],
    });
    if (r2.kind !== 'case-scout-result') throw new Error('unexpected kind');
    expect(r2.repeated).toBe(true);
    expect(transactionFiles(w.ws)).toHaveLength(txCount);
  });

  it('malformed input leaves prior evidence unchanged', async () => {
    const w = await prepareServicesWorkspace('cs-ingest-bad');
    ingestResearchBatch(w.ws, w.taskId, {
      kind: 'case-scout-result',
      proposals: minimalSourceBatch(w.taskId, 'cs-good'),
      ineligibleProposals: [],
    });
    const before = readEvidenceStore(w.ws, w.taskId);

    expect(() =>
      ingestResearchBatch(w.ws, w.taskId, {
        kind: 'case-scout-result',
        proposals: { bad: true },
        ineligibleProposals: [],
      }),
    ).toThrow();

    expect(readEvidenceStore(w.ws, w.taskId).sources).toEqual(before.sources);
  });
});

// ---------------------------------------------------------------------------
// Order independence across kinds
// ---------------------------------------------------------------------------

describe('order independence across kinds', () => {
  it('physical-services + document-research: A→B and B→A produce identical stored state', async () => {
    // Two fresh workspaces share the same taskId so evidenceRecordId yields
    // identical IDs; we append kinds in opposite order and compare stored sets.
    const psA = await preparedServices('ps-ord-ind');
    const psB = await preparedServices('ps-ord-ind'); // same taskId → same IDs
    appendEvidence(psA.w.ws, psA.services.proposals);
    appendEvidence(psB.w.ws, psB.services.proposals);

    const docBatch = minimalProposalBatch('ps-ord-ind', 'ord-doc');
    const resultA = servicesSyntheticResult(psA.assignment);
    const resultB = servicesSyntheticResult(psB.assignment);

    // A: physical-services → document-research
    ingestResearchBatch(psA.w.ws, psA.w.taskId, {
      kind: 'physical-services-result',
      assignment: psA.assignment,
      result: resultA,
      options: { recordedAt: PS_RECORDED_AT },
    });
    ingestResearchBatch(psA.w.ws, psA.w.taskId, {
      kind: 'document-research-result',
      proposals: docBatch,
    });

    // B: document-research → physical-services (reversed)
    ingestResearchBatch(psB.w.ws, psB.w.taskId, {
      kind: 'document-research-result',
      proposals: docBatch,
    });
    ingestResearchBatch(psB.w.ws, psB.w.taskId, {
      kind: 'physical-services-result',
      assignment: psB.assignment,
      result: resultB,
      options: { recordedAt: PS_RECORDED_AT },
    });

    const stateA = readEvidenceStore(psA.w.ws, psA.w.taskId);
    const stateB = readEvidenceStore(psB.w.ws, psB.w.taskId);
    expect(stateA.evidence).toEqual(stateB.evidence);
    expect(stateA.sources).toEqual(stateB.sources);
    expect(stateA.packets).toEqual(stateB.packets);
  });
});

// ---------------------------------------------------------------------------
// Helpers for new PB-039 functions
// ---------------------------------------------------------------------------

/** Write a JSON packet file into the workspace's research/packets/ directory. */
function writePacketFile(ws: string, name: string, packet: unknown): void {
  const dir = join(ws, LEAD_PACKETS_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(packet, null, 2) + '\n');
}

/** Build a minimal valid ResearchPacket for a given resolutionStatus. */
function makePacketForStatus(taskId: string, tag: string, status: string): unknown {
  const srcId = `pkt-src-${tag}`;
  const factId = `pkt-fact-${tag}`;
  const conflictId = `pkt-conflict-${tag}`;
  const questionId = `pkt-q-${tag}`;

  const src = {
    sourceId: srcId,
    citation: `Test source ${tag}`,
    publisher: 'Test Publisher',
    authority: 'municipal-code',
    retrievedOn: '2026-11-01',
  };
  const fact = {
    factId,
    value: `value-${tag}`,
    supportingPassage: `Passage ${tag}`,
    sourceId: srcId,
    claimType: 'assertion',
    derivation: 'direct-source-quotation',
  };

  const base = {
    packetVersion: 1,
    packetId: `pkt-${tag}`,
    task: {
      taskId: `task-${tag}`,
      question: `Q ${tag}`,
      jurisdictions: ['CA'],
      assignedRole: 'researcher',
      createdAt: '2026-11-01',
    },
    resolutionStatus: status,
    proposedFacts: [] as unknown[],
    sources: [] as unknown[],
    supportingPassages: [] as unknown[],
    conflicts: [] as unknown[],
    authoritiesSearched: [],
    openQuestions: [] as unknown[],
    limitations: { toolLimitations: [], inputLimitations: [] },
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: '2026-11-01',
  };

  if (status === 'evidenced') {
    return {
      ...base,
      value: `value-${tag}`,
      proposedFacts: [fact],
      sources: [src],
      supportingPassages: [{ factId, sourceId: srcId, passage: `Passage ${tag}` }],
    };
  }
  if (status === 'derived') {
    return { ...base, value: `derived-${tag}` };
  }
  if (status === 'conflicting') {
    const factId2 = `pkt-fact2-${tag}`;
    const fact2 = {
      factId: factId2,
      value: `value2-${tag}`,
      supportingPassage: `Passage2 ${tag}`,
      sourceId: srcId,
      claimType: 'assertion',
      derivation: 'direct-source-quotation',
    };
    return {
      ...base,
      catalogRowId: 'services.gas',
      proposedFacts: [fact, fact2],
      sources: [src],
      supportingPassages: [
        { factId, sourceId: srcId, passage: `Passage ${tag}` },
        { factId: factId2, sourceId: srcId, passage: `Passage2 ${tag}` },
      ],
      conflicts: [
        {
          conflictId,
          subjectId: 'services.gas',
          // evidenceIds are factIds; ingestResearchBatch maps them to stored evidence IDs
          evidenceIds: [factId, factId2],
          description: `Conflict for ${tag}`,
          recordedAt: '2026-11-01',
        },
      ],
    };
  }
  if (status === 'requires-document') {
    return {
      ...base,
      openQuestions: [
        {
          questionId,
          question: `Need document for ${tag}`,
          blocker: 'Missing document',
          raisedAt: '2026-11-01',
        },
      ],
    };
  }
  // 'not-found', 'unavailable', 'not-applicable', 'not-researched'
  return { ...base };
}

/**
 * Build a minimal EvidenceBatch with one EvidenceItem for the given subjectId
 * that carries a normalizedValue.  Used by detectAndRecordValueConflicts tests.
 */
function normalizedEvidenceBatch(
  taskId: string,
  tag: string,
  subjectId: string,
  numeric: number,
  unit: string,
): unknown {
  const srcId = evidenceRecordId('source', taskId, `src-norm-${tag}`);
  const factId = evidenceRecordId('fact', taskId, `fact-norm-${tag}`);
  const evId = evidenceRecordId('evidence', taskId, `ev-norm-${tag}`);
  const fact = {
    factId,
    value: `${numeric} ${unit}`,
    normalizedValue: { numeric, unit },
    supportingPassage: `${subjectId} = ${numeric} ${unit}`,
    sourceId: srcId,
    claimType: 'measured-quantity' as const,
    derivation: 'source-extracted-value' as const,
  };
  return {
    taskId,
    sources: [
      {
        sourceId: srcId,
        citation: `Test source ${tag}`,
        publisher: 'Test',
        authority: 'municipal-code' as const,
        retrievedOn: '2026-11-01',
      },
    ],
    evidence: [
      {
        evidenceId: evId,
        subjectId,
        fact,
        confidence: 'high' as const,
        confidenceRationale: `Test ${tag}`,
        recordedAt: '2026-11-01',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// readSavedPacketsAndIngest
// ---------------------------------------------------------------------------

describe('readSavedPacketsAndIngest', () => {
  it('ingests sources and facts from packet files', async () => {
    const w = await prepareServicesWorkspace('rsp-ingest-ok');
    const packet = makePacketForStatus(w.taskId, 'rsp-ok', 'evidenced');
    writePacketFile(w.ws, 'rsp-ok-0.json', packet);

    const result = readSavedPacketsAndIngest(w.ws, w.taskId);

    expect(result.selectedFiles).toHaveLength(1);
    expect(result.repeated).toBe(false);
    const store = readEvidenceStore(w.ws, w.taskId);
    expect(store.sources.length).toBeGreaterThan(0);
    expect(store.facts.length).toBeGreaterThan(0);
  });

  it('is idempotent: second call returns all repeated', async () => {
    const w = await prepareServicesWorkspace('rsp-ingest-dup');
    const packet = makePacketForStatus(w.taskId, 'rsp-dup', 'evidenced');
    writePacketFile(w.ws, 'rsp-dup-0.json', packet);

    readSavedPacketsAndIngest(w.ws, w.taskId);
    const txCountAfterFirst = transactionFiles(w.ws).length;

    const r2 = readSavedPacketsAndIngest(w.ws, w.taskId);
    expect(r2.repeated).toBe(true);
    expect(transactionFiles(w.ws)).toHaveLength(txCountAfterFirst);
  });

  it('malformed packet file: entire call rejected before any write', async () => {
    const w = await prepareServicesWorkspace('rsp-ingest-bad');
    // Write one valid packet and one invalid file (different field prefixes so
    // latestAttemptByField selects both).
    writePacketFile(
      w.ws,
      'rsp-valid-0.json',
      makePacketForStatus(w.taskId, 'rsp-valid', 'evidenced'),
    );
    writePacketFile(w.ws, 'rsp-malform-0.json', { bad: true }); // malformed

    expect(() => readSavedPacketsAndIngest(w.ws, w.taskId)).toThrow();
    // No transactions written since ALL-or-NOTHING parse comes first.
    expect(transactionFiles(w.ws)).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'interrupted write leaves prior evidence unchanged',
    async () => {
      const w = await prepareServicesWorkspace('rsp-ingest-interrupt');

      // Write first packet and ingest it.
      writePacketFile(
        w.ws,
        'rsp-int-a-0.json',
        makePacketForStatus(w.taskId, 'rsp-int-a', 'evidenced'),
      );
      readSavedPacketsAndIngest(w.ws, w.taskId);
      const filesBefore = transactionFiles(w.ws);
      const stateBefore = readEvidenceStore(w.ws, w.taskId);

      // Write a second packet (evidenced, so it adds new content to the combined
      // batch), then block the transactions directory.
      writePacketFile(
        w.ws,
        'rsp-int-b-0.json',
        makePacketForStatus(w.taskId, 'rsp-int-b', 'evidenced'),
      );
      const txDir = transactionsDir(w.ws);
      chmodSync(txDir, 0o555);

      try {
        // Combined batch (a + b) differs from the first ingest (a only),
        // so a new write is attempted and blocked.
        expect(() => readSavedPacketsAndIngest(w.ws, w.taskId)).toThrow();
      } finally {
        chmodSync(txDir, 0o755);
      }

      expect(transactionFiles(w.ws)).toEqual(filesBefore);
      expect(readEvidenceStore(w.ws, w.taskId).sources).toEqual(stateBefore.sources);
    },
  );

  it('returns empty result when packets directory does not exist', async () => {
    const w = await prepareServicesWorkspace('rsp-ingest-empty');
    const result = readSavedPacketsAndIngest(w.ws, w.taskId);
    expect(result.selectedFiles).toHaveLength(0);
  });

  it.each([
    'evidenced',
    'derived',
    'conflicting',
    'not-found',
    'unavailable',
    'not-applicable',
    'requires-document',
    'not-researched',
  ])('ingests packet with resolutionStatus "%s" without throwing', async (status) => {
    const w = await prepareServicesWorkspace(`rsp-status-${status}`);
    writePacketFile(w.ws, `rsp-status-0.json`, makePacketForStatus(w.taskId, status, status));
    expect(() => readSavedPacketsAndIngest(w.ws, w.taskId)).not.toThrow();
  });

  it('saved packet with explicit conflict produces ConflictRecord whose evidenceIds resolve to stored evidence with each candidate own citation', async () => {
    const w = await prepareServicesWorkspace('rsp-conflict-ev');
    writePacketFile(
      w.ws,
      'rsp-conflict-ev-0.json',
      makePacketForStatus(w.taskId, 'rsp-conflict-ev', 'conflicting'),
    );

    const result = readSavedPacketsAndIngest(w.ws, w.taskId);
    expect(result.conflicts).toHaveLength(1);
    expect(result.repeated).toBe(false);

    const store = readEvidenceStore(w.ws, w.taskId);
    expect(store.conflicts).toHaveLength(1);
    const conflict = store.conflicts[0]!;
    expect(conflict.evidenceIds).toHaveLength(2);

    // Each evidenceId must resolve to a stored EvidenceItem on the same subject.
    for (const evId of conflict.evidenceIds) {
      const item = store.evidence.find((e) => e.evidenceId === evId);
      expect(item).toBeDefined();
      expect(item!.subjectId).toBe(conflict.subjectId);
    }

    // The two items carry distinct values (each candidate's own citation).
    const values = store.evidence.map((e) => e.fact.value);
    expect(new Set(values).size).toBe(2);
  });

  it('file read order does not change result', async () => {
    // Two workspaces with the same taskId so evidenceRecordId yields identical IDs.
    const wa = await prepareServicesWorkspace('rsp-ord-ind');
    const wb = await prepareServicesWorkspace('rsp-ord-ind');

    const packetA = makePacketForStatus('rsp-ord-ind', 'rsp-oi-a', 'evidenced');
    const packetB = makePacketForStatus('rsp-ord-ind', 'rsp-oi-b', 'evidenced');

    writePacketFile(wa.ws, 'rsp-oi-a-0.json', packetA);
    writePacketFile(wa.ws, 'rsp-oi-b-0.json', packetB);
    writePacketFile(wb.ws, 'rsp-oi-a-0.json', packetA);
    writePacketFile(wb.ws, 'rsp-oi-b-0.json', packetB);

    const rA = readSavedPacketsAndIngest(wa.ws, 'rsp-ord-ind');
    const rB = readSavedPacketsAndIngest(wb.ws, 'rsp-ord-ind');

    expect(rA.batchId).toBe(rB.batchId);

    const storeA = readEvidenceStore(wa.ws, 'rsp-ord-ind');
    const storeB = readEvidenceStore(wb.ws, 'rsp-ord-ind');
    expect(storeA.sources).toEqual(storeB.sources);
    expect(storeA.facts).toEqual(storeB.facts);
  });

  it('re-reading is idempotent', async () => {
    const w = await prepareServicesWorkspace('rsp-reread-idem');
    writePacketFile(
      w.ws,
      'rsp-rr-a-0.json',
      makePacketForStatus(w.taskId, 'rsp-rr-a', 'evidenced'),
    );
    writePacketFile(
      w.ws,
      'rsp-rr-b-0.json',
      makePacketForStatus(w.taskId, 'rsp-rr-b', 'conflicting'),
    );

    const r1 = readSavedPacketsAndIngest(w.ws, w.taskId);
    const txCount = transactionFiles(w.ws).length;

    const r2 = readSavedPacketsAndIngest(w.ws, w.taskId);
    expect(r2.repeated).toBe(true);
    expect(r2.batchId).toBe(r1.batchId);
    expect(transactionFiles(w.ws)).toHaveLength(txCount);
    expect(r2.conflicts).toEqual(r1.conflicts);
  });

  it('conflict referencing unknown factId rejects entire call with nothing written', async () => {
    const w = await prepareServicesWorkspace('rsp-bad-factid');
    const knownFactId = 'pkt-fact-known';
    const unknownFactId = 'pkt-fact-unknown';
    const srcId = 'pkt-src-known';
    const badPacket = {
      packetVersion: 1,
      packetId: 'pkt-bad-factid',
      task: {
        taskId: 'task-bad-factid',
        question: 'Q',
        jurisdictions: ['CA'],
        assignedRole: 'researcher',
        createdAt: '2026-11-01',
      },
      catalogRowId: 'services.gas',
      resolutionStatus: 'conflicting',
      proposedFacts: [
        {
          factId: knownFactId,
          value: 'v',
          supportingPassage: 'p',
          sourceId: srcId,
          claimType: 'assertion',
          derivation: 'direct-source-quotation',
        },
        {
          factId: 'pkt-fact-known2',
          value: 'v2',
          supportingPassage: 'p2',
          sourceId: srcId,
          claimType: 'assertion',
          derivation: 'direct-source-quotation',
        },
      ],
      sources: [
        {
          sourceId: srcId,
          citation: 'Src',
          publisher: 'P',
          authority: 'municipal-code',
          retrievedOn: '2026-11-01',
        },
      ],
      supportingPassages: [
        { factId: knownFactId, sourceId: srcId, passage: 'p' },
        { factId: 'pkt-fact-known2', sourceId: srcId, passage: 'p2' },
      ],
      conflicts: [
        {
          conflictId: 'pkt-cid-bad',
          subjectId: 'services.gas',
          // unknownFactId is NOT in proposedFacts
          evidenceIds: [knownFactId, unknownFactId],
          description: 'Has an unknown factId',
          recordedAt: '2026-11-01',
        },
      ],
      authoritiesSearched: [],
      openQuestions: [],
      limitations: { toolLimitations: [], inputLimitations: [] },
      usage: { toolCalls: 0, elapsedMs: 0 },
      producedAt: '2026-11-01',
    };
    writePacketFile(w.ws, 'rsp-bad-factid-0.json', badPacket);

    expect(() => readSavedPacketsAndIngest(w.ws, w.taskId)).toThrow(/unknown fact id/i);
    expect(transactionFiles(w.ws)).toHaveLength(0);
  });

  it('malformed second file rejects entire call with nothing written from the first', async () => {
    const w = await prepareServicesWorkspace('rsp-mf2nd');
    writePacketFile(
      w.ws,
      'rsp-mf-first-0.json',
      makePacketForStatus(w.taskId, 'rsp-mf-first', 'evidenced'),
    );
    writePacketFile(w.ws, 'rsp-mf-second-0.json', { not: 'a valid packet' });

    expect(() => readSavedPacketsAndIngest(w.ws, w.taskId)).toThrow();
    expect(transactionFiles(w.ws)).toHaveLength(0);
  });

  it('saved-packets path never writes PB-019 output', async () => {
    const w = await prepareServicesWorkspace('rsp-no-output');
    writePacketFile(
      w.ws,
      'rsp-no-out-0.json',
      makePacketForStatus(w.taskId, 'rsp-no-out', 'evidenced'),
    );

    readSavedPacketsAndIngest(w.ws, w.taskId);

    const outputDir = join(w.ws, 'output');
    const snapshots = existsSync(outputDir)
      ? readdirSync(outputDir).filter((n) => n.startsWith('research-result-'))
      : [];
    expect(snapshots).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// detectAndRecordValueConflicts
// ---------------------------------------------------------------------------

describe('detectAndRecordValueConflicts', () => {
  it('46.8 vs 46.80 within tolerance is NOT a conflict', async () => {
    const w = await prepareServicesWorkspace('detect-no-conflict');
    appendEvidence(
      w.ws,
      normalizedEvidenceBatch(w.taskId, 'dnc-a', 'services.gas', 46.8, 'du/acre'),
    );
    appendEvidence(
      w.ws,
      normalizedEvidenceBatch(w.taskId, 'dnc-b', 'services.gas', 46.8, 'du/acre'),
    );

    const result = detectAndRecordValueConflicts(w.ws, w.taskId, '2026-11-15');
    expect(result.newConflicts).toHaveLength(0);
    expect(result.repeated).toBe(false);
    expect(readEvidenceStore(w.ws, w.taskId).conflicts).toHaveLength(0);
  });

  it('different normalized value with same unit creates a ConflictRecord', async () => {
    const w = await prepareServicesWorkspace('detect-conflict-numeric');
    appendEvidence(
      w.ws,
      normalizedEvidenceBatch(w.taskId, 'dcn-a', 'services.gas', 46.8, 'du/acre'),
    );
    appendEvidence(
      w.ws,
      normalizedEvidenceBatch(w.taskId, 'dcn-b', 'services.gas', 50.0, 'du/acre'),
    );

    const result = detectAndRecordValueConflicts(w.ws, w.taskId, '2026-11-15');
    expect(result.newConflicts).toHaveLength(1);
    expect(result.newConflicts[0]!.subjectId).toBe('services.gas');
    // Both values must appear; order depends on sorted evidenceId hashes.
    expect(result.newConflicts[0]!.description).toContain('46.8');
    expect(result.newConflicts[0]!.description).toContain('50');

    const store = readEvidenceStore(w.ws, w.taskId);
    expect(store.conflicts).toHaveLength(1);
  });

  it('incompatible units (different unit strings) produce an indeterminate ConflictRecord', async () => {
    const w = await prepareServicesWorkspace('detect-conflict-units');
    appendEvidence(w.ws, normalizedEvidenceBatch(w.taskId, 'dcu-a', 'services.gas', 10.0, 'acres'));
    appendEvidence(w.ws, normalizedEvidenceBatch(w.taskId, 'dcu-b', 'services.gas', 10.0, 'sq-ft'));

    const result = detectAndRecordValueConflicts(w.ws, w.taskId, '2026-11-15');
    expect(result.newConflicts).toHaveLength(1);
    expect(result.newConflicts[0]!.description).toMatch(/[Ii]ndeterminate|incompatible/);
    expect(readEvidenceStore(w.ws, w.taskId).conflicts).toHaveLength(1);
  });

  it('order independent: A→B and B→A produce the same ConflictRecord', async () => {
    const wa = await prepareServicesWorkspace('detect-ord-ind');
    const wb = await prepareServicesWorkspace('detect-ord-ind'); // same taskId
    const batchA = normalizedEvidenceBatch(
      'detect-ord-ind',
      'doi-a',
      'services.gas',
      10.0,
      'du/acre',
    );
    const batchB = normalizedEvidenceBatch(
      'detect-ord-ind',
      'doi-b',
      'services.gas',
      20.0,
      'du/acre',
    );

    // Workspace A: ingest A then B.
    appendEvidence(wa.ws, batchA);
    appendEvidence(wa.ws, batchB);
    const resultA = detectAndRecordValueConflicts(wa.ws, wa.taskId, '2026-11-15');

    // Workspace B: ingest B then A (reversed).
    appendEvidence(wb.ws, batchB);
    appendEvidence(wb.ws, batchA);
    const resultB = detectAndRecordValueConflicts(wb.ws, wb.taskId, '2026-11-15');

    // Same conflict IDs and evidenceIds (sorted deterministically).
    expect(resultA.newConflicts[0]!.conflictId).toBe(resultB.newConflicts[0]!.conflictId);
    expect(resultA.newConflicts[0]!.evidenceIds).toEqual(resultB.newConflicts[0]!.evidenceIds);
  });

  it('idempotent: second call with same evidence state returns repeated: true', async () => {
    const w = await prepareServicesWorkspace('detect-conflict-idem');
    appendEvidence(
      w.ws,
      normalizedEvidenceBatch(w.taskId, 'dci-a', 'services.gas', 1.0, 'du/acre'),
    );
    appendEvidence(
      w.ws,
      normalizedEvidenceBatch(w.taskId, 'dci-b', 'services.gas', 2.0, 'du/acre'),
    );

    detectAndRecordValueConflicts(w.ws, w.taskId, '2026-11-15');
    const txCountAfterFirst = transactionFiles(w.ws).length;

    const r2 = detectAndRecordValueConflicts(w.ws, w.taskId, '2026-11-15');
    expect(r2.repeated).toBe(true);
    expect(transactionFiles(w.ws)).toHaveLength(txCountAfterFirst);
  });
});

// ---------------------------------------------------------------------------
// recordConflictResolution
// ---------------------------------------------------------------------------

describe('recordConflictResolution', () => {
  it('appends a resolution record and the conflict is readable as resolved', async () => {
    const lu = await prepareLookupWorkspace('rcr-lu-ok', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });
    const luBatch = conflictingBatch(lu.taskId, 'land_use.base_zoning_code');
    appendEvidence(lu.ws, luBatch);

    const store0 = readEvidenceStore(lu.ws, lu.taskId);
    const conflict = store0.conflicts[0]!;
    expect(conflict.resolvedBy).toBeUndefined();

    const resolution = {
      resolvedBy: 'pb-039-test-agent',
      decisionBasis: 'R-1 is from a primary document; R-2 is from an outdated database.',
      resolvedAt: '2026-11-15',
      retainedCandidateIds: [conflict.evidenceIds[0]!],
    };
    const result = recordConflictResolution(lu.ws, lu.taskId, conflict.conflictId, resolution);

    expect(result.resolutionId).toBe(conflictResolutionId(lu.taskId, conflict.conflictId));
    expect(result.repeated).toBe(false);

    const store1 = readEvidenceStore(lu.ws, lu.taskId);
    // Original conflict is still open.
    const original = store1.conflicts.find((c) => c.conflictId === conflict.conflictId);
    expect(original).toBeDefined();
    expect(original!.resolvedBy).toBeUndefined();

    // Resolution record carries the resolution fields.
    const resolved = store1.conflicts.find((c) => c.conflictId === result.resolutionId);
    expect(resolved).toBeDefined();
    expect(resolved!.resolvedBy).toBe('pb-039-test-agent');
    expect(resolved!.resolvedAt).toBe('2026-11-15');
    expect(resolved!.retainedCandidateIds).toEqual([conflict.evidenceIds[0]!]);
  });

  it('retainedCandidateIds not in evidenceIds are rejected', async () => {
    const w = await prepareLookupWorkspace('rcr-bad-candidates', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });
    appendEvidence(w.ws, conflictingBatch(w.taskId, 'land_use.base_zoning_code'));

    const store = readEvidenceStore(w.ws, w.taskId);
    const conflict = store.conflicts[0]!;

    expect(() =>
      recordConflictResolution(w.ws, w.taskId, conflict.conflictId, {
        resolvedBy: 'agent',
        decisionBasis: 'basis',
        resolvedAt: '2026-11-15',
        retainedCandidateIds: ['not-in-conflict-id'],
      }),
    ).toThrow(/retainedCandidateIds not in conflict evidenceIds/);
  });

  it('resolving twice with same data is idempotent', async () => {
    const w = await prepareLookupWorkspace('rcr-idem', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });
    appendEvidence(w.ws, conflictingBatch(w.taskId, 'land_use.base_zoning_code'));

    const conflict = readEvidenceStore(w.ws, w.taskId).conflicts[0]!;
    const resolution = {
      resolvedBy: 'agent',
      decisionBasis: 'basis',
      resolvedAt: '2026-11-15',
    };

    const r1 = recordConflictResolution(w.ws, w.taskId, conflict.conflictId, resolution);
    const txCountAfterFirst = transactionFiles(w.ws).length;

    const r2 = recordConflictResolution(w.ws, w.taskId, conflict.conflictId, resolution);
    expect(r2.repeated).toBe(true);
    expect(r2.resolutionId).toBe(r1.resolutionId);
    expect(transactionFiles(w.ws)).toHaveLength(txCountAfterFirst);
  });

  it('resolving with different data for the same conflict throws collision', async () => {
    const w = await prepareLookupWorkspace('rcr-collision', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });
    appendEvidence(w.ws, conflictingBatch(w.taskId, 'land_use.base_zoning_code'));

    const conflict = readEvidenceStore(w.ws, w.taskId).conflicts[0]!;

    recordConflictResolution(w.ws, w.taskId, conflict.conflictId, {
      resolvedBy: 'agent-a',
      decisionBasis: 'basis A',
      resolvedAt: '2026-11-15',
    });

    expect(() =>
      recordConflictResolution(w.ws, w.taskId, conflict.conflictId, {
        resolvedBy: 'agent-b', // different → collision
        decisionBasis: 'basis B',
        resolvedAt: '2026-11-15',
      }),
    ).toThrow(/collision/);
  });

  it('resolution history is preserved across multiple readEvidenceStore calls', async () => {
    const w = await prepareLookupWorkspace('rcr-history', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });
    appendEvidence(w.ws, conflictingBatch(w.taskId, 'land_use.base_zoning_code'));

    const conflict = readEvidenceStore(w.ws, w.taskId).conflicts[0]!;
    const r = recordConflictResolution(w.ws, w.taskId, conflict.conflictId, {
      resolvedBy: 'history-agent',
      decisionBasis: 'historical basis',
      resolvedAt: '2026-11-15',
    });

    // Read the store a second time (fresh load from disk).
    const store2 = readEvidenceStore(w.ws, w.taskId);
    expect(store2.conflicts).toHaveLength(2);

    const original = store2.conflicts.find((c) => c.conflictId === conflict.conflictId);
    expect(original!.resolvedBy).toBeUndefined();

    const resolved = store2.conflicts.find((c) => c.conflictId === r.resolutionId);
    expect(resolved!.resolvedBy).toBe('history-agent');
    expect(resolved!.decisionBasis).toBe('historical basis');
  });

  it('throws when conflictId does not exist in the store', async () => {
    const w = await prepareLookupWorkspace('rcr-not-found', {
      requestedFieldIds: ['land_use.base_zoning_code', 'standards.max_height'],
    });
    expect(() =>
      recordConflictResolution(w.ws, w.taskId, 'nonexistent-conflict-id', {
        resolvedBy: 'agent',
        decisionBasis: 'basis',
        resolvedAt: '2026-11-15',
      }),
    ).toThrow(/conflict not found/);
  });
});
