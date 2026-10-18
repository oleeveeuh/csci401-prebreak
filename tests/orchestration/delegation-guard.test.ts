/**
 * PB-017: role-based delegation tests. Only the Workspace Lead may launch an
 * agent, exactly one level deep, and no child may create another agent.
 */
import { describe, expect, it } from 'vitest';
import { MockHarnessRuntime } from '../../src/harness/mock-runtime.js';
import {
  DELEGATION_TOOLS,
  defaultRoleToolPolicies,
  KnownRoles,
  LEAD_ROLE,
  toolsForRole,
} from '../../src/harness/tool-permissions.js';
import type { SubagentRequest } from '../../src/harness/types.js';
import {
  checkDelegation,
  DelegationRejectedError,
  launchSpecialist,
} from '../../src/orchestration/delegation-guard.js';
import { DelegationRejection } from '../../src/schemas/workspace-lead.js';
import { packetFor, ScriptedRuntime } from '../helpers/lead-fixtures.js';

const request = (overrides: Partial<SubagentRequest> = {}): SubagentRequest => ({
  role: 'zoning-scout',
  systemPrompt: 'test',
  task: 'test',
  delegationDepth: 1,
  toolAllowlist: ['read'],
  limits: { maxElapsedMs: 1000 },
  ...overrides,
});

async function startedMock(): Promise<MockHarnessRuntime> {
  const runtime = new MockHarnessRuntime('/tmp/prebreak-delegation-test');
  await runtime.start();
  return runtime;
}

async function rejectionOf(action: () => Promise<unknown>): Promise<DelegationRejectedError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(DelegationRejectedError);
    return error as DelegationRejectedError;
  }
  return expect.unreachable('expected DelegationRejectedError');
}

/** Every role a launch could come from: the known roles, plus a future one. */
const LAUNCHERS = [...KnownRoles.options, 'case-scout'];

describe('only the Workspace Lead may launch agents', () => {
  it('lets the Lead launch a child agent', async () => {
    const runtime = await startedMock();
    const result = await launchSpecialist(runtime, LEAD_ROLE, request());
    expect(result.sessionId).toMatch(/^mock-subagent-/);
    expect(runtime.launchedRuns).toHaveLength(1);
  });

  for (const launcher of LAUNCHERS.filter((role) => role !== LEAD_ROLE)) {
    it(`rejects a launch by "${launcher}" before anything runs`, async () => {
      const runtime = await startedMock();
      const error = await rejectionOf(() => launchSpecialist(runtime, launcher, request()));
      expect(error.rejection).toMatchObject({
        kind: 'non-lead-role',
        launcherRole: launcher,
        role: 'zoning-scout',
      });
      expect(runtime.launchedRuns).toEqual([]);
    });
  }

  it('lets the Lead launch each specialist role it may delegate to', async () => {
    for (const role of KnownRoles.options.filter((known) => known !== LEAD_ROLE)) {
      const runtime = await startedMock();
      await expect(launchSpecialist(runtime, LEAD_ROLE, request({ role }))).resolves.toBeDefined();
    }
  });
});

describe('delegation is exactly one level deep', () => {
  for (const depth of [0, 2, 3]) {
    it(`rejects depth ${depth}`, () => {
      expect(() => checkDelegation(LEAD_ROLE, request({ delegationDepth: depth }))).toThrow(
        DelegationRejectedError,
      );
      try {
        checkDelegation(LEAD_ROLE, request({ delegationDepth: depth }));
      } catch (error) {
        expect((error as DelegationRejectedError).rejection.kind).toBe('depth');
      }
    });
  }

  it('rejects launching another Workspace Lead, which could delegate again', async () => {
    const runtime = await startedMock();
    const error = await rejectionOf(() =>
      launchSpecialist(runtime, LEAD_ROLE, request({ role: LEAD_ROLE })),
    );
    expect(error.rejection.kind).toBe('lead-as-child');
    expect(runtime.launchedRuns).toEqual([]);
  });
});

describe('no child agent can create another agent', () => {
  for (const tool of DELEGATION_TOOLS) {
    it(`refuses to give a child the "${tool}" tool`, async () => {
      const runtime = await startedMock();
      const error = await rejectionOf(() =>
        launchSpecialist(runtime, LEAD_ROLE, request({ toolAllowlist: ['read', tool] })),
      );
      expect(error.rejection.kind).toBe('delegation-tool');
      expect(runtime.launchedRuns).toEqual([]);
    });
  }

  it('gives no specialist role a delegation tool in the default policy', () => {
    const policies = defaultRoleToolPolicies();
    for (const role of KnownRoles.options.filter((known) => known !== LEAD_ROLE)) {
      const tools = toolsForRole(policies, role);
      expect(
        tools.filter((tool) => DELEGATION_TOOLS.includes(tool)),
        role,
      ).toEqual([]);
      expect(() =>
        checkDelegation(LEAD_ROLE, request({ role, toolAllowlist: tools })),
      ).not.toThrow();
    }
  });

  it('rejects the result of a child that launched agents of its own', async () => {
    const runtime = new ScriptedRuntime('/tmp/prebreak-delegation-test', () => ({
      packet: packetFor('parcel.apn', 'evidenced'),
      childSessionIds: ['grandchild-1', 'grandchild-2'],
    }));
    await runtime.start();
    const error = await rejectionOf(() => launchSpecialist(runtime, LEAD_ROLE, request()));
    expect(error.rejection).toMatchObject({
      kind: 'child-agent',
      sessionIds: ['scripted-1', 'grandchild-1', 'grandchild-2'],
    });
    expect(error.rejection.message).toMatch(/launched 2 agent\(s\) of its own/);
    // The child did run, so its usage is handed back to be counted.
    expect(error.result?.usage.toolCalls).toBe(1);
  });

  it('describes every rejection as a valid record once a field and time are added', async () => {
    const runtime = await startedMock();
    const error = await rejectionOf(() => launchSpecialist(runtime, 'analyst', request()));
    expect(
      DelegationRejection.safeParse({
        ...error.rejection,
        fieldId: 'parcel.apn',
        at: '2026-10-17T12:00:00.000Z',
      }).success,
    ).toBe(true);
  });
});
