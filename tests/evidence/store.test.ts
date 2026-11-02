import { afterEach, describe, expect, it } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendEvidence,
  EvidenceBatch,
  evidenceRecordId,
  readEvidenceStore,
} from '../../src/evidence/store.js';
import { prepareEvidenceOutput } from '../../src/evidence/prepare-output.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { canonicalJson } from '../../src/orchestration/task-artifacts.js';
import { ResearchPacket } from '../../src/schemas/research-packet.js';
import { Finding } from '../../src/schemas/finding.js';
const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-evidence-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  return EvidenceBatch.parse(
    JSON.parse(readFileSync(new URL('../fixtures/pb-021/evidence.json', import.meta.url), 'utf8')),
  );
}
function workspace(taskId = 'synthetic-evidence-task') {
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic fixture only',
    subject: { address: 'Fictional site' },
    projectContext: {},
    requestedFieldIds: ['land_use.base_zoning_code'],
    existingFindings: [],
    documents: [],
  };
  const ws = initializeStakeholderWorkspace(
    request,
    { taskId, pathBase: 'caller-input-bundle', entries: [], createdAt: '2026-10-14' },
    root(),
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return ws.workspacePath;
}
function packet() {
  const batch = fixture();
  return ResearchPacket.parse({
    packetVersion: 1,
    packetId: 'packet-1',
    task: batch.assignments[0],
    catalogRowId: 'land_use.base_zoning_code',
    resolutionStatus: 'conflicting',
    sources: batch.sources,
    proposedFacts: batch.evidence.map((e) => e.fact),
    supportingPassages: batch.evidence.map((e) => ({
      factId: e.fact.factId,
      sourceId: e.fact.sourceId,
      passage: e.fact.supportingPassage,
      locator: e.fact.supportingLocator,
    })),
    conflicts: batch.conflicts,
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: '2026-10-14',
  });
}
function preparation() {
  const batch = fixture();
  return {
    patchId: 'synthetic-patch',
    decisions: [
      {
        finding: Finding.parse({
          fieldId: 'land_use.base_zoning_code',
          status: 'conflicting',
          sourceIds: ['map', 'lookup'],
          inputFactIds: [],
          documentTypes: [],
          candidates: batch.evidence.map((e) => ({
            value: { kind: 'text', value: e.fact.value },
            sourceIds: [e.fact.sourceId],
          })),
        }),
        evidenceIds: ['e-map', 'e-lookup'],
        packetIds: [] as string[],
        valueMappings: batch.evidence.map((e) => ({
          evidenceId: e.evidenceId,
          value: { kind: 'text' as const, value: e.fact.value },
        })),
        rationale: 'Explicit synthetic text mapping; no factual verification.',
      },
    ],
  };
}
describe('evidence persistence', () => {
  it('loads all contracts and provenance without promoting proposals', () => {
    const path = workspace();
    const batch = fixture();
    batch.packets = [packet()];
    appendEvidence(path, batch);
    const state = readEvidenceStore(path, batch.taskId);
    expect(state.sources).toHaveLength(2);
    expect(state.facts).toHaveLength(2);
    expect(state.evidence).toHaveLength(2);
    expect(state.packets[0]).toEqual(packet());
    expect(state.conflicts).toEqual(batch.conflicts);
    expect(state.evidence.find((e) => e.evidenceId === 'e-map')!.fact.supportingLocator).toBe(
      'page 1',
    );
    expect(readdirSync(join(path, 'output'))).toEqual([]);
  });
  it('uses stable task-scoped IDs and retry-safe canonical batches', () => {
    expect(evidenceRecordId('source', 'one', { b: 2, a: 1 })).toBe(
      evidenceRecordId('source', 'one', { a: 1, b: 2 }),
    );
    expect(evidenceRecordId('source', 'one', { a: 1 })).not.toBe(
      evidenceRecordId('source', 'two', { a: 1 }),
    );
    const path = workspace();
    const batch = fixture();
    const first = appendEvidence(path, batch);
    batch.sources.reverse();
    batch.evidence.reverse();
    batch.sources.push(batch.sources[0]!);
    const retry = appendEvidence(path, batch);
    expect(retry.relativePath).toBe(first.relativePath);
    expect(retry.repeated).toBe(true);
    expect(readdirSync(join(path, 'evidence/store-1/transactions'))).toHaveLength(1);
  });
  it('appends another packet and retains earlier immutable bytes', () => {
    const path = workspace();
    const batch = fixture();
    const first = appendEvidence(path, batch);
    const before = readFileSync(join(path, first.relativePath));
    appendEvidence(path, { taskId: batch.taskId, packets: [packet()] });
    expect(readEvidenceStore(path, batch.taskId).packets).toHaveLength(1);
    expect(readFileSync(join(path, first.relativePath))).toEqual(before);
    expect(readEvidenceStore(path, batch.taskId).evidence).toHaveLength(2);
  });
  it.each([
    'root-task',
    'source',
    'subject',
    'conflict-reference',
    'conflict-subject',
    'packet-assignment',
    'packet-field',
    'passage',
    'public-source',
    'collision',
  ])('rejects %s and keeps prior records', (kind) => {
    const path = workspace();
    const batch = fixture();
    appendEvidence(path, batch);
    const before = canonicalJson(readEvidenceStore(path, batch.taskId));
    const bad = EvidenceBatch.parse({ taskId: batch.taskId });
    if (kind === 'root-task') bad.taskId = 'another';
    if (kind === 'source')
      bad.facts = [{ ...batch.evidence[0]!.fact, factId: 'new', sourceId: 'absent' }];
    if (kind === 'subject')
      bad.evidence = [{ ...batch.evidence[0]!, evidenceId: 'new', subjectId: 'parcel.apn' }];
    if (kind === 'conflict-reference')
      bad.conflicts = [
        { ...batch.conflicts[0]!, conflictId: 'new', evidenceIds: ['e-map', 'absent'] },
      ];
    if (kind === 'conflict-subject')
      bad.conflicts = [{ ...batch.conflicts[0]!, conflictId: 'new', subjectId: 'parcel.apn' }];
    if (kind === 'packet-assignment')
      bad.packets = [{ ...packet(), task: { ...packet().task, taskId: 'unregistered' } }];
    if (kind === 'packet-field') bad.packets = [{ ...packet(), catalogRowId: 'parcel.apn' }];
    if (kind === 'passage') {
      bad.packets = [packet()];
      bad.packets[0]!.supportingPassages[0]!.passage = 'different passage';
    }
    if (kind === 'public-source')
      bad.exportSources = [{ sourceId: 'absent', output: batch.exportSources[0]!.output }];
    if (kind === 'collision')
      bad.sources = [{ ...batch.sources[0]!, citation: 'changed citation' }];
    expect(() => appendEvidence(path, bad)).toThrow();
    expect(canonicalJson(readEvidenceStore(path, batch.taskId))).toBe(before);
  });
  it('rejects colliding records within a single batch', () => {
    const path = workspace();
    const batch = fixture();
    batch.sources.push({ ...batch.sources[0]!, publisher: 'Changed' });
    expect(() => appendEvidence(path, batch)).toThrow('collision');
    expect(readEvidenceStore(path, batch.taskId).sources).toEqual([]);
  });
  it('does not read another task or follow a store junction', () => {
    const path = workspace();
    const other = workspace('other');
    const batch = fixture();
    appendEvidence(path, batch);
    expect(() => readEvidenceStore(path, 'other')).toThrow('task mismatch');
    expect(readEvidenceStore(other, 'other').sources).toEqual([]);
    symlinkSync(join(path, 'evidence/store-1'), join(other, 'evidence/store-1'), 'junction');
    expect(() => readEvidenceStore(other, 'other')).toThrow('symbolic');
  });
  it('ignores interrupted temporary files and fails closed on an abandoned writer lock', () => {
    const path = workspace();
    const batch = fixture();
    appendEvidence(path, batch);
    writeFileSync(join(path, 'evidence/store-1/transactions/interrupted.tmp'), '{');
    expect(readEvidenceStore(path, batch.taskId).evidence).toHaveLength(2);
    writeFileSync(join(path, 'evidence/store-1/write.lock'), '');
    expect(() => appendEvidence(path, batch)).toThrow();
    expect(readEvidenceStore(path, batch.taskId).evidence).toHaveLength(2);
  });
  it('detects altered committed bytes', () => {
    const path = workspace();
    const batch = fixture();
    const saved = appendEvidence(path, batch);
    writeFileSync(join(path, saved.relativePath), '{}');
    expect(() => readEvidenceStore(path, batch.taskId)).toThrow('hash mismatch');
  });
});
describe('explicit evidence-to-output handoff', () => {
  it('prepares an evidenced value only after explicit metadata and typed value are supplied', () => {
    const path = workspace();
    const batch = fixture();
    const metadata = batch.exportSources;
    batch.conflicts = [];
    batch.evidence = batch.evidence.slice(0, 1);
    batch.exportSources = [];
    appendEvidence(path, batch);
    const input = preparation();
    const decision = input.decisions[0]!;
    decision.finding = Finding.parse({
      ...decision.finding,
      status: 'evidenced',
      value: { kind: 'text', value: 'R-4' },
      sourceIds: ['map'],
      candidates: [],
    });
    decision.evidenceIds = ['e-map'];
    decision.valueMappings = decision.valueMappings.slice(0, 1);
    expect(() => prepareEvidenceOutput(path, batch.taskId, input)).toThrow(
      'missing explicit public source metadata',
    );
    appendEvidence(path, { taskId: batch.taskId, exportSources: metadata });
    expect(prepareEvidenceOutput(path, batch.taskId, input).dossierPatches[0]!.facts[0]).toEqual(
      decision.finding,
    );
  });
  it('preserves both conflicting values, citations and separate authority metadata', () => {
    const path = workspace();
    const batch = fixture();
    appendEvidence(path, batch);
    const prepared = prepareEvidenceOutput(path, batch.taskId, preparation());
    expect(prepared.dossierPatches[0]!.facts[0]).toEqual(preparation().decisions[0]!.finding);
    expect(prepared.dossierPatches[0]!.sources.every((source) => source.primary === false)).toBe(
      true,
    );
    expect(readEvidenceStore(path, batch.taskId).exportSources[0]!.authorityLevel).toBe(
      'municipal',
    );
    expect(prepared.dossierPatches[0]!.sources[0]).not.toHaveProperty('authorityLevel');
    expect(
      JSON.parse(readFileSync(join(path, prepared.supportingPaths[0]!), 'utf8')).decisions[0]
        .rationale,
    ).toContain('no factual verification');
    expect(prepareEvidenceOutput(path, batch.taskId, preparation())).toEqual(prepared);
  });
  it('leaves absent public metadata unresolved instead of guessing primary or source type', () => {
    const path = workspace();
    const batch = fixture();
    batch.exportSources = [];
    appendEvidence(path, batch);
    expect(() => prepareEvidenceOutput(path, batch.taskId, preparation())).toThrow(
      'missing explicit public source metadata',
    );
  });
  it.each([
    'winner',
    'omit-conflict',
    'missing-value',
    'wrong-value',
    'unknown-evidence',
    'unrelated-source',
  ])('rejects unsafe conversion: %s', (kind) => {
    const path = workspace();
    const batch = fixture();
    appendEvidence(path, batch);
    const input = preparation();
    const decision = input.decisions[0]!;
    if (kind === 'winner')
      decision.finding = Finding.parse({
        ...decision.finding,
        status: 'evidenced',
        value: { kind: 'text', value: 'R-4' },
        candidates: [],
      });
    if (kind === 'omit-conflict') {
      decision.evidenceIds = ['e-map'];
      decision.valueMappings = decision.valueMappings.slice(0, 1);
    }
    if (kind === 'missing-value') decision.valueMappings = [];
    if (kind === 'wrong-value') decision.valueMappings[0]!.value.value = 'invented';
    if (kind === 'unknown-evidence') decision.evidenceIds.push('missing');
    if (kind === 'unrelated-source') decision.finding.sourceIds.push('absent');
    expect(() => prepareEvidenceOutput(path, batch.taskId, input)).toThrow();
  });
  it('exports an explicitly recorded limitation without inventing typed values or source metadata', () => {
    const path = workspace();
    const batch = fixture();
    const limitation = ResearchPacket.parse({
      ...packet(),
      packetId: 'limitation',
      resolutionStatus: 'requires-document',
      sources: [],
      proposedFacts: [],
      supportingPassages: [],
      conflicts: [],
      openQuestions: [
        {
          questionId: 'q1',
          subjectId: 'land_use.base_zoning_code',
          question: 'Supply current map',
          blocker: 'Missing document',
          requestedDocuments: ['zoning map'],
          raisedAt: '2026-10-14',
        },
      ],
    });
    appendEvidence(path, {
      taskId: batch.taskId,
      assignments: batch.assignments,
      packets: [limitation],
    });
    const finding = Finding.parse({
      fieldId: 'land_use.base_zoning_code',
      status: 'requires-document',
      sourceIds: [],
      inputFactIds: [],
      candidates: [],
      documentTypes: ['zoning map'],
      reason: 'Missing current map',
    });
    const prepared = prepareEvidenceOutput(path, batch.taskId, {
      patchId: 'limit',
      decisions: [
        {
          finding,
          evidenceIds: [],
          packetIds: ['limitation'],
          valueMappings: [],
          rationale: 'Explicit limitation from synthetic packet.',
        },
      ],
    });
    expect(prepared.dossierPatches[0]!.facts).toEqual([finding]);
  });
  it('carries authority searches from cited packets verbatim, sorted and deduplicated', () => {
    const path = workspace();
    const batch = fixture();
    const recorder = {
      name: 'Example County Recorder',
      authority: 'primary-document' as const,
      jurisdiction: 'US-CA',
      query: 'grantor-grantee index by APN',
      found: true,
    };
    const portal = {
      name: 'City of Example Planning Portal',
      authority: 'agency-database' as const,
      query: 'planning case search by address',
      found: false,
    };
    batch.packets = [
      ResearchPacket.parse({
        ...packet(),
        // An identical entry appears twice; equal entries collapse.
        authoritiesSearched: [recorder, portal, portal],
      }),
    ];
    appendEvidence(path, batch);
    const input = preparation();
    input.decisions[0]!.packetIds = [batch.packets[0]!.packetId];
    const prepared = prepareEvidenceOutput(path, batch.taskId, input);
    // Sorted by canonical JSON: "agency-database" sorts before "primary-document".
    expect(prepared.dossierPatches[0]!.authoritySearches).toEqual([{ ...portal }, { ...recorder }]);
    // The catalog's authority level attaches only when explicitly known; it is
    // never inferred from a classification or jurisdiction during preparation.
    expect(
      prepared.dossierPatches[0]!.authoritySearches.every((s) => s.authorityLevel === undefined),
    ).toBe(true);
    expect(prepared.dossierPatches[0]!.controls).toEqual([]);
    expect(prepareEvidenceOutput(path, batch.taskId, input)).toEqual(prepared);
  });
  it('emits empty authority searches and controls when no packet records searches', () => {
    const path = workspace();
    const batch = fixture();
    appendEvidence(path, batch);
    const prepared = prepareEvidenceOutput(path, batch.taskId, preparation());
    expect(prepared.dossierPatches[0]!.authoritySearches).toEqual([]);
    expect(prepared.dossierPatches[0]!.controls).toEqual([]);
  });
});
