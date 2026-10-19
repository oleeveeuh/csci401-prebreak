/**
 * PB-016: the Workspace Lead's plan. Planning is deterministic code, not a
 * model call: the same workspace always produces the same initial plan.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Jurisdiction } from '../schemas/project-input.js';
import type { BudgetLimits } from '../schemas/run-record.js';
import { LeadPlan, type LeadStep, type SpecialistRole } from '../schemas/workspace-lead.js';
import { defaultBudgetLimits } from './budget-controller.js';
import type { LeadState } from './lead-state.js';

export const LEAD_PLAN_FILE = 'plan/lead-plan.json';

/** Delegations allowed per field before its step is finished or dropped. */
export const DEFAULT_MAX_ATTEMPTS_PER_FIELD = 2;

/** Used when the request's subject names no jurisdiction; never a real place. */
export const UNRESOLVED_JURISDICTION = 'unresolved';

/** Which specialist researches each catalog domain. */
export const DOMAIN_ROLES: Readonly<Record<string, SpecialistRole>> = {
  jurisdiction: 'zoning-scout',
  land_use: 'zoning-scout',
  standards: 'zoning-scout',
  physical: 'zoning-scout',
  parcel: 'document-scout',
  ownership: 'document-scout',
  assessment: 'document-scout',
  transfer: 'document-scout',
  title: 'document-scout',
  history: 'document-scout',
  services: 'analyst',
};

/** Fallback for a domain added to the catalog after this table. */
const FALLBACK_ROLE: SpecialistRole = 'analyst';

export interface InitialPlanOptions {
  now?: () => Date;
  /** Budget limits for the whole run; PB-014's defaults when omitted. */
  limits?: BudgetLimits;
  maxAttemptsPerField?: number;
}

/** The request subject's jurisdiction, county, and state, in that order; `unresolved` if none. */
export function planJurisdictions(subject: LeadState['request']['subject']): string[] {
  const named = [subject.jurisdiction, subject.county, subject.state].flatMap((value) => {
    const parsed = Jurisdiction.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
  const unique = [...new Set(named)];
  return unique.length > 0 ? unique : [UNRESOLVED_JURISDICTION];
}

/**
 * Revision 1 of the plan: one step per requested field, in request order,
 * routed by catalog domain. Records which documents are readable, so later
 * steps point specialists only at those. Nothing is delegated yet.
 */
export function buildInitialPlan(state: LeadState, options: InitialPlanOptions = {}): LeadPlan {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const limits = options.limits ?? defaultBudgetLimits();
  const steps: LeadStep[] = state.coverage.records.map((record) => {
    const role = DOMAIN_ROLES[record.domain];
    return {
      fieldId: record.fieldId,
      role: role ?? FALLBACK_ROLE,
      attempts: 0,
      status: 'planned',
      ...(record.existingFindingStatus !== undefined
        ? { existingFindingStatus: record.existingFindingStatus }
        : {}),
      ...(role === undefined
        ? { note: `domain ${record.domain} has no routing entry; sent to ${FALLBACK_ROLE}` }
        : {}),
    };
  });
  const available = state.manifest.entries.filter((entry) => entry.status === 'available');
  const unavailable = state.manifest.entries.filter((entry) => entry.status !== 'available');
  return LeadPlan.parse({
    leadPlanVersion: 1,
    taskId: state.taskId,
    revision: 1,
    jurisdictions: planJurisdictions(state.request.subject),
    availableDocumentIds: available.map((entry) => entry.documentId),
    unavailableDocuments: unavailable.map(({ documentId, status }) => ({ documentId, status })),
    maxAttemptsPerField: options.maxAttemptsPerField ?? DEFAULT_MAX_ATTEMPTS_PER_FIELD,
    round: 0,
    limits,
    budget: {
      totals: {
        researchRounds: 0,
        inputTokens: 0,
        outputTokens: 0,
        toolCalls: 0,
        elapsedMs: 0,
        estimatedCostUsd: 0,
      },
    },
    steps,
    history: [
      {
        revision: 1,
        at: now,
        reason: 'initial plan from the requested fields',
        changes: [
          `planned ${steps.length} fields`,
          `${available.length} of ${state.manifest.entries.length} documents available`,
        ],
      },
    ],
  });
}

/** Thrown by readLeadPlan and saveLeadPlan; loadLeadState converts it to a structured error. */
export class LeadPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LeadPlanError';
  }
}

/**
 * Check a plan against the task and its requested fields. A plan that names
 * another task, or a different set of fields, is not this run's plan.
 */
export function checkPlanMatchesState(
  plan: LeadPlan,
  state: Pick<LeadState, 'taskId' | 'coverage'>,
): void {
  if (plan.taskId !== state.taskId) {
    throw new LeadPlanError(`plan is for task ${plan.taskId}, not ${state.taskId}`);
  }
  const planned = plan.steps.map((step) => step.fieldId);
  const requested = state.coverage.records.map((record) => record.fieldId);
  if (planned.length !== requested.length || planned.some((id, index) => id !== requested[index])) {
    throw new LeadPlanError('plan steps do not match the requested fields');
  }
}

function parsePlan(raw: unknown, what: string): LeadPlan {
  const parsed = LeadPlan.safeParse(raw);
  if (!parsed.success) {
    throw new LeadPlanError(
      `${what} is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

/** Read the saved plan, or undefined before the first call has planned. */
export function readLeadPlan(workspacePath: string): LeadPlan | undefined {
  const path = join(workspacePath, LEAD_PLAN_FILE);
  if (!existsSync(path)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (cause) {
    throw new LeadPlanError(`${LEAD_PLAN_FILE} is not readable JSON: ${String(cause)}`);
  }
  return parsePlan(raw, LEAD_PLAN_FILE);
}

/** Validate and atomically write the plan (unique temp file, then rename). */
export function saveLeadPlan(workspacePath: string, plan: LeadPlan): void {
  const valid = parsePlan(plan, 'the plan to save');
  const path = join(workspacePath, LEAD_PLAN_FILE);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(valid, null, 2)}\n`, { flag: 'wx' });
    renameSync(temp, path);
  } catch (cause) {
    rmSync(temp, { force: true });
    throw new LeadPlanError(`could not save ${LEAD_PLAN_FILE}: ${String(cause)}`);
  }
}
