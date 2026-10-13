import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  COVERAGE_TRANSITIONS,
  coverageFieldLists,
  createFieldCoverage,
  FIELD_COVERAGE_FILE,
  FieldCoverageError,
  initializeFieldCoverage,
  markUnfinishedRemaining,
  readFieldCoverage,
  saveFieldCoverage,
  transitionField,
} from '../../src/orchestration/field-coverage.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import {
  initializeStakeholderWorkspace,
  inspectStakeholderWorkspace,
} from '../../src/orchestration/stakeholder-workspace.js';
import { COVERAGE_STATES, type FieldCoverage } from '../../src/schemas/field-coverage.js';
import { fieldCatalog, getField } from '../../src/schemas/field-catalog.js';
import { parseOutput, type ResearchOutput } from '../../src/schemas/output.js';
import { ResearchRequest } from '../../src/schemas/research-request.js';

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const sponsorRequest = () => ResearchRequest.parse(readJson('examples/sponsor/input.example.json'));
const sponsorOutput = () => readJson('examples/sponsor/output.example.json') as ResearchOutput;
const fixtureRequest = (name: string) =>
  ResearchRequest.parse(readJson(`tests/fixtures/pb-006/${name}.json`));

function codeOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(FieldCoverageError);
    return (error as FieldCoverageError).code;
  }
  return expect.unreachable('expected FieldCoverageError');
}

describe('createFieldCoverage', () => {
  it('creates one record per requested field: coverage count equals requestedFieldIds length', () => {
    for (const request of [
      sponsorRequest(),
      fixtureRequest('request-valid-sponsor'),
      fixtureRequest('request-valid-no-documents'),
    ]) {
      const coverage = createFieldCoverage(request);
      expect(coverage.records).toHaveLength(request.requestedFieldIds.length);
      expect(coverage.records.map((record) => record.fieldId)).toEqual(request.requestedFieldIds);
    }
  });

  it('copies each field’s domain and value kind from the catalog', () => {
    for (const record of createFieldCoverage(sponsorRequest()).records) {
      const field = getField(record.fieldId)!;
      expect(record).toMatchObject({ domain: field.domain, valueKind: field.valueKind });
    }
  });

  it('records the catalog it used and the task', () => {
    const coverage = createFieldCoverage(sponsorRequest());
    expect(coverage.taskId).toBe(sponsorRequest().taskId);
    expect(coverage.catalog).toEqual({ id: fieldCatalog.id, version: fieldCatalog.version });
  });

  it('never creates a record for an unrequested field', () => {
    const request = fixtureRequest('request-valid-no-documents');
    const tracked = new Set(createFieldCoverage(request).records.map((r) => r.fieldId));
    const unrequested = fieldCatalog.fields.filter(
      (f) => !request.requestedFieldIds.includes(f.id),
    );
    expect(unrequested.length).toBe(fieldCatalog.fieldCount - request.requestedFieldIds.length);
    for (const field of unrequested) expect(tracked.has(field.id)).toBe(false);
  });

  it('starts every field pending', () => {
    for (const record of createFieldCoverage(sponsorRequest()).records) {
      expect(record.state).toBe('pending');
      expect(record.findingStatus).toBeUndefined();
    }
  });

  it('keeps a field with an existing finding pending and notes its status', () => {
    const output = sponsorOutput();
    const findings = output.dossierPatches.flatMap((patch) => patch.facts);
    const apn = findings.find((fact) => fact.fieldId === 'parcel.apn')!;
    const request = ResearchRequest.parse({
      ...sponsorRequest(),
      requestedFieldIds: ['parcel.apn', 'title.easements'],
      // The second finding is for a field this request doesn't ask for.
      existingFindings: [
        apn,
        findings.find((fact) => fact.fieldId === 'land_use.base_zoning_code'),
      ],
    });
    const coverage = createFieldCoverage(request);
    expect(coverage.records).toEqual([
      {
        fieldId: 'parcel.apn',
        domain: 'parcel',
        valueKind: getField('parcel.apn')!.valueKind,
        state: 'pending',
        existingFindingStatus: 'evidenced',
      },
      expect.not.objectContaining({ existingFindingStatus: expect.anything() }),
    ]);
  });

  it('rejects a requested field missing from the catalog it is given', () => {
    const catalog = {
      ...fieldCatalog,
      fieldCount: fieldCatalog.fieldCount - 1,
      fields: fieldCatalog.fields.filter((field) => field.id !== 'parcel.apn'),
    };
    expect(codeOf(() => createFieldCoverage(sponsorRequest(), catalog))).toBe('unknown-field');
  });
});

describe('transitionField', () => {
  const start = () => createFieldCoverage(sponsorRequest());
  const stateOf = (coverage: FieldCoverage, fieldId: string) =>
    coverage.records.find((record) => record.fieldId === fieldId)!.state;

  it('walks a field from pending to completed', () => {
    let coverage = start();
    coverage = transitionField(coverage, 'parcel.apn', 'assigned');
    coverage = transitionField(coverage, 'parcel.apn', 'attempted');
    coverage = transitionField(coverage, 'parcel.apn', 'assigned');
    coverage = transitionField(coverage, 'parcel.apn', 'attempted');
    coverage = transitionField(coverage, 'parcel.apn', 'completed', 'evidenced');
    expect(coverage.records[0]).toMatchObject({ state: 'completed', findingStatus: 'evidenced' });
  });

  it('allows an assignment to return to pending', () => {
    const coverage = transitionField(
      transitionField(start(), 'title.easements', 'assigned'),
      'title.easements',
      'pending',
    );
    expect(stateOf(coverage, 'title.easements')).toBe('pending');
  });

  it('allows every unfinished state to become remaining', () => {
    for (const path of [[], ['assigned'], ['assigned', 'attempted']] as const) {
      let coverage = start();
      for (const state of path) coverage = transitionField(coverage, 'parcel.apn', state);
      coverage = transitionField(coverage, 'parcel.apn', 'remaining');
      expect(stateOf(coverage, 'parcel.apn')).toBe('remaining');
    }
  });

  it('rejects every move not in the transition table', () => {
    const reach = {
      pending: [],
      assigned: ['assigned'],
      attempted: ['assigned', 'attempted'],
      completed: ['assigned', 'attempted', 'completed'],
      remaining: ['remaining'],
    } as const;
    for (const from of COVERAGE_STATES) {
      let coverage = start();
      for (const state of reach[from]) {
        coverage = transitionField(
          coverage,
          'parcel.apn',
          state,
          state === 'completed' ? 'evidenced' : undefined,
        );
      }
      expect(stateOf(coverage, 'parcel.apn')).toBe(from);
      for (const to of COVERAGE_STATES.filter((s) => !COVERAGE_TRANSITIONS[from].includes(s))) {
        expect(
          codeOf(() =>
            transitionField(
              coverage,
              'parcel.apn',
              to,
              to === 'completed' ? 'evidenced' : undefined,
            ),
          ),
        ).toBe('invalid-transition');
      }
    }
  });

  it('treats completed and remaining as final within a run', () => {
    expect(COVERAGE_TRANSITIONS.completed).toEqual([]);
    expect(COVERAGE_TRANSITIONS.remaining).toEqual([]);
  });

  it('requires a real finding status to complete, and none otherwise', () => {
    const attempted = transitionField(
      transitionField(start(), 'parcel.apn', 'assigned'),
      'parcel.apn',
      'attempted',
    );
    expect(codeOf(() => transitionField(attempted, 'parcel.apn', 'completed'))).toBe(
      'invalid-transition',
    );
    expect(
      codeOf(() => transitionField(attempted, 'parcel.apn', 'completed', 'pending' as 'evidenced')),
    ).toBe('invalid-transition');
    expect(codeOf(() => transitionField(attempted, 'parcel.apn', 'assigned', 'evidenced'))).toBe(
      'invalid-transition',
    );
  });

  it('rejects a field that is not tracked', () => {
    expect(codeOf(() => transitionField(start(), 'parcel.gross_acres', 'assigned'))).toBe(
      'unknown-field',
    );
  });

  it('does not change the coverage it is given', () => {
    const coverage = start();
    const before = structuredClone(coverage);
    transitionField(coverage, 'parcel.apn', 'assigned');
    expect(coverage).toEqual(before);
  });
});

describe('markUnfinishedRemaining', () => {
  it('moves only unfinished fields to remaining', () => {
    let coverage = createFieldCoverage(sponsorRequest());
    coverage = transitionField(coverage, 'parcel.apn', 'assigned');
    coverage = transitionField(coverage, 'parcel.apn', 'attempted');
    coverage = transitionField(coverage, 'parcel.apn', 'completed', 'evidenced');
    coverage = transitionField(coverage, 'title.easements', 'assigned');
    const stopped = markUnfinishedRemaining(coverage);
    expect(stopped.records.map((record) => record.state)).toEqual([
      'completed',
      'remaining',
      'remaining',
      'remaining',
      'remaining',
    ]);
  });
});

describe('coverageFieldLists', () => {
  const complete = (coverage: FieldCoverage, fieldId: string, status: 'evidenced') =>
    transitionField(
      transitionField(transitionField(coverage, fieldId, 'assigned'), fieldId, 'attempted'),
      fieldId,
      'completed',
      status,
    );

  it('reproduces the sponsor example’s attempted and remaining fields', () => {
    const output = sponsorOutput();
    let coverage = createFieldCoverage(sponsorRequest());
    for (const fact of output.dossierPatches.flatMap((patch) => patch.facts)) {
      coverage = complete(coverage, fact.fieldId, fact.status as 'evidenced');
    }
    const lists = coverageFieldLists(markUnfinishedRemaining(coverage));
    expect(lists).toEqual({
      attemptedFieldIds: output.attemptedFieldIds,
      remainingFieldIds: output.remainingFieldIds,
    });
    expect(() => parseOutput({ ...output, ...lists })).not.toThrow();
  });

  it('reports an internally attempted field without a finding as remaining', () => {
    let coverage = createFieldCoverage(sponsorRequest());
    coverage = transitionField(coverage, 'parcel.apn', 'assigned');
    coverage = transitionField(coverage, 'parcel.apn', 'attempted');
    const lists = coverageFieldLists(coverage);
    expect(lists.attemptedFieldIds).toEqual([]);
    expect(lists.remainingFieldIds).toContain('parcel.apn');
  });

  it('splits the requested fields with no overlap and nothing missing', () => {
    const request = sponsorRequest();
    let coverage = complete(createFieldCoverage(request), 'title.easements', 'evidenced');
    coverage = transitionField(coverage, 'parcel.apn', 'assigned');
    const { attemptedFieldIds, remainingFieldIds } = coverageFieldLists(coverage);
    expect([...attemptedFieldIds, ...remainingFieldIds].sort()).toEqual(
      [...request.requestedFieldIds].sort(),
    );
    expect(attemptedFieldIds.filter((id) => remainingFieldIds.includes(id))).toEqual([]);
  });

  it('produces lists the output accepts when nothing has finished', () => {
    const lists = coverageFieldLists(createFieldCoverage(sponsorRequest()));
    expect(() => parseOutput({ ...sponsorOutput(), dossierPatches: [], ...lists })).not.toThrow();
  });
});

describe('workspace coverage', () => {
  const roots: string[] = [];
  const newRoot = () => {
    const path = mkdtempSync(join(tmpdir(), 'prebreak-coverage-test-'));
    roots.push(path);
    return path;
  };
  afterEach(() => {
    for (const path of roots.splice(0)) {
      const rel = relative(resolve(tmpdir()), resolve(path));
      if (isAbsolute(rel) || !/^prebreak-coverage-test-[^\\/]+$/.test(rel)) {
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

  it('initializes coverage from the request saved in a PB-010 workspace', () => {
    const workspace = stakeholderWorkspace();
    const result = initializeFieldCoverage(workspace);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.coveragePath).toBe(join(workspace, FIELD_COVERAGE_FILE));
    expect(result.coverage).toEqual(createFieldCoverage(sponsorRequest()));
    expect(readJson(result.coveragePath)).toEqual(result.coverage);
    expect(result.coverage.records).toHaveLength(sponsorRequest().requestedFieldIds.length);
    // Adding coverage leaves the PB-010 workspace valid.
    expect(inspectStakeholderWorkspace(workspace).valid).toBe(true);
  });

  it('never overwrites existing coverage', () => {
    const workspace = stakeholderWorkspace();
    expect(initializeFieldCoverage(workspace).ok).toBe(true);
    const path = join(workspace, FIELD_COVERAGE_FILE);
    writeFileSync(path, '{"marker":true}\n');
    const second = initializeFieldCoverage(workspace);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.errors[0]?.code).toBe('exists');
    expect(readFileSync(path, 'utf8')).toBe('{"marker":true}\n');
  });

  it('refuses a directory that is not a valid PB-010 workspace', () => {
    const root = newRoot();
    const result = initializeFieldCoverage(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.code).toBe('invalid-workspace');
  });

  it('refuses a catalog that drifted from the workspace snapshot', () => {
    const workspace = stakeholderWorkspace();
    const result = initializeFieldCoverage(workspace, {
      catalog: { ...fieldCatalog, version: fieldCatalog.version + 1 },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toMatch(/does not match the loaded PB-005 catalog/);
  });

  it('reads back what it saved, and saves a field’s progress', () => {
    const workspace = stakeholderWorkspace();
    initializeFieldCoverage(workspace);
    const moved = transitionField(readFieldCoverage(workspace), 'parcel.apn', 'assigned');
    saveFieldCoverage(workspace, moved);
    expect(readFieldCoverage(workspace)).toEqual(moved);
  });

  it('leaves PB-010’s research-state lists as the initial snapshot', () => {
    const workspace = stakeholderWorkspace();
    const statePath = join(workspace, 'plan', 'research-state.json');
    const before = readFileSync(statePath, 'utf8');
    initializeFieldCoverage(workspace);
    saveFieldCoverage(workspace, markUnfinishedRemaining(readFieldCoverage(workspace)));
    expect(readFileSync(statePath, 'utf8')).toBe(before);
  });

  it('refuses to change a field already final in this run', () => {
    const workspace = stakeholderWorkspace();
    initializeFieldCoverage(workspace);
    const stopped = transitionField(readFieldCoverage(workspace), 'parcel.apn', 'remaining');
    saveFieldCoverage(workspace, stopped);
    const reopened: FieldCoverage = {
      ...stopped,
      records: stopped.records.map((record) =>
        record.fieldId === 'parcel.apn' ? { ...record, state: 'pending' } : record,
      ),
    };
    expect(codeOf(() => saveFieldCoverage(workspace, reopened))).toBe('invalid-coverage');
    expect(readFieldCoverage(workspace)).toEqual(stopped);
  });

  it('refuses to save before coverage is initialized', () => {
    const workspace = stakeholderWorkspace();
    expect(codeOf(() => saveFieldCoverage(workspace, createFieldCoverage(sponsorRequest())))).toBe(
      'invalid-coverage',
    );
  });

  it('rejects a missing, malformed, or inconsistent coverage file', () => {
    const workspace = stakeholderWorkspace();
    expect(codeOf(() => readFieldCoverage(workspace))).toBe('invalid-coverage');
    initializeFieldCoverage(workspace);
    const path = join(workspace, FIELD_COVERAGE_FILE);
    const good = readFieldCoverage(workspace);
    const bad: unknown[] = [
      'not json',
      { ...good, records: good.records.slice(1) },
      { ...good, records: [...good.records].reverse() },
      { ...good, records: [good.records[0], good.records[0], ...good.records.slice(2)] },
      { ...good, taskId: 'another-task' },
      { ...good, catalog: { ...good.catalog, version: 2 } },
      { ...good, records: [{ ...good.records[0]!, domain: 'title' }, ...good.records.slice(1)] },
      {
        ...good,
        records: [{ ...good.records[0]!, state: 'in-progress' }, ...good.records.slice(1)],
      },
    ];
    for (const contents of bad) {
      writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
      expect(codeOf(() => readFieldCoverage(workspace))).toBe('invalid-coverage');
    }
  });
});
