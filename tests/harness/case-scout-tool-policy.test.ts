/**
 * PB-037 permission tests at the tool-execution boundary, for the Case Scout
 * roles. The same suite runs against MockHarnessRuntime and
 * DeepSeekHarnessRuntime (fake client) to prove the mock enforces exactly
 * what the live adapter enforces — without credentials or model calls.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { DeepSeekHarnessRuntime } from '../../src/harness/deepseek-adapter.js';
import { MockHarnessRuntime } from '../../src/harness/mock-runtime.js';
import {
  defaultRoleToolPolicies,
  LEAD_ROLE,
  PermissionPolicy,
} from '../../src/harness/tool-permissions.js';
import {
  PermissionDeniedError,
  type HarnessRuntime,
  type ToolDenialRecord,
  type TypedTool,
} from '../../src/harness/types.js';
import {
  JsonlFileDenialRecorder,
  ToolDenialRecordSchema,
} from '../../src/harness/denial-recorder.js';
import { APPLICATION_TOOL_CLASSES } from '../../src/tools/application-tool-classes.js';
import { makeInspectWorkspaceTool } from '../../src/tools/inspect-workspace.js';
import { makeResearchPacketWriter } from '../../src/tools/research-packet-writer.js';
import { makeScoutFindingsWriter } from '../../src/tools/scout-findings-writer.js';
import { makeVerificationRecordWriter } from '../../src/tools/verification-record-writer.js';
import { parseScoutFindings } from '../../src/schemas/scout-findings.js';

const SCOUT_ROLES = ['zoning-scout', 'document-scout'] as const;
const TASK = '11111111-1111-4111-8111-111111111111';

const findingsRecord = () =>
  parseScoutFindings({
    recordVersion: 1,
    findingsId: 'scout-parity',
    taskId: TASK,
    question: 'What base zoning district applies?',
    scoutedBy: 'zoning-scout',
    sourceCandidates: [],
    openQuestions: [
      { questionId: 'q-1', question: 'Is the code online?', blocker: 'No public URL found.' },
    ],
    createdAt: '2026-10-25T00:00:00.000Z',
  });

/** A probe tool whose execution is counted, so tests prove denied calls never run. */
function makeProbeTool(): { tool: TypedTool; executions: () => number } {
  let executions = 0;
  return {
    tool: {
      name: 'probe_tool',
      description: 'Counts executions so tests can prove denied calls never reach the handler.',
      mutability: 'task-scoped-write',
      inputSchema: z.strictObject({ value: z.number() }),
      outputSchema: z.strictObject({ doubled: z.number() }),
      async execute(raw) {
        executions += 1;
        return { doubled: z.strictObject({ value: z.number() }).parse(raw).value * 2 };
      },
    },
    executions: () => executions,
  };
}

/** A hypothetical canonical-write tool: the class no role may ever hold. */
function makeCanonicalWriteTool(): TypedTool {
  return {
    name: 'write_evidence_record',
    description: 'Hypothetical direct writer to the canonical evidence ledger.',
    mutability: 'canonical-write',
    inputSchema: z.strictObject({ value: z.string() }),
    outputSchema: z.strictObject({ written: z.boolean() }),
    async execute() {
      throw new Error('canonical-write handlers must never run');
    },
  };
}

function expectValidDenials(denials: readonly ToolDenialRecord[]): void {
  expect(denials.length).toBeGreaterThan(0);
  for (const denial of denials) {
    expect(ToolDenialRecordSchema.parse(denial)).toEqual(denial);
    expect(denial.outcome).toBe('denied');
    expect(denial.taskId).toBe(TASK);
    // Privacy-safe: records carry who/what/why, never arguments or contents.
    expect(Object.keys(denial).sort()).toEqual([
      'category',
      'outcome',
      'reason',
      'recordedAt',
      'role',
      'sessionId',
      'taskId',
      'tool',
    ]);
  }
}

function scoutPolicySuite(label: string, makeRuntime: (root: string) => HarnessRuntime): void {
  describe(`case-scout tool policy – ${label}`, () => {
    it('denies an unlisted tool and never runs its handler', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pb037-parity-'));
      try {
        const runtime = makeRuntime(root);
        await runtime.start({ taskId: TASK });
        const probe = makeProbeTool();
        runtime.registerTool(probe.tool);
        runtime.registerTool(makeResearchPacketWriter(root));
        for (const role of SCOUT_ROLES) {
          // write_research_packet is registered and granted to specialists — but not to scouts.
          await expect(
            runtime.callTool({
              role,
              tool: 'write_research_packet',
              input: { fileName: 'x.json', packet: {} },
            }),
          ).rejects.toThrow(PermissionDeniedError);
          // probe_tool is in no policy at all.
          await expect(
            runtime.callTool({ role, tool: 'probe_tool', input: { value: 2 } }),
          ).rejects.toThrow(PermissionDeniedError);
          // Raw shell and delegation tools are denied at the boundary too.
          await expect(runtime.callTool({ role, tool: 'bash', input: {} })).rejects.toThrow(
            PermissionDeniedError,
          );
          await expect(runtime.callTool({ role, tool: 'subagent', input: {} })).rejects.toThrow(
            PermissionDeniedError,
          );
        }
        expect(probe.executions()).toBe(0);
        expectValidDenials(runtime.denials);
        await runtime.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('executes the scout write path through the boundary', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pb037-parity-'));
      try {
        const runtime = makeRuntime(root);
        await runtime.start({ taskId: TASK });
        runtime.registerTool(makeScoutFindingsWriter(root));
        const result = await runtime.callTool({
          role: 'zoning-scout',
          tool: 'write_scout_findings',
          input: { fileName: 'findings-parity.json', findings: findingsRecord() },
          sessionId: 'session-1',
        });
        expect(result).toMatchObject({ findingsId: 'scout-parity' });
        expect(runtime.denials).toEqual([]);
        await runtime.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('never runs a canonical-write handler, even from a table that grants it', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pb037-parity-'));
      try {
        const runtime = makeRuntime(root);
        runtime.registerTool(makeCanonicalWriteTool());
        const granted = defaultRoleToolPolicies().map((p) =>
          p.role === 'zoning-scout'
            ? { role: p.role, tools: [...p.tools, 'write_evidence_record'] }
            : p,
        );
        runtime.configurePermissions({ roleToolPolicies: granted });
        await runtime.start({ taskId: TASK });
        await expect(
          runtime.callTool({
            role: 'zoning-scout',
            tool: 'write_evidence_record',
            input: { value: 'x' },
          }),
        ).rejects.toThrow(PermissionDeniedError);
        expectValidDenials(runtime.denials);
        await runtime.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('keeps a recorded denial mirror when a recorder is configured', async () => {
      const root = mkdtempSync(join(tmpdir(), 'pb037-parity-'));
      const records: ToolDenialRecord[] = [];
      try {
        const runtime = makeRuntime(root);
        runtime.configurePermissions({
          taskId: TASK,
          denialRecorder: { record: (denial) => records.push(denial) },
        });
        await runtime.start({ taskId: TASK });
        await expect(
          runtime.callTool({ role: 'zoning-scout', tool: 'write', input: {} }),
        ).rejects.toThrow(PermissionDeniedError);
        expect(records).toHaveLength(1);
        expect(records[0]!.role).toBe('zoning-scout');
        expect(records[0]!.tool).toBe('write');
        expect(records[0]!.category).toBe('administrative');
        await runtime.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}

scoutPolicySuite('mock runtime', (root) => new MockHarnessRuntime(root));

scoutPolicySuite('deepseek adapter (fake client)', (root) => {
  const client = {
    start: async () => undefined,
    close: async () => undefined,
    session: () => ({
      id: 'fake-session',
      run: async () => ({
        sessionId: 'fake-session',
        finalResponse: '',
        events: [],
        notifications: [],
      }),
    }),
  } as unknown as DeepSeekHarness;
  return new DeepSeekHarnessRuntime(
    { workspaceRoot: root, permissionMode: 'workspace-write', initializeTimeoutMs: 1000 },
    () => client,
  );
});

describe('case-scout permission invariants over the shipped policy table', () => {
  // The application tools' mutability classes, as registration records them
  // on the runtimes (plus a hypothetical canonical writer for the denial test).
  // The shipped application tools' classes from src/tools/, plus a
  // hypothetical canonical writer for the denial test below.
  const POLICY_TOOL_CLASSES = {
    ...APPLICATION_TOOL_CLASSES,
    write_evidence_record: 'canonical-write',
  } as const;
  const policy = PermissionPolicy.create(defaultRoleToolPolicies(), POLICY_TOOL_CLASSES);

  it('keeps the shared class table in sync with the shipped tools', () => {
    const root = mkdtempSync(join(tmpdir(), 'pb037-classes-'));
    try {
      const shipped = [
        makeInspectWorkspaceTool(root),
        makeResearchPacketWriter(root),
        makeScoutFindingsWriter(root),
        makeVerificationRecordWriter(root),
      ];
      expect(shipped.map((tool) => tool.name).sort()).toEqual(
        Object.keys(APPLICATION_TOOL_CLASSES).sort(),
      );
      for (const tool of shipped) {
        expect(APPLICATION_TOOL_CLASSES[tool.name]).toBe(tool.mutability);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('grants no scout role any delegation, raw, or canonical-write tool', () => {
    for (const role of SCOUT_ROLES) {
      for (const tool of policy.toolsFor(role)) {
        const decision = policy.check(role, tool);
        expect(decision.allowed, `${role}/${tool}`).toBe(true);
        expect(tool === 'write_scout_findings' || tool === 'read' || tool.startsWith('web_')).toBe(
          true,
        );
      }
      // Unlisted tools deny as tool-not-allowlisted (the fail-closed order's
      // first matching step).
      expect(policy.check(role, 'subagent')).toMatchObject({
        allowed: false,
        reason: 'tool-not-allowlisted',
      });
      expect(policy.check(role, 'bash')).toMatchObject({ allowed: false });
      expect(policy.check(role, 'write')).toMatchObject({ allowed: false });
    }
    // A hand-built table that lists a delegation tool for a scout cannot even
    // be constructed: policy validation refuses it outright, so a runtime can
    // never boot with a scout holding `subagent`.
    const listed = defaultRoleToolPolicies().map((p) =>
      p.role === 'zoning-scout' ? { role: p.role, tools: [...p.tools, 'subagent'] } : p,
    );
    expect(() => PermissionPolicy.create(listed, POLICY_TOOL_CLASSES)).toThrow(
      /may not hold delegation tools/,
    );
  });

  it('denies a canonical-write tool to every role, even a hand-built table that lists it', () => {
    for (const role of [...defaultRoleToolPolicies().map((p) => p.role), 'zoning-scout']) {
      expect(policy.check(role, 'write_evidence_record')).toMatchObject({
        allowed: false,
        reason: 'tool-not-allowlisted',
      });
    }
    const granted = defaultRoleToolPolicies().map((p) =>
      p.role === 'zoning-scout'
        ? { role: p.role, tools: [...p.tools, 'write_evidence_record'] }
        : p,
    );
    const custom = PermissionPolicy.create(granted, POLICY_TOOL_CLASSES);
    expect(custom.check('zoning-scout', 'write_evidence_record')).toMatchObject({
      allowed: false,
      reason: 'tool-not-allowlisted',
    });
  });

  it('keeps the Lead the only role with a delegation tool', () => {
    expect(policy.toolsFor(LEAD_ROLE)).toContain('subagent');
    for (const { role, tools } of defaultRoleToolPolicies()) {
      if (role === LEAD_ROLE) continue;
      expect(
        tools.some((tool) => tool === 'subagent'),
        role,
      ).toBe(false);
    }
  });
});

describe('case-scout denials land in a jsonl recorder untouched', () => {
  it('mirrors a scout denial to the file recorder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pb037-parity-'));
    const audit = join(root, 'audit');
    try {
      const runtime = new MockHarnessRuntime(root, {
        taskId: TASK,
        denialRecorder: new JsonlFileDenialRecorder(join(audit, 'denials.jsonl')),
      });
      await runtime.start({ taskId: TASK });
      await expect(
        runtime.callTool({ role: 'document-scout', tool: 'write_research_packet', input: {} }),
      ).rejects.toThrow(PermissionDeniedError);
      const lines = (await import('node:fs')).readFileSync(join(audit, 'denials.jsonl'), 'utf8');
      const record = ToolDenialRecordSchema.parse(JSON.parse(lines.trim().split('\n')[0]!));
      expect(record).toMatchObject({
        role: 'document-scout',
        tool: 'write_research_packet',
        outcome: 'denied',
      });
      await runtime.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
