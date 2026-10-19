/**
 * Permission-enforcement tests at the tool-execution boundary.
 *
 * The same suite runs against MockHarnessRuntime and DeepSeekHarnessRuntime
 * (fake client) to prove the mock enforces exactly what the live adapter
 * enforces — without credentials or model calls.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekHarnessRuntime } from '../../src/harness/deepseek-adapter.js';
import { MockHarnessRuntime } from '../../src/harness/mock-runtime.js';
import {
  DocumentedHarnessTools,
  defaultRoleToolPolicies,
} from '../../src/harness/tool-permissions.js';
import {
  DelegationError,
  PermissionDeniedError,
  type HarnessRuntime,
  type SubagentRequest,
  type ToolDenialRecord,
} from '../../src/harness/types.js';
import {
  JsonlFileDenialRecorder,
  ToolDenialRecordSchema,
} from '../../src/harness/denial-recorder.js';
import { makeInspectWorkspaceTool } from '../../src/tools/inspect-workspace.js';
import { makeResearchPacketWriter } from '../../src/tools/research-packet-writer.js';
import { makeScoutFindingsWriter } from '../../src/tools/scout-findings-writer.js';
import { makeVerificationRecordWriter } from '../../src/tools/verification-record-writer.js';
import { z } from 'zod';
import type { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';

/** Same shape as adapter.test.ts's fake client. */
function fakeClient(sessionId: string, finalResponse: string, events: unknown[]): DeepSeekHarness {
  const client = {
    start: async () => undefined,
    close: async () => undefined,
    session: () => ({
      id: sessionId,
      run: async () => ({ sessionId, finalResponse, events, notifications: [] }),
    }),
  };
  return client as unknown as DeepSeekHarness;
}

const validConfig = {
  workspaceRoot: '/tmp/nonexistent-workspace',
  permissionMode: 'workspace-write' as const,
  initializeTimeoutMs: 1000,
};

/** A probe tool whose execution is counted, so tests prove denied calls never run. */
function makeProbeTool() {
  let executions = 0;
  const tool = {
    name: 'probe_tool',
    description: 'Counts executions so tests can prove denied calls never reach the handler.',
    mutability: 'task-scoped-write' as const,
    inputSchema: z.strictObject({ value: z.number() }),
    outputSchema: z.strictObject({ doubled: z.number() }),
    async execute(raw: unknown) {
      executions += 1;
      const input = z.strictObject({ value: z.number() }).parse(raw);
      return { doubled: input.value * 2 };
    },
  };
  return {
    tool,
    executions: () => executions,
  };
}

const depthOne: SubagentRequest = {
  role: 'zoning-scout',
  systemPrompt: 'sp',
  task: 't',
  delegationDepth: 1,
  toolAllowlist: ['read'],
  limits: { maxElapsedMs: 1_000 },
};

/** Assert every recorded denial is a schema-valid record with the required fields. */
function expectValidDenials(denials: readonly ToolDenialRecord[]): void {
  expect(denials.length).toBeGreaterThan(0);
  for (const denial of denials) {
    expect(ToolDenialRecordSchema.parse(denial)).toEqual(denial);
    expect(denial.outcome).toBe('denied');
    expect(denial.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(denial.role.length).toBeGreaterThan(0);
    expect(denial.tool.length).toBeGreaterThan(0);
  }
}

function permissionSuite(label: string, makeRuntime: () => HarnessRuntime): void {
  describe(`permission enforcement – ${label}`, () => {
    it('never executes the handler of a denied call', async () => {
      const runtime = makeRuntime();
      await runtime.start();
      const probe = makeProbeTool();
      runtime.registerTool(probe.tool);
      // probe_tool is in no default policy: denied for every role.
      await expect(
        runtime.callTool({ role: 'analyst', tool: 'probe_tool', input: { value: 2 } }),
      ).rejects.toThrow(PermissionDeniedError);
      await expect(
        runtime.callTool({ role: 'workspace-lead', tool: 'probe_tool', input: { value: 2 } }),
      ).rejects.toThrow(PermissionDeniedError);
      expect(probe.executions()).toBe(0);
      expectValidDenials(runtime.denials);
      await runtime.close();
    });

    it('executes an allowed call through the boundary', async () => {
      const probe = makeProbeTool();
      const policy = defaultRoleToolPolicies().map((p) =>
        p.role === 'analyst' ? { role: p.role, tools: [...p.tools, 'probe_tool'] } : p,
      );
      const runtime = makeRuntime();
      runtime.configurePermissions({ roleToolPolicies: policy });
      await runtime.start({ taskId: 'task-auth-1' });
      runtime.registerTool(probe.tool);
      const result = await runtime.callTool({
        role: 'analyst',
        tool: 'probe_tool',
        input: { value: 21 },
        sessionId: 'session-9',
      });
      expect(result).toEqual({ doubled: 42 });
      expect(probe.executions()).toBe(1);
      await runtime.close();
    });

    it('keeps a newly registered tool denied until a policy grants it', async () => {
      const runtime = makeRuntime();
      await runtime.start();
      const probe = makeProbeTool();
      runtime.registerTool(probe.tool);
      // Registered but absent from every policy: denied for every role.
      for (const role of [
        'workspace-lead',
        'analyst',
        'zoning-scout',
        'document-scout',
        'audit',
        'verification',
      ]) {
        await expect(
          runtime.callTool({ role, tool: 'probe_tool', input: { value: 1 } }),
        ).rejects.toMatchObject({ reason: 'tool-not-allowlisted' });
      }
      expect(probe.executions()).toBe(0);
      await runtime.close();
    });

    it('denies an unknown tool with reason tool-unknown', async () => {
      const runtime = makeRuntime();
      await runtime.start();
      await expect(
        runtime.callTool({ role: 'workspace-lead', tool: 'definitely_not_a_tool', input: {} }),
      ).rejects.toMatchObject({ reason: 'tool-unknown', denial: { category: 'unknown' } });
      await runtime.close();
    });

    it('denies unknown roles and roles without a policy before any session starts', async () => {
      const runtime = makeRuntime();
      await runtime.start();
      // Unknown role on a direct tool call...
      await expect(
        runtime.callTool({ role: 'intruder', tool: 'inspect_workspace', input: {} }),
      ).rejects.toMatchObject({ reason: 'role-unknown' });
      // ...on run()...
      await expect(
        runtime.run({
          role: 'intruder',
          systemPrompt: 'sp',
          task: 't',
          limits: { maxElapsedMs: 1 },
        }),
      ).rejects.toThrow(PermissionDeniedError);
      // ...and on delegation.
      await expect(runtime.launchSubagent({ ...depthOne, role: 'intruder' })).rejects.toThrow(
        PermissionDeniedError,
      );
      // A role known to the vocabulary but absent from the table.
      const runtime2 = makeRuntime();
      runtime2.configurePermissions({
        roleToolPolicies: defaultRoleToolPolicies().filter((p) => p.role !== 'audit'),
      });
      await runtime2.start();
      await expect(
        runtime2.callTool({ role: 'audit', tool: 'read', input: {} }),
      ).rejects.toMatchObject({ reason: 'policy-missing' });
      expectValidDenials(runtime.denials);
      await runtime.close();
      await runtime2.close();
    });

    it('denies a session for an unknown role without launching it', async () => {
      const runtime = makeRuntime();
      await runtime.start();
      await expect(
        runtime.run({ role: 'ghost', systemPrompt: 'sp', task: 't', limits: { maxElapsedMs: 1 } }),
      ).rejects.toMatchObject({ reason: 'role-unknown' });
      const mock = runtime as MockHarnessRuntime;
      if (mock.launchedRuns !== undefined) {
        expect(mock.launchedRuns).toHaveLength(0);
      }
      await runtime.close();
    });

    it('keeps audit unable to invoke any mutating tool', async () => {
      const runtime = makeRuntime();
      await runtime.start();
      for (const tool of [
        'write',
        'edit',
        'str_replace_editor',
        'bash',
        'write_research_packet',
        'write_scout_findings',
        'write_verification_record',
        'subagent',
        'todo_write',
      ]) {
        await expect(
          runtime.callTool({ role: 'audit', tool, input: {} }),
          `audit x ${tool}`,
        ).rejects.toThrow(PermissionDeniedError);
      }
      // And even a hand-built table that allowlists a mutating tool for the
      // read-only category is refused with the category rule.
      const runtime2 = makeRuntime();
      runtime2.configurePermissions({
        roleToolPolicies: [
          { role: 'workspace-lead', tools: ['read'] },
          { role: 'audit', tools: ['read', 'probe_tool'] },
        ],
      });
      await runtime2.start();
      const probe = makeProbeTool();
      runtime2.registerTool(probe.tool);
      await expect(
        runtime2.callTool({ role: 'audit', tool: 'probe_tool', input: { value: 1 } }),
      ).rejects.toMatchObject({ reason: 'read-only-role' });
      expect(probe.executions()).toBe(0);
      await runtime.close();
      await runtime2.close();
    });

    it('keeps verification unable to modify canonical evidence or output', async () => {
      const runtime = makeRuntime();
      await runtime.start();
      // No canonical-write tool exists in any policy; a hypothetical one is
      // refused by the allowlist.
      const canonical = {
        name: 'adopt_evidence',
        description: 'Hypothetical canonical write.',
        mutability: 'canonical-write' as const,
        inputSchema: z.strictObject({}),
        outputSchema: z.strictObject({}),
        execute: async () => {
          throw new Error('canonical handler must never run');
        },
      };
      runtime.registerTool(canonical);
      await expect(
        runtime.callTool({ role: 'verification', tool: 'adopt_evidence', input: {} }),
      ).rejects.toMatchObject({
        reason: 'tool-not-allowlisted',
        denial: { category: 'canonical-write' },
      });
      // Even a hand-built table that allowlists it for any role is refused:
      // canonical writes are service-owned and ungrantable, for verification
      // and for the Workspace Lead alike.
      const runtime2 = makeRuntime();
      runtime2.configurePermissions({
        roleToolPolicies: [
          { role: 'workspace-lead', tools: ['read', 'adopt_evidence'] },
          { role: 'verification', tools: ['read', 'adopt_evidence'] },
        ],
      });
      await runtime2.start();
      runtime2.registerTool(canonical);
      for (const role of ['verification', 'workspace-lead']) {
        await expect(
          runtime2.callTool({ role, tool: 'adopt_evidence', input: {} }),
        ).rejects.toMatchObject({
          reason: 'tool-not-allowlisted',
          denial: { category: 'canonical-write' },
        });
      }
      await runtime.close();
      await runtime2.close();
    });

    it('refuses non-lead roles a delegation allowlist and a lead-role child', async () => {
      const runtime = makeRuntime();
      await runtime.start();
      await expect(
        runtime.launchSubagent({ ...depthOne, role: 'analyst', toolAllowlist: ['subagent'] }),
      ).rejects.toMatchObject({ reason: 'tool-not-allowlisted' });
      await expect(
        runtime.launchSubagent({ ...depthOne, role: 'workspace-lead', toolAllowlist: ['read'] }),
      ).rejects.toMatchObject({ reason: 'delegation-not-permitted' });
      await expect(
        runtime.launchSubagent({ ...depthOne, role: 'zoning-scout', toolAllowlist: ['bash'] }),
      ).rejects.toMatchObject({ reason: 'tool-not-allowlisted' });
      // Narrowing to an allowlisted subset is fine.
      await expect(runtime.launchSubagent(depthOne)).resolves.toBeTruthy();
      await runtime.close();
    });

    it('refuses to execute harness-native tools in-process', async () => {
      const runtime = makeRuntime();
      await runtime.start();
      // Permission would allow the lead to read; 'read' is not an
      // application-executable tool, so the boundary reports a wiring error
      // instead of pretending to run it.
      await expect(
        runtime.callTool({ role: 'workspace-lead', tool: 'read', input: {} }),
      ).rejects.toThrow(/not an application-executable tool/);
      await runtime.close();
    });

    it('does not allow the operation when denial recording fails', async () => {
      const probe = makeProbeTool();
      const runtime = makeRuntime();
      runtime.configurePermissions({
        denialRecorder: {
          record() {
            throw new Error('audit sink down');
          },
        },
      });
      await runtime.start();
      runtime.registerTool(probe.tool);
      await expect(
        runtime.callTool({ role: 'analyst', tool: 'probe_tool', input: { value: 2 } }),
      ).rejects.toMatchObject({ reason: 'recorder-unavailable' });
      // The denied call still never reached the handler.
      expect(probe.executions()).toBe(0);
      // The runtime's own log still holds the record.
      expect(runtime.denials.some((d) => d.tool === 'probe_tool')).toBe(true);
      await runtime.close();
    });

    it('records the task identity from start() on every denial', async () => {
      const runtime = makeRuntime();
      await runtime.start({ taskId: 'task-recording-check' });
      await expect(runtime.callTool({ role: 'audit', tool: 'bash', input: {} })).rejects.toThrow(
        PermissionDeniedError,
      );
      expect(runtime.denials[0]?.taskId).toBe('task-recording-check');
      await runtime.close();
    });
  });
}

permissionSuite('MockHarnessRuntime', () => new MockHarnessRuntime('/tmp/authorization-test'));

permissionSuite(
  'DeepSeekHarnessRuntime (fake client)',
  () => new DeepSeekHarnessRuntime(validConfig, () => fakeClient('auth-session', 'ok', [])),
);

describe('role x tool matrix at the runtime boundary', () => {
  /** The application tools each role may call in-process, per the documented matrix. */
  const ALLOWED_IN_PROCESS: Record<string, ReadonlySet<string>> = {
    'workspace-lead': new Set(['write_research_packet', 'inspect_workspace']),
    analyst: new Set(['write_research_packet']),
    'zoning-scout': new Set(['write_scout_findings']),
    'document-scout': new Set(['write_scout_findings']),
    audit: new Set(['inspect_workspace']),
    verification: new Set(['write_verification_record', 'inspect_workspace']),
  };

  it('matches the documented matrix through callTool on the mock', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'prebreak-matrix-'));
    try {
      const runtime = new MockHarnessRuntime(workspaceRoot);
      await runtime.start();
      // Register the real application tools exactly as a run would.
      runtime.registerTool(makeInspectWorkspaceTool(workspaceRoot));
      runtime.registerTool(makeResearchPacketWriter(workspaceRoot));
      runtime.registerTool(makeScoutFindingsWriter(workspaceRoot));
      runtime.registerTool(makeVerificationRecordWriter(workspaceRoot));
      runtime.registerTool(makeProbeTool().tool);
      for (const [role, allowed] of Object.entries(ALLOWED_IN_PROCESS)) {
        for (const tool of [
          'probe_tool',
          'write_research_packet',
          'write_scout_findings',
          'write_verification_record',
          'inspect_workspace',
        ]) {
          const result = await runtime
            .callTool({ role, tool, input: {} })
            .then(() => 'executed' as const)
            .catch((cause: unknown) =>
              cause instanceof PermissionDeniedError ? (cause.reason as string) : 'other-error',
            );
          if (allowed.has(tool)) {
            // The permission boundary let it through: either it executed or
            // the tool's own schema rejected the empty input — either way it
            // got past authorization, which is what this asserts.
            expect(['executed', 'other-error'], `${role} x ${tool}`).toContain(result);
          } else {
            expect(result, `${role} x ${tool}`).toBe('tool-not-allowlisted');
          }
        }
      }
      expectValidDenials(runtime.denials);
      await runtime.close();
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('persists denials through the JSONL recorder, creating audit/ if needed', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'prebreak-denial-jsonl-'));
    try {
      // No audit/ directory exists: layouts like stakeholder-research-1 do
      // not create one, so the recorder must make it.
      const recorder = new JsonlFileDenialRecorder(join(workspaceRoot, 'audit', 'denials.jsonl'));
      const runtime = new MockHarnessRuntime(workspaceRoot, { denialRecorder: recorder });
      await runtime.start({ taskId: 'task-jsonl-1' });
      await expect(runtime.callTool({ role: 'audit', tool: 'bash', input: {} })).rejects.toThrow(
        PermissionDeniedError,
      );
      await runtime.close();
      const lines = readFileSync(join(workspaceRoot, 'audit', 'denials.jsonl'), 'utf8')
        .trim()
        .split('\n');
      expect(lines).toHaveLength(1);
      expect(ToolDenialRecordSchema.parse(JSON.parse(lines[0]!))).toMatchObject({
        taskId: 'task-jsonl-1',
        role: 'audit',
        tool: 'bash',
        outcome: 'denied',
      });
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('leaves every harness session-control tool granted nowhere', () => {
    const unused = DocumentedHarnessTools.filter((tool) =>
      ['subagent_fork', 'send_message', 'ask_user_question'].includes(tool),
    );
    expect(unused).toHaveLength(3);
    expect(
      defaultRoleToolPolicies().every((p) => p.tools.every((t) => !unused.includes(t as never))),
    ).toBe(true);
  });
});

describe('tool registration fails closed on a missing classification', () => {
  it('rejects a tool without a mutability class', async () => {
    const runtime = new MockHarnessRuntime('/tmp/unclassified');
    await runtime.start();
    const unclassified = {
      name: 'unclassified_tool',
      description: 'No mutability class.',
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({}),
    };
    expect(() =>
      runtime.registerTool(unclassified as unknown as Parameters<typeof runtime.registerTool>[0]),
    ).toThrow(/mutability classification/);
    await runtime.close();
  });
});

describe('delegation depth is unchanged', () => {
  it('still refuses depth 2 and depth 0 on the mock', async () => {
    const runtime = new MockHarnessRuntime('/tmp/depth');
    await runtime.start();
    await expect(runtime.launchSubagent({ ...depthOne, delegationDepth: 2 })).rejects.toThrow(
      DelegationError,
    );
    await expect(runtime.launchSubagent({ ...depthOne, delegationDepth: 0 })).rejects.toThrow(
      DelegationError,
    );
    await runtime.close();
  });
});
