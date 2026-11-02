import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildResearchResult,
  readResearchResult,
  saveResearchResult,
} from '../../src/output/research-result.js';
import {
  createFieldCoverage,
  initializeFieldCoverage,
  saveFieldCoverage,
} from '../../src/orchestration/field-coverage.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { artifactHash, canonicalJson } from '../../src/orchestration/task-artifacts.js';
import { parseResearchRequest } from '../../src/schemas/research-request.js';
import { parseOutput } from '../../src/schemas/output.js';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../fixtures/pb-006/${name}.json`, import.meta.url), 'utf8'));
/** Overwrite a finding's value in tests without narrowing its status union. */
const setValue = (finding: unknown, value: unknown) => {
  (finding as { value: unknown }).value = value;
};
function setup(name = 'result-valid-sponsor-partial') {
  const output = parseOutput(fixture(name));
  const request = parseResearchRequest({
    ...fixture('request-valid-no-documents'),
    requestedFieldIds: [...output.attemptedFieldIds, ...output.remainingFieldIds],
  });
  const coverage = createFieldCoverage(request);
  for (const record of coverage.records) {
    const fact = output.dossierPatches
      .flatMap((p) => p.facts)
      .find((f) => f.fieldId === record.fieldId);
    if (fact) {
      record.state = 'completed';
      record.findingStatus = fact.status;
    }
  }
  const prepared = {
    taskId: request.taskId,
    summary: output.summary,
    dossierPatches: output.dossierPatches,
    supportingPaths: output.supportingPaths,
  };
  return { request, coverage, prepared, output };
}
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace() {
  const data = setup();
  const root = mkdtempSync(join(tmpdir(), 'prebreak-result-'));
  roots.push(root);
  const result = initializeStakeholderWorkspace(
    data.request,
    {
      taskId: data.request.taskId,
      pathBase: 'caller-input-bundle',
      entries: [],
      createdAt: '2026-10-14T00:00:00Z',
    },
    root,
  );
  if (!result.ok) throw new Error(JSON.stringify(result));
  initializeFieldCoverage(result.workspacePath);
  saveFieldCoverage(result.workspacePath, data.coverage);
  return { ...data, path: result.workspacePath };
}
describe('research result assembly', () => {
  it.each([
    'result-valid-sponsor-partial',
    'result-valid-synthetic-complete',
    'result-valid-conflicting-finding',
  ])('retains all findings and citations: %s', (name) => {
    const { request, coverage, prepared, output } = setup(name);
    expect(buildResearchResult(request, coverage, prepared)).toEqual(output);
    expect(canonicalJson(buildResearchResult(request, coverage, prepared))).toBe(
      canonicalJson(buildResearchResult(request, coverage, prepared)),
    );
  });
  it('exports empty progress and internal attempts only as remaining scope', () => {
    const { request, prepared } = setup();
    const coverage = createFieldCoverage(request);
    coverage.records[0]!.state = 'attempted';
    const output = buildResearchResult(request, coverage, { ...prepared, dossierPatches: [] });
    expect(output.attemptedFieldIds).toEqual([]);
    expect(output.remainingFieldIds).toEqual(request.requestedFieldIds);
  });
  it.each([
    'task',
    'scope',
    'metadata',
    'catalog',
    'status',
    'missing-fact',
    'unfinished',
    'duplicate-patch',
    'source-collision',
    'candidate-citation',
    'unsafe-path',
    'internal-status',
  ])('rejects cross-component mismatch: %s', (kind) => {
    const { request, coverage, prepared } = setup();
    if (kind === 'task') prepared.taskId = 'other';
    if (kind === 'scope') coverage.records.pop();
    if (kind === 'metadata') coverage.records[0]!.domain = 'title';
    if (kind === 'catalog') coverage.catalog.version++;
    if (kind === 'status') coverage.records[0]!.findingStatus = 'not-found';
    if (kind === 'missing-fact') prepared.dossierPatches[0]!.facts.shift();
    if (kind === 'unfinished') {
      coverage.records[0]!.state = 'pending';
      delete coverage.records[0]!.findingStatus;
    }
    if (kind === 'duplicate-patch')
      prepared.dossierPatches.push({ ...prepared.dossierPatches[0]!, facts: [] });
    if (kind === 'source-collision')
      prepared.dossierPatches.push({
        ...prepared.dossierPatches[0]!,
        id: 'second',
        facts: [],
        sources: [{ ...prepared.dossierPatches[0]!.sources[0]!, title: 'changed' }],
      });
    if (kind === 'candidate-citation') prepared.dossierPatches[0]!.facts[1]!.sourceIds = [];
    if (kind === 'unsafe-path') prepared.supportingPaths = ['../escape'];
    if (kind === 'internal-status')
      Object.assign(prepared.dossierPatches[0]!.facts[0]!, { status: 'not-researched' });
    expect(() => buildResearchResult(request, coverage, prepared)).toThrow();
  });
  it('rejects unrequested output and dangling citations through the existing validator', () => {
    const { request, coverage, prepared } = setup();
    prepared.dossierPatches[0]!.facts[0]!.sourceIds = ['missing'];
    expect(() => buildResearchResult(request, coverage, prepared)).toThrow('unknown source');
    prepared.dossierPatches[0]!.facts[0]!.fieldId = 'parcel.county';
    expect(() => buildResearchResult(request, coverage, prepared)).toThrow('attemptedFieldIds');
  });
  it('saves and reloads immutable snapshots with idempotent retries and intact inputs', () => {
    const { path, request, prepared, output } = workspace();
    const before = readFileSync(join(path, 'inputs/research-request.json'));
    const saved = saveResearchResult(path, prepared);
    expect(readResearchResult(path, request.taskId, saved.relativePath)).toEqual(output);
    expect(saveResearchResult(path, prepared).path).toBe(saved.path);
    const later = saveResearchResult(path, {
      ...prepared,
      summary: 'Another summary, same evidence.',
    });
    expect(later.path).not.toBe(saved.path);
    expect(readResearchResult(path, request.taskId, saved.relativePath)).toEqual(output);
    expect(readFileSync(join(path, 'inputs/research-request.json'))).toEqual(before);
    writeFileSync(saved.path, '{}');
    expect(() => readResearchResult(path, request.taskId, saved.relativePath)).toThrow(
      'hash mismatch',
    );
  });
  it('refuses wrong workspaces and nonexistent supporting artifacts', () => {
    const { path, prepared } = workspace();
    expect(() => saveResearchResult(path, { ...prepared, taskId: 'other' })).toThrow(
      'task mismatch',
    );
    expect(() =>
      saveResearchResult(path, { ...prepared, supportingPaths: ['research/missing.json'] }),
    ).toThrow();
  });
});

describe('snapshot format versions (PB-042)', () => {
  it('saves finalized research-result-2 envelopes and rejects provisional values', () => {
    const { path, request, coverage, prepared } = workspace();
    const saved = saveResearchResult(path, prepared);
    const envelope = JSON.parse(readFileSync(saved.path, 'utf8'));
    expect(envelope.formatVersion).toBe('research-result-2');
    expect(saved.relativePath).toMatch(/^output\/research-result-[a-f0-9]{64}\.json$/);
    // A provisional-era blank text value is no longer writable.
    const provisional = structuredClone(prepared);
    setValue(provisional.dossierPatches[0]!.facts[0], { kind: 'text', value: ' ' });
    expect(() => saveResearchResult(path, provisional)).toThrow();
    expect(() => buildResearchResult(request, coverage, provisional)).toThrow();
  });

  it('reads a legacy research-result-1 snapshot under its own provisional rules', () => {
    const { path, request, coverage, output } = workspace();
    const legacyPatch = structuredClone(output.dossierPatches[0]!);
    setValue(legacyPatch.facts[0], { kind: 'text', value: ' ' });
    // Provisional-era collections carried any JSON; the legacy reader returns
    // them verbatim (its static type describes only the finalized shape).
    (legacyPatch as { authoritySearches: unknown[] }).authoritySearches = [
      { anything: 'goes', found: 'not a boolean' },
    ];
    const legacyOutput = { ...output, dossierPatches: [legacyPatch] };
    const legacySnapshot = {
      formatVersion: 'research-result-1',
      taskId: request.taskId,
      requestSha256: artifactHash(canonicalJson(request)),
      coverage,
      output: legacyOutput,
    };
    const bytes = canonicalJson(legacySnapshot);
    const relativePath = `output/research-result-${artifactHash(bytes)}.json`;
    writeFileSync(join(path, relativePath), bytes);
    const reread = readResearchResult(path, request.taskId, relativePath);
    expect(reread).toEqual(legacyOutput);
    // The legacy file is never rewritten or upgraded.
    expect(readFileSync(join(path, relativePath), 'utf8')).toBe(bytes);
    expect(readResearchResult(path, request.taskId, relativePath)).toEqual(legacyOutput);
  });

  it('refuses a finalized research-result-2 snapshot carrying a provisional value', () => {
    const { path, request, coverage, output } = workspace();
    const patch = structuredClone(output.dossierPatches[0]!);
    setValue(patch.facts[0], { kind: 'text', value: ' ' });
    for (const formatVersion of ['research-result-1', 'research-result-2']) {
      const snapshot = {
        formatVersion,
        taskId: request.taskId,
        requestSha256: artifactHash(canonicalJson(request)),
        coverage,
        output: { ...output, dossierPatches: [patch] },
      };
      const bytes = canonicalJson(snapshot);
      const relativePath = `output/research-result-${artifactHash(bytes)}.json`;
      writeFileSync(join(path, relativePath), bytes);
      if (formatVersion === 'research-result-1') {
        expect(readResearchResult(path, request.taskId, relativePath)).toBeDefined();
      } else {
        expect(() => readResearchResult(path, request.taskId, relativePath)).toThrow();
      }
    }
  });

  it('rejects an unknown snapshot format version without reading further', () => {
    const { path, request, coverage, output } = workspace();
    const snapshot = {
      formatVersion: 'research-result-0',
      taskId: request.taskId,
      requestSha256: artifactHash(canonicalJson(request)),
      coverage,
      output,
    };
    const bytes = canonicalJson(snapshot);
    const relativePath = `output/research-result-${artifactHash(bytes)}.json`;
    writeFileSync(join(path, relativePath), bytes);
    expect(() => readResearchResult(path, request.taskId, relativePath)).toThrow(
      'unknown result snapshot format version',
    );
  });
});
