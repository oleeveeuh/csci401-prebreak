import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { KnownRoles } from '../../src/harness/tool-permissions.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import {
  buildInitialPlan,
  DOMAIN_ROLES,
  LEAD_PLAN_FILE,
  LeadPlanError,
  planJurisdictions,
  readLeadPlan,
  saveLeadPlan,
  UNRESOLVED_JURISDICTION,
} from '../../src/orchestration/lead-plan.js';
import { type LeadState, loadLeadState } from '../../src/orchestration/lead-state.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { fieldCatalog, getField } from '../../src/schemas/field-catalog.js';
import { ResearchRequest } from '../../src/schemas/research-request.js';
import { SPECIALIST_ROLES } from '../../src/schemas/workspace-lead.js';

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const sponsorRequest = () => ResearchRequest.parse(readJson('examples/sponsor/input.example.json'));
const fixedNow = () => new Date('2026-10-17T12:00:00.000Z');

const roots: string[] = [];
const newRoot = () => {
  const path = mkdtempSync(join(tmpdir(), 'prebreak-lead-plan-test-'));
  roots.push(path);
  return path;
};
afterEach(() => {
  for (const path of roots.splice(0)) {
    const rel = relative(resolve(tmpdir()), resolve(path));
    if (isAbsolute(rel) || !/^prebreak-lead-plan-test-[^\\/]+$/.test(rel)) {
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

function loadedState(workspace = stakeholderWorkspace()): LeadState {
  const result = loadLeadState(workspace);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.state;
}

describe('buildInitialPlan', () => {
  it('plans one step per requested field, in request order, and nothing else', () => {
    const state = loadedState();
    const plan = buildInitialPlan(state, { now: fixedNow });
    expect(plan.steps.map((step) => step.fieldId)).toEqual(sponsorRequest().requestedFieldIds);
    expect(plan.steps.every((step) => step.status === 'planned' && step.attempts === 0)).toBe(true);
    expect(plan).toMatchObject({ taskId: state.taskId, revision: 1, round: 0 });
    expect(plan.history).toEqual([
      {
        revision: 1,
        at: '2026-10-17T12:00:00.000Z',
        reason: 'initial plan from the requested fields',
        changes: [`planned ${plan.steps.length} fields`, '0 of 1 documents available'],
      },
    ]);
  });

  it('routes each field by its catalog domain', () => {
    const plan = buildInitialPlan(loadedState(), { now: fixedNow });
    for (const step of plan.steps) {
      expect(step.role).toBe(DOMAIN_ROLES[getField(step.fieldId)!.domain]);
      expect(step.note).toBeUndefined();
    }
  });

  it('has a routing entry for every catalog domain, all of them known harness roles', () => {
    const domains = new Set(fieldCatalog.fields.map((field) => field.domain));
    for (const domain of domains) expect(DOMAIN_ROLES[domain], domain).toBeDefined();
    for (const role of SPECIALIST_ROLES) expect(KnownRoles.options).toContain(role);
  });

  it('sends a domain without a routing entry to the analyst, with a note', () => {
    const state = loadedState();
    const record = state.coverage.records[0]!;
    const plan = buildInitialPlan(
      {
        ...state,
        coverage: {
          ...state.coverage,
          records: [{ ...record, domain: 'newdomain' }, ...state.coverage.records.slice(1)],
        },
      },
      { now: fixedNow },
    );
    expect(plan.steps[0]).toMatchObject({
      role: 'analyst',
      note: 'domain newdomain has no routing entry; sent to analyst',
    });
  });

  it('records which documents are available and which are not', () => {
    const plan = buildInitialPlan(loadedState(), { now: fixedNow });
    const [document] = sponsorRequest().documents;
    expect(plan.availableDocumentIds).toEqual([]);
    expect(plan.unavailableDocuments).toEqual([{ documentId: document!.id, status: 'missing' }]);
  });

  it('treats only available documents as available', () => {
    const state = loadedState();
    const entry = state.manifest.entries[0]!;
    const plan = buildInitialPlan(
      {
        ...state,
        manifest: {
          ...state.manifest,
          entries: [
            { ...entry, documentId: 'doc-ok', status: 'available' },
            { ...entry, documentId: 'doc-unreadable', status: 'unreadable' },
            { ...entry, documentId: 'doc-corrupt', status: 'corrupt' },
          ],
        },
      },
      { now: fixedNow },
    );
    expect(plan.availableDocumentIds).toEqual(['doc-ok']);
    expect(plan.unavailableDocuments).toEqual([
      { documentId: 'doc-unreadable', status: 'unreadable' },
      { documentId: 'doc-corrupt', status: 'corrupt' },
    ]);
    expect(plan.history[0]!.changes).toContain('1 of 3 documents available');
  });

  it('keeps an existing finding’s status as a note on the step, and still plans it', () => {
    const state = loadedState();
    const record = state.coverage.records[0]!;
    const plan = buildInitialPlan(
      {
        ...state,
        coverage: {
          ...state.coverage,
          records: [
            { ...record, existingFindingStatus: 'evidenced' },
            ...state.coverage.records.slice(1),
          ],
        },
      },
      { now: fixedNow },
    );
    expect(plan.steps[0]).toMatchObject({ status: 'planned', existingFindingStatus: 'evidenced' });
  });

  it('is deterministic', () => {
    const state = loadedState();
    expect(buildInitialPlan(state, { now: fixedNow })).toEqual(
      buildInitialPlan(state, { now: fixedNow }),
    );
  });

  it('uses the budget limits and attempt limit it is given', () => {
    const limits = { ...buildInitialPlan(loadedState()).limits, maxResearchRounds: 1 };
    const plan = buildInitialPlan(loadedState(), { limits, maxAttemptsPerField: 1 });
    expect(plan.limits.maxResearchRounds).toBe(1);
    expect(plan.maxAttemptsPerField).toBe(1);
  });
});

describe('planJurisdictions', () => {
  it('uses the subject’s jurisdiction, county, and state, in that order', () => {
    expect(planJurisdictions(sponsorRequest().subject)).toEqual([
      'City of Example',
      'Example County',
      'CA',
    ]);
  });

  it('drops duplicates and values that are not valid jurisdictions', () => {
    expect(
      planJurisdictions({ apn: '1', jurisdiction: 'CA', county: 'x'.repeat(200), state: 'CA' }),
    ).toEqual(['CA']);
  });

  it('falls back to unresolved when the subject names none', () => {
    expect(planJurisdictions({ apn: '1', jurisdiction: null, county: null })).toEqual([
      UNRESOLVED_JURISDICTION,
    ]);
  });
});

describe('saving and loading the plan', () => {
  it('round-trips through the workspace and is returned by loadLeadState', () => {
    const workspace = stakeholderWorkspace();
    const plan = buildInitialPlan(loadedState(workspace), { now: fixedNow });
    expect(readLeadPlan(workspace)).toBeUndefined();
    saveLeadPlan(workspace, plan);
    expect(readLeadPlan(workspace)).toEqual(plan);
    expect(loadedState(workspace).plan).toEqual(plan);
  });

  it('refuses to save an invalid plan', () => {
    const workspace = stakeholderWorkspace();
    const plan = buildInitialPlan(loadedState(workspace), { now: fixedNow });
    expect(() => saveLeadPlan(workspace, { ...plan, revision: 2 })).toThrow(LeadPlanError);
    expect(readLeadPlan(workspace)).toBeUndefined();
  });

  it('rejects a saved plan for another task or other fields', () => {
    const workspace = stakeholderWorkspace();
    const plan = buildInitialPlan(loadedState(workspace), { now: fixedNow });
    const path = join(workspace, LEAD_PLAN_FILE);
    for (const wrong of [
      { ...plan, taskId: 'another-task' },
      { ...plan, steps: plan.steps.slice(1) },
    ]) {
      writeFileSync(path, `${JSON.stringify(wrong, null, 2)}\n`);
      const result = loadLeadState(workspace);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors[0]).toMatchObject({ code: 'invalid-state' });
    }
  });

  it('rejects a corrupt plan file', () => {
    const workspace = stakeholderWorkspace();
    writeFileSync(join(workspace, LEAD_PLAN_FILE), '{not json');
    expect(() => readLeadPlan(workspace)).toThrow(/not readable JSON/);
    const result = loadLeadState(workspace);
    expect(result.ok).toBe(false);
  });
});
