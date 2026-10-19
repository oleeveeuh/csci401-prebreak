import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import {
  FIELD_COVERAGE_FILE,
  readFieldCoverage,
  saveFieldCoverage,
  transitionField,
} from '../../src/orchestration/field-coverage.js';
import { LEAD_PACKETS_DIR, loadLeadState } from '../../src/orchestration/lead-state.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import type { ResearchPacket } from '../../src/schemas/research-packet.js';
import { ResearchRequest } from '../../src/schemas/research-request.js';

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const sponsorRequest = () => ResearchRequest.parse(readJson('examples/sponsor/input.example.json'));
const writeJson = (path: string, value: unknown) =>
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

const roots: string[] = [];
const newRoot = () => {
  const path = mkdtempSync(join(tmpdir(), 'prebreak-lead-state-test-'));
  roots.push(path);
  return path;
};
afterEach(() => {
  for (const path of roots.splice(0)) {
    const rel = relative(resolve(tmpdir()), resolve(path));
    if (isAbsolute(rel) || !/^prebreak-lead-state-test-[^\\/]+$/.test(rel)) {
      throw new Error('unsafe test cleanup');
    }
    rmSync(path, { recursive: true, force: true });
  }
});

/** A real PB-010 workspace; the request's documents are absent, so PB-009 marks them unavailable. */
function stakeholderWorkspace(request = sponsorRequest()): string {
  const manifest = buildDocumentManifestFromDocuments(
    {
      taskId: request.taskId,
      documents: request.documents.map(({ id, name, path }) => ({ id, name, path })),
    },
    newRoot(),
  );
  if (!manifest.ok) throw new Error('manifest build failed');
  const workspace = initializeStakeholderWorkspace(request, manifest.manifest, newRoot());
  if (!workspace.ok) throw new Error('workspace initialization failed');
  return workspace.workspacePath;
}

/** A minimal valid packet: no research done, so no facts or sources. */
function notResearchedPacket(fieldId: string): ResearchPacket {
  const at = '2026-10-17T00:00:00.000Z';
  return {
    packetVersion: 1,
    packetId: `packet-${fieldId}`,
    task: {
      taskId: `task-${fieldId}`,
      catalogRowId: fieldId,
      question: `Research ${fieldId}`,
      jurisdictions: ['unresolved'],
      assignedRole: 'document-scout',
      createdAt: at,
    },
    catalogRowId: fieldId,
    resolutionStatus: 'not-researched',
    proposedFacts: [],
    sources: [],
    supportingPassages: [],
    conflicts: [],
    authoritiesSearched: [],
    openQuestions: [],
    limitations: { toolLimitations: ['test packet'], inputLimitations: [] },
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: at,
  };
}

function expectError(workspace: string, code: string, message: RegExp) {
  const result = loadLeadState(workspace);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors.map((issue) => issue.code)).toContain(code);
  expect(result.errors.map((issue) => issue.message).join('\n')).toMatch(message);
}

describe('loadLeadState', () => {
  it('loads a fresh PB-010 workspace and creates its coverage', () => {
    const workspace = stakeholderWorkspace();
    expect(existsSync(join(workspace, FIELD_COVERAGE_FILE))).toBe(false);

    const result = loadLeadState(workspace);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { state } = result;
    const request = sponsorRequest();
    expect(state.taskId).toBe(request.taskId);
    expect(state.request).toEqual(request);
    expect(state.manifest.taskId).toBe(request.taskId);
    expect(state.coverage.records.map((record) => record.fieldId)).toEqual(
      request.requestedFieldIds,
    );
    expect(state.coverage.records.every((record) => record.state === 'pending')).toBe(true);
    expect(state.openQuestions).toEqual({ taskId: request.taskId, questions: [] });
    expect(state.packets).toEqual([]);
    expect(existsSync(join(workspace, FIELD_COVERAGE_FILE))).toBe(true);
  });

  it('reads saved coverage on later calls instead of recreating it', () => {
    const workspace = stakeholderWorkspace();
    expect(loadLeadState(workspace).ok).toBe(true);
    const fieldId = sponsorRequest().requestedFieldIds[0]!;
    saveFieldCoverage(
      workspace,
      transitionField(readFieldCoverage(workspace), fieldId, 'assigned'),
    );

    const result = loadLeadState(workspace);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.coverage.records[0]).toMatchObject({ fieldId, state: 'assigned' });
  });

  it('loads packets accepted on earlier calls, sorted by file name', () => {
    const workspace = stakeholderWorkspace();
    const [first, second] = sponsorRequest().requestedFieldIds;
    mkdirSync(join(workspace, LEAD_PACKETS_DIR), { recursive: true });
    writeJson(join(workspace, LEAD_PACKETS_DIR, 'b-1.json'), notResearchedPacket(second!));
    writeJson(join(workspace, LEAD_PACKETS_DIR, 'a-1.json'), notResearchedPacket(first!));
    writeFileSync(join(workspace, LEAD_PACKETS_DIR, 'notes.txt'), 'not a packet');

    const result = loadLeadState(workspace);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.packets.map((saved) => saved.file)).toEqual([
      `${LEAD_PACKETS_DIR}/a-1.json`,
      `${LEAD_PACKETS_DIR}/b-1.json`,
    ]);
    expect(result.state.packets[0]!.packet.catalogRowId).toBe(first);
  });

  it('rejects an invalid workspace without creating coverage', () => {
    const workspace = stakeholderWorkspace();
    rmSync(join(workspace, 'inputs/document-manifest.json'));
    expectError(workspace, 'invalid-workspace', /missing inputs\/document-manifest\.json/);
    expect(existsSync(join(workspace, FIELD_COVERAGE_FILE))).toBe(false);
  });

  it('returns a structured error for a path that is not a workspace', () => {
    expectError(join(newRoot(), 'does-not-exist'), 'invalid-workspace', /missing workspace\.json/);
  });

  it('rejects corrupt coverage', () => {
    const workspace = stakeholderWorkspace();
    expect(loadLeadState(workspace).ok).toBe(true);
    writeFileSync(join(workspace, FIELD_COVERAGE_FILE), '{"coverageVersion": 2}\n');
    expectError(workspace, 'invalid-coverage', /./);
  });

  it('rejects open questions that do not parse or belong to another task', () => {
    const workspace = stakeholderWorkspace();
    const path = join(workspace, 'plan/open-questions.json');
    writeJson(path, { taskId: sponsorRequest().taskId, questions: [{ question: 'incomplete' }] });
    expectError(workspace, 'invalid-state', /questions/);
    writeJson(path, { taskId: 'another-task', questions: [] });
    expectError(workspace, 'invalid-state', /open questions task identity mismatch/);
  });

  it('rejects a saved packet that does not parse, naming the file', () => {
    const workspace = stakeholderWorkspace();
    mkdirSync(join(workspace, LEAD_PACKETS_DIR), { recursive: true });
    writeJson(join(workspace, LEAD_PACKETS_DIR, 'bad-1.json'), { packetVersion: 1 });
    const result = loadLeadState(workspace);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatchObject({
      code: 'invalid-state',
      path: [`${LEAD_PACKETS_DIR}/bad-1.json`],
    });
  });
});
