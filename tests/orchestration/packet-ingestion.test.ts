/**
 * PB-039: packet-ingestion orchestration tests.
 *
 * All tests run offline with no network or model access; stage output comes from
 * the same scripted fixture resolvers used by land-use-adopt.test.ts.
 */
import { chmodSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evidenceRecordId, readEvidenceStore } from '../../src/evidence/store.js';
import { buildLandUseAssignment } from '../../src/orchestration/land-use-assembly.js';
import type { LandUseAssignment } from '../../src/orchestration/land-use.js';
import {
  ingestResearchBatch,
  PreconditionError,
} from '../../src/orchestration/packet-ingestion.js';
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

afterEach(cleanupLookupWorkspaces);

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
