import { describe, expect, it } from 'vitest';
import {
  DocumentedHarnessTools,
  ROLE_CATEGORY,
  RAW_MUTATING_TOOLS,
  assertRoleMayDelegate,
  defaultRoleToolPolicies,
  parseRoleToolPolicies,
  toolsForRole,
  PermissionPolicy,
} from '../../src/harness/tool-permissions.js';

/** Every tool any policy can name: harness-documented + application-owned. */
const ALL_TOOLS = [
  ...DocumentedHarnessTools,
  'inspect_workspace',
  'write_research_packet',
  'write_scout_findings',
  'write_verification_record',
] as const;

/** The application-owned tools' mutability classes, exactly as registered by the runtimes. */
const APPLICATION_TOOL_CLASSES: Record<string, string> = {
  inspect_workspace: 'read-only',
  write_research_packet: 'task-scoped-write',
  write_scout_findings: 'task-scoped-write',
  write_verification_record: 'task-scoped-write',
};

/**
 * The documented PB-015 matrix. A = allowed. Everything else is denied by
 * default — the tests derive the denial expectations from this table, so a
 * policy edit that drifts from the docs fails here first.
 */
const MATRIX: Record<string, ReadonlySet<string>> = {
  'workspace-lead': new Set([
    'read',
    'inspect_workspace',
    'todo_write',
    'write_research_packet',
    'subagent',
  ]),
  analyst: new Set(['read', 'write_research_packet']),
  'zoning-scout': new Set(['read', 'web_search', 'web_fetch', 'write_scout_findings']),
  'document-scout': new Set(['read', 'web_search', 'web_fetch', 'write_scout_findings']),
  // PB-035: reads its assignment's artifacts; every write path stays with the
  // orchestration around it.
  'document-researcher': new Set(['read']),
  // PB-031: reads its assignment's verified PB-024/PB-025 artifacts; every
  // write path stays with the orchestration around it.
  'site-parcel-researcher': new Set(['read']),
  // PB-032: reads only; its inline-evidence request narrows that to no tools.
  'land-use-researcher': new Set(['read']),
  // PB-034: reads only; its inline PB-027 outcome request narrows that to no tools.
  'physical-services-researcher': new Set(['read']),
  // PB-036: reads its assignment's verified PB-030 planning-history artifact
  // (including the comparables kept aside for it); every write path stays
  // with the orchestration around it.
  'planning-history-researcher': new Set(['read']),
  audit: new Set(['read', 'inspect_workspace']),
  verification: new Set(['read', 'inspect_workspace', 'write_verification_record']),
};

describe('parseRoleToolPolicies', () => {
  it('accepts the default policy table', () => {
    expect(() => parseRoleToolPolicies(defaultRoleToolPolicies())).not.toThrow();
  });

  it('rejects a non-lead role holding delegation tools', () => {
    const table = defaultRoleToolPolicies().map((p) =>
      p.role === 'analyst' ? { role: p.role, tools: ['read', 'subagent'] } : p,
    );
    expect(() => parseRoleToolPolicies(table)).toThrow(/may not hold delegation tools/);
  });

  it('treats every agent-starting harness tool as a delegation tool', () => {
    for (const tool of ['subagent_fork', 'workflow', 'ralph']) {
      const table = defaultRoleToolPolicies().map((p) =>
        p.role === 'zoning-scout' ? { role: p.role, tools: ['read', tool] } : p,
      );
      expect(() => parseRoleToolPolicies(table), tool).toThrow(/may not hold delegation tools/);
    }
  });

  it('rejects a table without the lead', () => {
    const noLead = defaultRoleToolPolicies().filter((p) => p.role !== 'workspace-lead');
    expect(() => parseRoleToolPolicies(noLead)).toThrow(/must include "workspace-lead"/);
  });

  it('rejects duplicate roles', () => {
    const table = [...defaultRoleToolPolicies(), defaultRoleToolPolicies()[0]!];
    expect(() => parseRoleToolPolicies(table)).toThrow(/duplicate policy/);
  });

  it('rejects malformed tool names', () => {
    const table = defaultRoleToolPolicies().map((p) =>
      p.role === 'analyst' ? { role: p.role, tools: ['Not A Tool'] } : p,
    );
    expect(() => parseRoleToolPolicies(table)).toThrow();
  });
});

describe('delegation rule', () => {
  it('permits only the lead to delegate', () => {
    expect(() => assertRoleMayDelegate('workspace-lead')).not.toThrow();
    expect(() => assertRoleMayDelegate('zoning-scout')).toThrow(/only "workspace-lead" may/);
  });
});

describe('toolsForRole', () => {
  it('returns the role allowlist', () => {
    const policies = defaultRoleToolPolicies();
    expect(toolsForRole(policies, 'zoning-scout')).toContain('web_search');
    expect(() => toolsForRole(policies, 'unknown-role')).toThrow(/no tool policy/);
  });
});

describe('default policy matrix (PB-015)', () => {
  it('gives every concrete role exactly its documented allowlist', () => {
    const policy = PermissionPolicy.create(
      defaultRoleToolPolicies(),
      APPLICATION_TOOL_CLASSES as never,
    );
    for (const [role, allowed] of Object.entries(MATRIX)) {
      expect([...allowed].sort(), `allowlist for ${role}`).toEqual(
        [...policy.toolsFor(role)].sort(),
      );
    }
  });

  it('denies every unlisted role x tool pair (default deny)', () => {
    const policy = PermissionPolicy.create(
      defaultRoleToolPolicies(),
      APPLICATION_TOOL_CLASSES as never,
    );
    for (const [role, allowed] of Object.entries(MATRIX)) {
      for (const tool of ALL_TOOLS) {
        const decision = policy.check(role, tool);
        if (allowed.has(tool)) {
          expect(decision, `${role} x ${tool}`).toEqual({ allowed: true });
        } else {
          expect(decision, `${role} x ${tool}`).toMatchObject({ allowed: false });
        }
      }
    }
  });

  it('grants raw filesystem and shell tools to no role', () => {
    const policy = PermissionPolicy.create(defaultRoleToolPolicies());
    for (const role of Object.keys(MATRIX)) {
      for (const tool of RAW_MUTATING_TOOLS) {
        expect(policy.check(role, tool), `${role} x ${tool}`).toMatchObject({
          allowed: false,
          reason: 'tool-not-allowlisted',
        });
      }
    }
  });

  it('grants subagent_fork, send_message, and ask_user_question to no role', () => {
    const policy = PermissionPolicy.create(defaultRoleToolPolicies());
    for (const role of Object.keys(MATRIX)) {
      for (const tool of ['subagent_fork', 'send_message', 'ask_user_question']) {
        expect(policy.check(role, tool), `${role} x ${tool}`).toMatchObject({ allowed: false });
      }
    }
  });

  it('denies unknown roles and tools with the structured reasons', () => {
    const policy = PermissionPolicy.create(defaultRoleToolPolicies());
    expect(policy.check('intruder-role', 'read')).toMatchObject({
      allowed: false,
      reason: 'role-unknown',
    });
    expect(policy.check('audit', 'totally_unknown_tool')).toMatchObject({
      allowed: false,
      reason: 'tool-unknown',
      category: 'unknown',
    });
    // A known role with no policy row (custom table missing it).
    const noAudit = new PermissionPolicy(
      defaultRoleToolPolicies().filter((p) => p.role !== 'audit'),
    );
    expect(noAudit.check('audit', 'read')).toMatchObject({
      allowed: false,
      reason: 'policy-missing',
    });
    expect(policy.toolsFor('intruder-role')).toEqual([]);
  });

  it('rejects a hand-built table that gives a read-only category a mutating tool', () => {
    const policy = new PermissionPolicy([
      { role: 'workspace-lead', tools: ['read'] },
      { role: 'audit', tools: ['read', 'bash'] },
    ]);
    expect(policy.check('audit', 'bash')).toMatchObject({
      allowed: false,
      reason: 'read-only-role',
      category: 'administrative',
    });
    // A canonical-write tool is ungrantable for every role — the canonical
    // rule fires before the category rule, and either way the call is denied.
    const classifier = { adopt_evidence: 'canonical-write' } as const;
    const withCanonical = new PermissionPolicy(
      [
        { role: 'workspace-lead', tools: ['read'] },
        { role: 'audit', tools: ['read', 'adopt_evidence'] },
      ],
      classifier,
    );
    expect(withCanonical.check('audit', 'adopt_evidence')).toMatchObject({
      allowed: false,
      reason: 'tool-not-allowlisted',
      category: 'canonical-write',
    });
  });

  it('rejects delegation tools for a non-lead role even in a hand-built table', () => {
    const policy = new PermissionPolicy([{ role: 'analyst', tools: ['read', 'subagent'] }]);
    expect(policy.check('analyst', 'subagent')).toMatchObject({
      allowed: false,
      reason: 'delegation-not-permitted',
    });
  });
});

describe('role categories', () => {
  it('maps every concrete role into its functional category', () => {
    expect(ROLE_CATEGORY['workspace-lead']).toBe('workspace-lead');
    expect(ROLE_CATEGORY.analyst).toBe('specialist');
    expect(ROLE_CATEGORY['document-researcher']).toBe('specialist');
    expect(ROLE_CATEGORY['site-parcel-researcher']).toBe('specialist');
    expect(ROLE_CATEGORY['land-use-researcher']).toBe('specialist');
    expect(ROLE_CATEGORY['physical-services-researcher']).toBe('specialist');
    expect(ROLE_CATEGORY['zoning-scout']).toBe('case-scout');
    expect(ROLE_CATEGORY['document-scout']).toBe('case-scout');
    expect(ROLE_CATEGORY.audit).toBe('audit');
    expect(ROLE_CATEGORY.verification).toBe('verification');
  });

  it('treats Specialist and Case Scout as categories, not role IDs', () => {
    const policy = PermissionPolicy.create(defaultRoleToolPolicies());
    // The category names themselves are not roles: they get no tools.
    expect(policy.check('specialist', 'read')).toMatchObject({
      allowed: false,
      reason: 'role-unknown',
    });
    expect(policy.check('case-scout', 'read')).toMatchObject({
      allowed: false,
      reason: 'role-unknown',
    });
    // The concrete roles do.
    expect(policy.check('analyst', 'read')).toEqual({ allowed: true });
    expect(policy.check('zoning-scout', 'read')).toEqual({ allowed: true });
  });
});

describe('raw tool restriction', () => {
  it('rejects a non-lead role holding raw filesystem or shell tools', () => {
    for (const tool of RAW_MUTATING_TOOLS) {
      const table = defaultRoleToolPolicies().map((p) =>
        p.role === 'analyst' ? { role: p.role, tools: ['read', tool] } : p,
      );
      expect(() => parseRoleToolPolicies(table), tool).toThrow(
        /may not hold raw filesystem or shell tools/,
      );
    }
  });

  it('still rejects non-lead roles holding delegation tools', () => {
    const table = defaultRoleToolPolicies().map((p) =>
      p.role === 'verification' ? { role: p.role, tools: ['read', 'subagent'] } : p,
    );
    expect(() => parseRoleToolPolicies(table)).toThrow(/may not hold delegation tools/);
  });
});
