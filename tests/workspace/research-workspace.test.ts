import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  EXISTING_FINDINGS_HANDLING,
  initializeResearchWorkspace,
  inspectResearchWorkspace,
  researchWorkspaceDirectory,
} from '../../src/orchestration/research-workspace.js';
import { inspectWorkspace } from '../../src/orchestration/workspace-initializer.js';
import {
  requestedFieldLookup,
  ResearchRequest,
  parseOutput,
  getField,
  sponsorContractPath,
} from '../../src/schemas/index.js';

const example = ResearchRequest.parse(
  JSON.parse(readFileSync('examples/sponsor/input.example.json', 'utf8')),
);
const catalog = requestedFieldLookup;
const roots: string[] = [];
const root = () => {
  const path = mkdtempSync(join(tmpdir(), 'prebreak-research-test-'));
  roots.push(path);
  return path;
};
afterEach(() => {
  for (const path of roots.splice(0)) {
    // Resolve and bound every recursive cleanup to this test's temp directory.
    const rel = relative(resolve(tmpdir()), resolve(path));
    if (isAbsolute(rel) || !/^prebreak-research-test-[^\\/]+$/.test(rel))
      throw new Error('unsafe test cleanup');
    rmSync(path, { recursive: true, force: true });
  }
});
const read = (workspace: string, file: string) =>
  JSON.parse(readFileSync(join(workspace, file), 'utf8'));

describe('research workspace intake', () => {
  it('initializes without an injected catalog using PB-005 by default', () => {
    const { workspacePath } = initializeResearchWorkspace(example, root());
    expect(inspectResearchWorkspace(workspacePath).valid).toBe(true);
    expect(read(workspacePath, 'coverage/field-lookup.json')).toMatchObject({
      id: catalog.catalogId,
      version: catalog.catalogVersion,
      fieldCount: 139,
    });
  });

  it('persists the sponsor request, scopes five fields and leaves all research unattempted', () => {
    const result = initializeResearchWorkspace(example, root(), catalog, {
      now: () => new Date(0),
    });
    expect(read(result.workspacePath, 'inputs/research-request.json')).toEqual(example);
    expect(read(result.workspacePath, 'workspace.json')).toEqual({
      formatVersion: 'research-engine-1',
      taskId: example.taskId,
      createdAt: '1970-01-01T00:00:00.000Z',
    });
    expect(read(result.workspacePath, 'plan/research-state.json')).toMatchObject({
      taskId: example.taskId,
      requestedFieldIds: example.requestedFieldIds,
      attemptedFieldIds: [],
      remainingFieldIds: example.requestedFieldIds,
    });
    expect(read(result.workspacePath, 'coverage/field-lookup.json').fields).toHaveLength(139);
    expect(inspectResearchWorkspace(result.workspacePath)).toMatchObject({
      valid: true,
      missing: [],
      errors: [],
      taskId: example.taskId,
    });
    // The old mock lead must not silently consume the new intake format.
    expect(inspectWorkspace(result.workspacePath).valid).toBe(false);
  });

  it('never promotes supplied location information into resolved facts', () => {
    const { workspacePath } = initializeResearchWorkspace(example, root(), catalog);
    const context = read(workspacePath, 'inputs/resolved-site-context.json');
    expect(context.taskId).toBe(example.taskId);
    for (const [key, value] of Object.entries(context)) {
      if (key !== 'taskId') expect(value, key).toBeNull();
    }
  });

  it('preserves schema-validated prior findings without marking their fields completed', () => {
    const existingFindings = [
      {
        fieldId: 'parcel.apn',
        status: 'evidenced',
        value: { kind: 'text', value: '0123-456-789' },
        sourceIds: ['county-assessor'],
        inputFactIds: [],
        candidates: [],
        documentTypes: [],
      },
    ];
    const { workspacePath } = initializeResearchWorkspace(
      { ...example, existingFindings },
      root(),
      catalog,
    );
    expect(read(workspacePath, 'inputs/research-request.json').existingFindings).toEqual(
      existingFindings,
    );
    expect(read(workspacePath, 'plan/research-state.json')).toMatchObject({
      remainingFieldIds: example.requestedFieldIds,
      existingFindingsHandling: EXISTING_FINDINGS_HANDLING,
    });
  });

  it('persists supplied finding text byte-for-byte, without schema trimming', () => {
    // PB-004's Finding schema trims text; the workspace must not. Supplied
    // whitespace survives into inputs/research-request.json even though the
    // same findings pass validation only after that schema's trimming.
    const existingFindings = [
      {
        fieldId: ' parcel.apn ',
        status: 'evidenced',
        value: { kind: 'text', value: ' 0123-456-789 ' },
        sourceIds: [' county-assessor '],
        inputFactIds: [],
        candidates: [],
        documentTypes: [' assessor-pdf '],
      },
    ];
    const { workspacePath } = initializeResearchWorkspace(
      { ...example, existingFindings },
      root(),
      catalog,
    );
    expect(read(workspacePath, 'inputs/research-request.json').existingFindings).toEqual(
      existingFindings,
    );
  });

  it('rejects malformed prior findings before creating a workspace', () => {
    const path = root();
    const request = {
      ...example,
      existingFindings: [{ fieldId: 'parcel.apn', status: 'made-up' }],
    };
    expect(() => initializeResearchWorkspace(request, path, catalog)).toThrow();
    expect(readdirSync(path)).toEqual([]);
  });

  it('registers references without requiring or claiming the missing sponsor PDF', () => {
    const { workspacePath } = initializeResearchWorkspace(example, root(), catalog);
    expect(read(workspacePath, 'inputs/document-references.json')).toEqual({
      taskId: example.taskId,
      pathBase: 'caller-input-bundle',
      documents: example.documents.map((reference) => ({ reference, status: 'reference-only' })),
    });
    expect(readdirSync(join(workspacePath, 'evidence'))).toEqual([]);
    expect(readdirSync(join(workspacePath, 'output'))).toEqual([]);
  });

  it.each([
    [{ requestedFieldIds: ['unknown.field'] }, /unknown field ID/],
    [{ subject: { apn: 123 } }, /apn/],
    [{ requestedFieldIds: ['parcel.apn', 'parcel.apn'] }, /duplicate field ID/],
  ])('rejects invalid input before creating a workspace: %j', (changes, error) => {
    const path = root();
    expect(() => initializeResearchWorkspace({ ...example, ...changes }, path, catalog)).toThrow(
      error,
    );
    expect(readdirSync(path)).toEqual([]);
  });

  it('refuses to overwrite or reset a prior workspace', () => {
    const path = root();
    const { workspacePath } = initializeResearchWorkspace(example, path, catalog);
    const file = join(workspacePath, 'plan/research-state.json');
    writeFileSync(file, 'preserve this progress');
    expect(() => initializeResearchWorkspace(example, path, catalog)).toThrow(/already exists/);
    expect(readFileSync(file, 'utf8')).toBe('preserve this progress');
  });

  it('keeps opaque task IDs intact without treating them as filesystem paths', () => {
    const path = root();
    const taskId = '../../CON:other';
    const { workspacePath } = initializeResearchWorkspace({ ...example, taskId }, path, catalog);
    expect(relative(path, workspacePath)).toMatch(/^task-[a-f0-9]{64}$/);
    expect(read(workspacePath, 'workspace.json').taskId).toBe(taskId);
    expect(researchWorkspaceDirectory('A')).not.toBe(researchWorkspaceDirectory('a'));
  });

  it('rejects relative and traversing roots', () => {
    expect(() => initializeResearchWorkspace(example, 'relative', catalog)).toThrow(/absolute/);
    expect(() => initializeResearchWorkspace(example, `${root()}/../escape`, catalog)).toThrow(
      /\.\./,
    );
  });

  it('detects incomplete initialization, invalid JSON and wrong format', () => {
    expect(inspectResearchWorkspace(root()).valid).toBe(false);
    const { workspacePath } = initializeResearchWorkspace(example, root(), catalog);
    writeFileSync(
      join(workspacePath, 'workspace.json'),
      JSON.stringify({ formatVersion: '2', taskId: example.taskId }),
    );
    expect(inspectResearchWorkspace(workspacePath).errors).toContain(
      'workspace format or task identity mismatch',
    );
    writeFileSync(join(workspacePath, 'inputs/research-request.json'), '{');
    expect(inspectResearchWorkspace(workspacePath).valid).toBe(false);
  });

  it('does not trust a saved request and snapshot that both introduce an unknown field', () => {
    const { workspacePath } = initializeResearchWorkspace(example, root());
    const file = 'coverage/field-lookup.json';
    const snapshot = read(workspacePath, file);
    snapshot.fields[0].id = 'invented.field';
    writeFileSync(join(workspacePath, file), JSON.stringify(snapshot));
    writeFileSync(
      join(workspacePath, 'inputs/research-request.json'),
      JSON.stringify({ ...example, requestedFieldIds: ['invented.field'] }),
    );
    expect(inspectResearchWorkspace(workspacePath)).toMatchObject({
      valid: false,
      errors: [expect.stringContaining('loaded PB-005 catalog')],
    });
  });

  it('rejects a snapshot from a different catalog version instead of silently accepting drift', () => {
    const { workspacePath } = initializeResearchWorkspace(example, root());
    const snapshot = read(workspacePath, 'coverage/field-lookup.json');
    snapshot.version += 1;
    writeFileSync(join(workspacePath, 'coverage/field-lookup.json'), JSON.stringify(snapshot));
    expect(inspectResearchWorkspace(workspacePath).valid).toBe(false);
  });

  it('connects the sponsor request to PB-004 result validation through the same catalog', () => {
    const { workspacePath } = initializeResearchWorkspace(example, root());
    const saved = read(workspacePath, 'inputs/research-request.json');
    const output = parseOutput(
      JSON.parse(readFileSync(sponsorContractPath('output.example.json'), 'utf8')),
    );
    expect(new Set([...output.attemptedFieldIds, ...output.remainingFieldIds])).toEqual(
      new Set(saved.requestedFieldIds),
    );
    for (const patch of output.dossierPatches) {
      for (const fact of patch.facts) {
        expect(saved.requestedFieldIds).toContain(fact.fieldId);
        expect(getField(fact.fieldId)).toBeDefined();
      }
    }
    expect(output.dossierPatches[0]!.facts.map((fact) => fact.status)).toContain('conflicting');
    // Parsing the supplied fictional output does not manufacture a research run.
    expect(read(workspacePath, 'plan/research-state.json').attemptedFieldIds).toEqual([]);
    expect(readdirSync(join(workspacePath, 'output'))).toEqual([]);
  });
});
