import { describe, expect, it } from 'vitest';
import {
  assertRoleMayDelegate,
  defaultRoleToolPolicies,
  parseRoleToolPolicies,
  toolsForRole,
} from '../../src/harness/tool-permissions.js';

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
