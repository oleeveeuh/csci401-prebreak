/**
 * PB-017: the only way to launch a child agent. Only the Workspace Lead may
 * launch one, exactly one level below itself, and the child may not launch
 * agents of its own.
 *
 * The checks run on both sides of the launch. Before it, the request is
 * refused unless the launcher is the Lead, the depth is one, the target is
 * not another Lead, and the child is offered no delegation tool. After it,
 * the result is refused if the child launched agents (the harness reports
 * them as child sessions), because what it returned may rest on work a
 * deeper agent did.
 */
import { DELEGATION_TOOLS, LEAD_ROLE } from '../harness/tool-permissions.js';
import type { HarnessRuntime, SubagentRequest, SubagentResult } from '../harness/types.js';
import type { DelegationRejectionKind } from '../schemas/workspace-lead.js';
import { MAX_DELEGATION_DEPTH } from './budget-controller.js';

/** A refused delegation; the caller records `rejection`. */
export class DelegationRejectedError extends Error {
  constructor(
    readonly rejection: {
      kind: DelegationRejectionKind;
      launcherRole: string;
      role: string;
      delegationDepth: number;
      sessionIds: string[];
      message: string;
    },
    /** Set for 'child-agent': the child ran, so its usage still counts. */
    readonly result?: SubagentResult,
  ) {
    super(rejection.message);
    this.name = 'DelegationRejectedError';
  }
}

function refuse(
  kind: DelegationRejectionKind,
  launcherRole: string,
  request: SubagentRequest,
  message: string,
): never {
  throw new DelegationRejectedError({
    kind,
    launcherRole,
    role: request.role,
    delegationDepth: request.delegationDepth,
    sessionIds: [],
    message,
  });
}

/**
 * Check a launch before it happens.
 * @throws DelegationRejectedError naming the rule the launch breaks.
 */
export function checkDelegation(launcherRole: string, request: SubagentRequest): void {
  if (launcherRole !== LEAD_ROLE) {
    refuse(
      'non-lead-role',
      launcherRole,
      request,
      `role "${launcherRole}" may not launch agents; only "${LEAD_ROLE}" may delegate`,
    );
  }
  if (request.delegationDepth !== MAX_DELEGATION_DEPTH) {
    refuse(
      'depth',
      launcherRole,
      request,
      `delegation depth ${request.delegationDepth} is not allowed; agents run exactly ` +
        `${MAX_DELEGATION_DEPTH} level below the Workspace Lead`,
    );
  }
  if (request.role === LEAD_ROLE) {
    refuse(
      'lead-as-child',
      launcherRole,
      request,
      `the Workspace Lead may not launch another "${LEAD_ROLE}", which could delegate again`,
    );
  }
  const offered = request.toolAllowlist.filter((tool) => DELEGATION_TOOLS.includes(tool));
  if (offered.length > 0) {
    refuse(
      'delegation-tool',
      launcherRole,
      request,
      `a "${request.role}" child may not be given delegation tools: ${offered.join(', ')}`,
    );
  }
}

/**
 * Launch one child agent for `launcherRole`, enforcing every delegation rule.
 * @throws DelegationRejectedError when a rule is broken, before or after the launch.
 */
export async function launchSpecialist(
  runtime: HarnessRuntime,
  launcherRole: string,
  request: SubagentRequest,
): Promise<SubagentResult> {
  checkDelegation(launcherRole, request);
  const result = await runtime.launchSubagent(request);
  if (result.childSessionIds.length > 0) {
    throw new DelegationRejectedError(
      {
        kind: 'child-agent',
        launcherRole,
        role: request.role,
        delegationDepth: request.delegationDepth,
        sessionIds: [result.sessionId, ...result.childSessionIds],
        message:
          `the "${request.role}" child launched ${result.childSessionIds.length} agent(s) of ` +
          'its own; its result is not adopted',
      },
      result,
    );
  }
  return result;
}
