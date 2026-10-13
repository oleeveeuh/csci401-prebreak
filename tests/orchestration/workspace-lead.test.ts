import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveBudgetLimits } from '../../src/orchestration/budget-controller.js';
import { initializeWorkspace } from '../../src/orchestration/workspace-initializer.js';
import {
  buildPlaceholderPlan,
  runWorkspaceLeadSkeleton,
} from '../../src/orchestration/workspace-lead.js';
import { MockHarnessRuntime } from '../../src/harness/mock-runtime.js';
import { RunRecord } from '../../src/schemas/index.js';
import type { CatalogDocument } from '../../src/schemas/index.js';
import type { ProjectInput } from '../../src/schemas/index.js';

const validInput: ProjectInput = {
  projectId: 'lead-test-project',
  county: 'San Bernardino',
  parcelNumber: '0000-000-00-0000',
  targetUnits: 12,
  projectType: 'multifamily',
  description: 'Synthetic test request for 12 homes.',
};

function makeWorkspace(): { root: string; workspacePath: string } {
  const root = mkdtempSync(join(tmpdir(), 'prebreak-lead-test-'));
  const result = initializeWorkspace(validInput, root);
  return { root, workspacePath: result.workspacePath };
}

describe('buildPlaceholderPlan', () => {
  it('creates one task per catalog row', () => {
    const catalog: CatalogDocument = {
      isDevelopmentFixture: true,
      expectedRowCount: 139,
      createdAt: '2026-09-27',
      rows: [
        {
          rowId: 'row-1',
          label: 'Row 1',
          question: 'Q1?',
          jurisdictions: ['*'],
          suggestedRole: 'zoning-scout',
          kind: 'zoning',
        },
        {
          rowId: 'row-2',
          label: 'Row 2',
          question: 'Q2?',
          jurisdictions: ['*'],
          suggestedRole: 'analyst',
          kind: 'fee',
        },
      ],
    };
    const plan = buildPlaceholderPlan(catalog, 'p1', () => new Date(0));
    expect(plan.tasks).toHaveLength(2);
    expect(plan.tasks[0]).toMatchObject({
      taskId: 'task-row-1',
      catalogRowId: 'row-1',
      assignedRole: 'zoning-scout',
    });
    expect(plan.status).toBe('placeholder-development-fixture');
  });
});

describe('runWorkspaceLeadSkeleton', () => {
  it('runs end to end against the mock runtime', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const runtime = new MockHarnessRuntime(workspacePath);
      const result = await runWorkspaceLeadSkeleton(validInput, workspacePath, runtime);

      expect(result.status).toBe('completed');
      // Exactly one delegation happened, at depth 1, via the mock.
      expect(runtime.launchedRuns).toHaveLength(1);
      expect(runtime.launchedRuns[0]?.delegationDepth).toBe(1);

      // The packet is schema-valid.
      expect(result.packet).toBeDefined();
      expect(result.packet?.task.catalogRowId).toBe('dev-fixture-1');
      expect(result.packet?.resolutionStatus).toBe('not-researched');
      expect(result.packet?.limitations.toolLimitations.join(' ')).toMatch(/demonstration/);

      // The plan was written.
      const plan = JSON.parse(
        readFileSync(join(workspacePath, 'plan', 'research-plan.json'), 'utf8'),
      );
      expect(plan.tasks.length).toBe(2);

      // The run record was written and validates against the schema.
      const recordPath = join(workspacePath, 'audit', 'audit-draft.json');
      expect(existsSync(recordPath)).toBe(true);
      const record = RunRecord.parse(JSON.parse(readFileSync(recordPath, 'utf8')));
      expect(record.status).toBe('completed');
      expect(record.harness.packageVersion).toBe('0.1.5-rc.2');
      expect(record.tasks).toHaveLength(1);
      expect(record.tasks[0]?.delegationDepth).toBe(1);
      expect(record.failures).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to run against an invalid workspace', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prebreak-lead-invalid-'));
    try {
      const runtime = new MockHarnessRuntime(root);
      await expect(runWorkspaceLeadSkeleton(validInput, root, runtime)).rejects.toThrow(
        /not valid/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records a failure when the runtime is unavailable', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const runtime = new MockHarnessRuntime(workspacePath);
      // Force the failure by closing the runtime before the skeleton starts it.
      await runtime.close();
      await expect(runWorkspaceLeadSkeleton(validInput, workspacePath, runtime)).rejects.toThrow(
        /closed/,
      );
      // The failure was recorded in the audit trail before the rethrow.
      const record = RunRecord.parse(
        JSON.parse(readFileSync(join(workspacePath, 'audit', 'audit-draft.json'), 'utf8')),
      );
      expect(record.status).toBe('failed');
      expect(record.failures[0]?.kind).toBe('harness-unavailable');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records a failure when the subagent fails', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const runtime = new MockHarnessRuntime(workspacePath);
      // Launch a delegation deep enough to trip the delegation guard: the
      // skeleton itself never does this, so the only way is to break the
      // budget; simplest faithful failure is a throwing launchSubagent.
      const throwing = Object.create(runtime) as MockHarnessRuntime;
      throwing.launchSubagent = async () => {
        throw new Error('simulated subagent crash');
      };
      const result = await runWorkspaceLeadSkeleton(validInput, workspacePath, throwing);
      expect(result.status).toBe('failed');
      expect(result.runRecord.failures[0]?.kind).toBe('subagent-failed');
      expect(result.runRecord.failures[0]?.message).toMatch(/simulated subagent crash/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stops as budget-exhausted, with a limitation record, when the budget runs out', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const runtime = new MockHarnessRuntime(workspacePath);
      const overspending = Object.create(runtime) as MockHarnessRuntime;
      const launch = runtime.launchSubagent.bind(overspending);
      overspending.launchSubagent = async (request) => {
        const result = await launch(request);
        return { ...result, usage: { ...result.usage, toolCalls: 5 } };
      };

      const result = await runWorkspaceLeadSkeleton(validInput, workspacePath, overspending, {
        limits: resolveBudgetLimits({ maxToolCalls: 1 }),
        now: () => new Date('2026-10-12T12:00:00.000Z'),
      });

      expect(result.status).toBe('budget-exhausted');
      expect(result.runRecord.failures).toHaveLength(1);
      expect(result.runRecord.failures[0]?.kind).toBe('budget-exceeded');
      expect(result.runRecord.limitations).toEqual([
        expect.objectContaining({
          kind: 'budget-limit-reached',
          limit: 'maxToolCalls',
          limitValue: 1,
          observed: 5,
          occurredAt: '2026-10-12T12:00:00.000Z',
        }),
      ]);

      // Unfinished work is not presented as a result: no packet, no task outcome.
      expect(result.packet).toBeUndefined();
      expect(result.runRecord.tasks).toEqual([]);
      expect(readdirSync(join(workspacePath, 'research', 'scouts'))).toEqual([]);

      const record = RunRecord.parse(
        JSON.parse(readFileSync(join(workspacePath, 'audit', 'audit-draft.json'), 'utf8')),
      );
      expect(record.status).toBe('budget-exhausted');
      expect(record.limitations).toEqual(result.runRecord.limitations);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails safely when the catalog contains a traversal rowId', async () => {
    const { root, workspacePath } = makeWorkspace();
    const escapeTarget = '/tmp/prebreak-escape-probe.json';
    try {
      // A hostile catalog (catalogs are accepted from caller-supplied
      // productionCatalogPath, so they are data, not trusted input).
      const hostile = {
        isDevelopmentFixture: true,
        expectedRowCount: 1,
        createdAt: '2026-09-27',
        rows: [
          {
            rowId: '../../../../../tmp/prebreak-escape-probe',
            label: 'Hostile row',
            question: 'Traversal probe?',
            jurisdictions: ['*'],
            suggestedRole: 'zoning-scout',
            kind: 'other',
          },
        ],
      };
      writeFileSync(join(workspacePath, 'coverage', 'catalog-139.json'), JSON.stringify(hostile));
      const runtime = new MockHarnessRuntime(workspacePath);
      const result = await runWorkspaceLeadSkeleton(validInput, workspacePath, runtime);

      expect(result.status).toBe('failed');
      expect(result.runRecord.failures[0]?.message).toMatch(/escapes the workspace root/);
      // Nothing was written outside the workspace, and no subagent ran.
      expect(existsSync(escapeTarget)).toBe(false);
      expect(runtime.launchedRuns).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(escapeTarget, { force: true });
    }
  });

  it('fails with a clear error when the catalog is unreadable', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      writeFileSync(join(workspacePath, 'coverage', 'catalog-139.json'), 'not json at all\n');
      const runtime = new MockHarnessRuntime(workspacePath);
      await expect(runWorkspaceLeadSkeleton(validInput, workspacePath, runtime)).rejects.toThrow(
        /is unavailable/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
