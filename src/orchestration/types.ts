/**
 * Orchestration contracts shared by the Workspace Lead, the budget
 * controller, and workspace initialization.
 */
import type { BudgetLimits } from '../schemas/run-record.js';
import type { RoleToolPolicies } from '../harness/tool-permissions.js';
import type { HarnessRuntime } from '../harness/types.js';

/** Where the role policy table lives in orchestration config. */
export interface OrchestrationConfig {
  limits: BudgetLimits;
  roleToolPolicies: RoleToolPolicies;
}

/** The Workspace Lead is the only delegating role. */
export const WORKSPACE_LEAD_ROLE = 'workspace-lead';

/** Minimal view of a run the Lead executes. */
export interface LeadRunOutcome {
  runId: string;
  workspacePath: string;
  status: 'completed' | 'failed' | 'budget-exhausted';
  /** Path of the written run record (audit/audit-draft.json). */
  runRecordPath: string;
  failures: Array<{ kind: string; message: string }>;
}

/** Dependencies the Workspace Lead needs; injectable for tests. */
export interface WorkspaceLeadDeps {
  runtime: HarnessRuntime;
  limits: BudgetLimits;
}
