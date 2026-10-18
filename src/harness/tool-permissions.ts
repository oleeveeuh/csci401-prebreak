/**
 * Per-role tool allowlists.
 *
 * Roles are a Prebreak concept: the Workspace Lead and each specialist role
 * get an explicit allowlist of harness tool names they may use. Two layers
 * enforce permissions:
 *
 *  1. The harness runtime enforces filesystem permissions through its
 *     sandbox (`read-only` / `workspace-write` / `danger-full-access`) and
 *     asks for approval on risky actions; see profile-config.ts.
 *  2. This module holds the application-owned role policy the Workspace
 *     Lead applies when composing delegations, and the delegation rule:
 *     only the Workspace Lead may launch subagents, and only one level deep.
 *
 * Tool names below are the stable model-facing names documented by the
 * installed harness (@deepseek-ai/dsh 0.1.5-rc.2, dsh-base bundle): the file
 * tools (read, write, edit), the shell tool, the web tools, the delegation
 * tools, and task/goal tracking. Names are validated as shape-checked
 * strings so new harness tools can be adopted without a code change here.
 */
import { z } from 'zod';

/** Harness tool name: lowercase snake_case identifiers. */
export const HarnessToolName = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be a lowercase snake_case tool name');
export type HarnessToolName = z.infer<typeof HarnessToolName>;

/** Tool names documented by the installed harness (see module comment for provenance). */
export const DocumentedHarnessTools = [
  'read',
  'write',
  'edit',
  'str_replace_editor',
  'bash',
  'web_search',
  'web_fetch',
  'subagent',
  'subagent_fork',
  'send_message',
  'todo_write',
  'ask_user_question',
] as const;

/**
 * Delegation tools: only the Workspace Lead role may hold these. Every harness
 * tool that starts another agent belongs here: `workflow` fans a script out
 * over subagents, and `ralph` runs a loop of fresh child agents.
 */
export const DELEGATION_TOOLS: readonly string[] = [
  'subagent',
  'subagent_fork',
  'workflow',
  'ralph',
];

/** The role permitted to launch subagents, at depth 1 only. */
export const LEAD_ROLE = 'workspace-lead' as const;

/** Roles the pipeline defines today. New specialist roles are added as tickets land. */
export const KnownRoles = z.enum([LEAD_ROLE, 'zoning-scout', 'document-scout', 'analyst']);
export type KnownRole = z.infer<typeof KnownRoles>;

/** One role's tool policy. */
export const RoleToolPolicy = z.strictObject({
  role: KnownRoles,
  tools: z.array(HarnessToolName).min(1),
});
export type RoleToolPolicy = z.infer<typeof RoleToolPolicy>;

/** The full policy table for a run. */
export const RoleToolPolicies = z.array(RoleToolPolicy).min(1);
export type RoleToolPolicies = z.infer<typeof RoleToolPolicies>;

/** Error thrown for tool-permission misconfiguration or violations. */
export class ToolPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolPermissionError';
  }
}

/**
 * Validate a role policy table.
 * @throws ToolPermissionError when a non-lead role holds delegation tools,
 * when a role appears twice, or when the table has no lead.
 */
export function parseRoleToolPolicies(input: unknown): RoleToolPolicies {
  const policies = RoleToolPolicies.parse(input);
  const seen = new Set<string>();
  for (const policy of policies) {
    if (seen.has(policy.role)) {
      throw new ToolPermissionError(`duplicate policy for role "${policy.role}"`);
    }
    seen.add(policy.role);
    if (policy.role !== LEAD_ROLE) {
      const held = policy.tools.filter((t) => DELEGATION_TOOLS.includes(t));
      if (held.length > 0) {
        throw new ToolPermissionError(
          `role "${policy.role}" may not hold delegation tools (${held.join(', ')}); ` +
            `only "${LEAD_ROLE}" may launch subagents`,
        );
      }
    }
  }
  if (!seen.has(LEAD_ROLE)) {
    throw new ToolPermissionError(`policy table must include "${LEAD_ROLE}"`);
  }
  return policies;
}

/** The default policy table shipped with the foundation. */
export function defaultRoleToolPolicies(): RoleToolPolicies {
  return [
    {
      role: LEAD_ROLE,
      tools: ['read', 'write', 'edit', 'bash', 'web_search', 'web_fetch', 'todo_write', 'subagent'],
    },
    {
      role: 'zoning-scout',
      tools: ['read', 'web_search', 'web_fetch'],
    },
    {
      role: 'document-scout',
      tools: ['read', 'web_search', 'web_fetch'],
    },
    {
      role: 'analyst',
      tools: ['read', 'bash', 'write'],
    },
  ];
}

/**
 * Assert a role may delegate. The one-level limit itself is enforced by the
 * budget controller's maxDelegationDepth (= 1); this guard keeps the rule
 * local to the policy layer too.
 */
export function assertRoleMayDelegate(role: string): void {
  if (role !== LEAD_ROLE) {
    throw new ToolPermissionError(
      `role "${role}" may not launch subagents; only "${LEAD_ROLE}" may delegate`,
    );
  }
}

/** Look up the allowlist for a role. */
export function toolsForRole(policies: RoleToolPolicies, role: string): readonly string[] {
  const policy = policies.find((p) => p.role === role);
  if (policy === undefined) {
    throw new ToolPermissionError(`no tool policy for role "${role}"`);
  }
  return policy.tools;
}
