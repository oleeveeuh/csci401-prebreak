/**
 * Per-role tool allowlists.
 *
 * Roles are a Prebreak concept: the Workspace Lead and each specialist role
 * get an explicit allowlist of tools they may use. Three layers enforce
 * permissions:
 *
 *  1. The harness runtime enforces filesystem permissions through its
 *     sandbox (`read-only` / `workspace-write` / `danger-full-access`) and
 *     asks for approval on risky actions; see profile-config.ts.
 *  2. This module holds the application-owned role policy — every concrete
 *     role's explicit allowlist, the delegation rule (only the Workspace
 *     Lead launches subagents, one level deep), and the default-deny
 *     decision engine (`PermissionPolicy`).
 *  3. The adapters re-check permission at the tool-execution boundary
 *     (`HarnessRuntime.callTool`) and at session start (`run` /
 *     `launchSubagent`), recording every denial.
 *
 * Tool names below are the stable model-facing names documented by the
 * installed harness (@deepseek-ai/dsh 0.1.5-rc.2, dsh-base bundle) plus the
 * application-owned typed tools in src/tools/ (inspect_workspace,
 * write_research_packet, write_scout_findings, write_verification_record).
 * Names are validated as shape-checked strings so new tools can be adopted
 * without a code change here.
 */
import { z } from 'zod';
import type { DenialReason, ToolMutabilityClass } from './types.js';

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
 * Mutability classes of the documented harness tools. Any harness tool not
 * listed here is unknown to policy and denied for every role. Raw mutating
 * tools are 'administrative': powerful enough to write any workspace area,
 * so no default role policy grants them (see defaultRoleToolPolicies).
 * The agent-starting tools (`workflow`, `ralph`) are 'control' like the
 * other delegation tools.
 */
export const HARNESS_TOOL_MUTABILITY: Readonly<Record<string, ToolMutabilityClass>> = {
  read: 'read-only',
  web_search: 'read-only',
  web_fetch: 'read-only',
  write: 'administrative',
  edit: 'administrative',
  str_replace_editor: 'administrative',
  bash: 'administrative',
  todo_write: 'control',
  ask_user_question: 'control',
  send_message: 'control',
  subagent: 'control',
  subagent_fork: 'control',
  workflow: 'control',
  ralph: 'control',
};

/**
 * Raw filesystem and shell tools. They are workspace-wide: the harness
 * sandbox cannot distinguish an allowed write to research/ from a forbidden
 * write to evidence/ or output/. Non-lead role policies may never hold them
 * (validated in parseRoleToolPolicies), and no default policy grants them to
 * the Lead either — typed, path-constrained tools replaced them in PB-015.
 */
export const RAW_MUTATING_TOOLS: readonly string[] = [
  'write',
  'edit',
  'str_replace_editor',
  'bash',
];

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

/**
 * Functional role categories. Specialist and Case Scout are CATEGORIES, not
 * role IDs: concrete roles (analyst, zoning-scout, document-scout, …) map
 * into them via ROLE_CATEGORY. New concrete roles must be added to KnownRoles
 * and given a policy row; the category mapping decides shared rules such as
 * which categories are fully read-only.
 */
export const RoleCategory = z.enum([
  'workspace-lead',
  'specialist',
  'case-scout',
  'audit',
  'verification',
]);
export type RoleCategory = z.infer<typeof RoleCategory>;

/** Roles the pipeline defines today. New roles are added as tickets land. */
export const KnownRoles = z.enum([
  LEAD_ROLE,
  'zoning-scout',
  'document-scout',
  'analyst',
  'document-researcher',
  'site-parcel-researcher',
  'land-use-researcher',
  'physical-services-researcher',
  'planning-history-researcher',
  'audit',
  'verification',
]);
export type KnownRole = z.infer<typeof KnownRoles>;

/** Maps every concrete role to its functional category. */
export const ROLE_CATEGORY: Readonly<Record<KnownRole, RoleCategory>> = {
  [LEAD_ROLE]: 'workspace-lead',
  analyst: 'specialist',
  'document-researcher': 'specialist',
  'site-parcel-researcher': 'specialist',
  'land-use-researcher': 'specialist',
  'physical-services-researcher': 'specialist',
  'planning-history-researcher': 'specialist',
  'zoning-scout': 'case-scout',
  'document-scout': 'case-scout',
  audit: 'audit',
  verification: 'verification',
};

/** Categories that may hold read-only tools only. Their policies are additionally guarded at runtime. */
export const READ_ONLY_CATEGORIES: readonly RoleCategory[] = ['audit'];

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
 * @throws ToolPermissionError when a non-lead role holds delegation tools or
 * raw mutating tools, when a role appears twice, or when the table has no lead.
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
      const delegation = policy.tools.filter((t) => DELEGATION_TOOLS.includes(t));
      if (delegation.length > 0) {
        throw new ToolPermissionError(
          `role "${policy.role}" may not hold delegation tools (${delegation.join(', ')}); ` +
            `only "${LEAD_ROLE}" may launch subagents`,
        );
      }
      const raw = policy.tools.filter((t) => RAW_MUTATING_TOOLS.includes(t));
      if (raw.length > 0) {
        throw new ToolPermissionError(
          `role "${policy.role}" may not hold raw filesystem or shell tools (${raw.join(', ')}); ` +
            'use the typed, area-constrained tools instead',
        );
      }
    }
  }
  if (!seen.has(LEAD_ROLE)) {
    throw new ToolPermissionError(`policy table must include "${LEAD_ROLE}"`);
  }
  return policies;
}

/**
 * The default policy table shipped with the pipeline (PB-015). Every concrete
 * role has an explicit allowlist; anything unlisted is denied by default.
 *
 * - Raw filesystem and shell tools (write, edit, str_replace_editor, bash)
 *   appear in NO policy: typed tools own every agent-facing write, and the
 *   raw tools stay available only to explicitly constructed custom policies.
 * - The Lead has no web tools: research is delegated, not performed.
 * - audit is fully read-only. verification's only write is its own
 *   non-canonical assessment record under verification/.
 * - The PB-035 document-researcher holds exactly `read`: it interprets the
 *   assignment's verified artifacts inside the workspace and returns its
 *   result as the structured session reply; every write path (packets,
 *   evidence, export) belongs to the orchestration around it.
 * - The PB-031 site-parcel-researcher holds exactly `read`, for the same
 *   reason: it interprets the verified PB-024/PB-025 artifacts and returns
 *   its result as the structured session reply.
 * - The PB-032 land-use-researcher holds exactly `read` as well; its
 *   assignment request narrows that to no tools because the caller supplies
 *   the lookup evidence inline (see docs/land-use-agent.md).
 * - The PB-034 physical-services-researcher holds exactly `read` for the
 *   same reason: the caller supplies PB-027's outcome inline and the request
 *   narrows the allowlist to no tools (see docs/physical-services-agent.md).
 * - The PB-036 planning-history-researcher holds exactly `read`, for the
 *   same reason: it interprets the verified PB-030 planning-history
 *   artifact (including the comparables kept aside for it) and returns its
 *   result as the structured session reply.
 * - subagent_fork, send_message, and ask_user_question are granted nowhere.
 */
export function defaultRoleToolPolicies(): RoleToolPolicies {
  return [
    {
      role: LEAD_ROLE,
      tools: ['read', 'inspect_workspace', 'todo_write', 'write_research_packet', 'subagent'],
    },
    {
      role: 'zoning-scout',
      tools: ['read', 'web_search', 'web_fetch', 'write_scout_findings'],
    },
    {
      role: 'document-scout',
      tools: ['read', 'web_search', 'web_fetch', 'write_scout_findings'],
    },
    {
      role: 'analyst',
      tools: ['read', 'write_research_packet'],
    },
    {
      role: 'document-researcher',
      tools: ['read'],
    },
    {
      role: 'site-parcel-researcher',
      tools: ['read'],
    },
    {
      role: 'land-use-researcher',
      tools: ['read'],
    },
    {
      role: 'physical-services-researcher',
      tools: ['read'],
    },
    {
      role: 'planning-history-researcher',
      tools: ['read'],
    },
    {
      role: 'audit',
      tools: ['read', 'inspect_workspace'],
    },
    {
      role: 'verification',
      tools: ['read', 'inspect_workspace', 'write_verification_record'],
    },
  ];
}

/** The outcome of one authorization check. */
export type PermissionDecision =
  | { allowed: true }
  | { allowed: false; reason: DenialReason; category: ToolMutabilityClass | 'unknown' };

/**
 * The default-deny decision engine over a parsed policy table.
 *
 * Check order (each step fails closed):
 *  1. unknown role          -> 'role-unknown'
 *  2. role without a policy -> 'policy-missing'
 *  3. unclassifiable tool   -> 'tool-unknown' (never registered, never documented)
 *  4. canonical-write tool  -> 'tool-not-allowlisted' for EVERY role: canonical
 *     evidence/output writes belong to deterministic services, so no role —
 *     including the Workspace Lead — may hold them, even in a hand-built table
 *  5. tool not in the role's allowlist -> 'tool-not-allowlisted'
 *     (this is also why a newly registered tool stays denied: it is in no
 *     allowlist until a policy update grants it)
 *  6. a read-only category holding a non-read-only tool -> 'read-only-role'
 *  7. a non-lead role holding a delegation tool -> 'delegation-not-permitted'
 *
 * Steps 4, 6, and 7 re-check what parseRoleToolPolicies cannot see (tool
 * classes) or what a hand-built table might bypass.
 */
export class PermissionPolicy {
  private readonly byRole = new Map<string, RoleToolPolicy>();

  constructor(
    policies: RoleToolPolicies,
    private readonly applicationToolClasses: Readonly<Record<string, ToolMutabilityClass>> = {},
  ) {
    for (const policy of policies) {
      this.byRole.set(policy.role, policy);
    }
  }

  /** Parse and validate caller input, then build the policy. */
  static create(
    input: unknown,
    applicationToolClasses: Readonly<Record<string, ToolMutabilityClass>> = {},
  ): PermissionPolicy {
    return new PermissionPolicy(parseRoleToolPolicies(input), applicationToolClasses);
  }

  /** The tool's mutability class, or undefined when unknown to policy. */
  classify(tool: string): ToolMutabilityClass | undefined {
    return this.applicationToolClasses[tool] ?? HARNESS_TOOL_MUTABILITY[tool];
  }

  check(role: string, tool: string): PermissionDecision {
    const category: ToolMutabilityClass | 'unknown' = this.classify(tool) ?? 'unknown';
    const deny = (reason: DenialReason): PermissionDecision => ({
      allowed: false,
      reason,
      category,
    });
    if (!KnownRoles.safeParse(role).success) return deny('role-unknown');
    const policy = this.byRole.get(role);
    if (policy === undefined) return deny('policy-missing');
    if (category === 'unknown') return deny('tool-unknown');
    // Canonical writes are service-owned: ungrantable to every role, in any table.
    if (category === 'canonical-write') return deny('tool-not-allowlisted');
    if (!policy.tools.includes(tool)) return deny('tool-not-allowlisted');
    const roleCategory = ROLE_CATEGORY[role as KnownRole];
    if (READ_ONLY_CATEGORIES.includes(roleCategory) && category !== 'read-only') {
      return deny('read-only-role');
    }
    if (role !== LEAD_ROLE && DELEGATION_TOOLS.includes(tool)) {
      return deny('delegation-not-permitted');
    }
    return { allowed: true };
  }

  /** The role's allowlist; empty for unknown or policy-less roles (never throws). */
  toolsFor(role: string): readonly string[] {
    return this.byRole.get(role)?.tools ?? [];
  }

  /** True when the role is known AND has a policy row. */
  knowsRole(role: string): boolean {
    return KnownRoles.safeParse(role).success && this.byRole.has(role);
  }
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

/** Look up the allowlist for a role. Throws for a role without a policy row. */
export function toolsForRole(policies: RoleToolPolicies, role: string): readonly string[] {
  const policy = policies.find((p) => p.role === role);
  if (policy === undefined) {
    throw new ToolPermissionError(`no tool policy for role "${role}"`);
  }
  return policy.tools;
}
