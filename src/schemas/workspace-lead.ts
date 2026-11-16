/**
 * Workspace Lead (PB-016) files inside a stakeholder-research-1 workspace:
 * the Lead's plan and the open-questions file PB-010 creates as an empty
 * scaffold.
 */
import { z } from 'zod';
import { OpenQuestion } from './evidence.js';
import { FindingStatus } from './field-catalog.js';
import { CoverageState } from './field-coverage.js';
import { Id, IsoDate, Jurisdiction } from './project-input.js';
import { RequestId } from './research-request.js';
import { BudgetLimitation, BudgetLimits, BudgetUsageTotals } from './run-record.js';

/** `plan/open-questions.json`: PB-010 creates it empty; the Lead appends to it. */
export const OpenQuestionsFile = z.strictObject({
  taskId: RequestId,
  questions: z.array(OpenQuestion),
});
export type OpenQuestionsFile = z.infer<typeof OpenQuestionsFile>;

/**
 * Roles the Lead delegates to; the specialist roles in the harness tool
 * policy that the Lead's per-field plan routes to. PB-035's
 * `document-researcher` is a specialist in the harness tool policy but is
 * launched by its own orchestration path (src/orchestration/document-research.ts)
 * until the Lead's loop routes fields to it.
 */
export const SPECIALIST_ROLES = ['zoning-scout', 'document-scout', 'analyst'] as const;
export const SpecialistRole = z.enum(SPECIALIST_ROLES);
export type SpecialistRole = z.infer<typeof SpecialistRole>;

/**
 * Where one requested field stands in the Lead's plan. Coverage
 * (PB-011) is the field's research state; a step is the Lead's decision about
 * what to do next for it.
 */
export const LEAD_STEP_STATUSES = ['planned', 'delegated', 'done', 'dropped'] as const;
export const LeadStepStatus = z.enum(LEAD_STEP_STATUSES);
export type LeadStepStatus = z.infer<typeof LeadStepStatus>;

export const LeadStep = z.strictObject({
  fieldId: Id,
  role: SpecialistRole,
  /** Delegations made for this field so far. */
  attempts: z.number().int().nonnegative(),
  status: LeadStepStatus,
  /** A prior finding's status from the request (PB-011 Q7); researched anyway. */
  existingFindingStatus: FindingStatus.optional(),
  /** Why the step was retried, dropped, or routed as it was. */
  note: z.string().trim().min(1).max(1024).optional(),
  /** PB-018: attempt limit for this field, raised by a retry; the plan's limit otherwise. */
  maxAttempts: z.number().int().positive().optional(),
});
export type LeadStep = z.infer<typeof LeadStep>;

/** The attempt limit that applies to one step. */
export function stepMaxAttempts(step: LeadStep, plan: { maxAttemptsPerField: number }): number {
  return step.maxAttempts ?? plan.maxAttemptsPerField;
}

/** One entry per plan revision: what changed and why. */
export const LeadPlanRevision = z.strictObject({
  revision: z.number().int().positive(),
  at: IsoDate,
  reason: z.string().trim().min(1).max(1024),
  changes: z.array(z.string().trim().min(1).max(1024)),
});
export type LeadPlanRevision = z.infer<typeof LeadPlanRevision>;

/**
 * PB-017: why a delegation was refused. Only the Workspace Lead may launch
 * agents, exactly one level deep, and a child may not launch agents of its own.
 */
export const DELEGATION_REJECTION_KINDS = [
  /** A role other than the Workspace Lead tried to launch an agent. */
  'non-lead-role',
  /** A launch asked for a depth other than one level below the Lead. */
  'depth',
  /** The Lead was asked to launch another Lead, which could delegate again. */
  'lead-as-child',
  /** The child was offered a tool that launches agents. */
  'delegation-tool',
  /** The child launched agents of its own; its result is not adopted. */
  'child-agent',
] as const;
export const DelegationRejectionKind = z.enum(DELEGATION_REJECTION_KINDS);
export type DelegationRejectionKind = z.infer<typeof DelegationRejectionKind>;

export const DelegationRejection = z.strictObject({
  kind: DelegationRejectionKind,
  /** The role that attempted the launch. */
  launcherRole: z.string().trim().min(1).max(64),
  /** The role it tried to launch. */
  role: z.string().trim().min(1).max(64),
  delegationDepth: z.number().int(),
  /** The field the launch was for, when the Lead was delegating one. */
  fieldId: Id.optional(),
  /** Sessions involved: the child, and any agents it launched. */
  sessionIds: z.array(z.string().trim().min(1).max(256)),
  message: z.string().trim().min(1).max(1024),
  at: IsoDate,
});
export type DelegationRejection = z.infer<typeof DelegationRejection>;

/**
 * PB-018: one retry of one field, requested after the field failed, or
 * (PB-041 phase 2) because an audit review asked for the field's research
 * to be redone.
 */
export const LeadRetry = z.strictObject({
  fieldId: Id,
  /** Why the retry was requested (from the caller). */
  reason: z.string().trim().min(1).max(1024),
  /** The field's coverage state and finding status before the retry. */
  fromState: CoverageState,
  fromFindingStatus: FindingStatus.optional(),
  /** Attempts already made, and the field's new attempt limit. */
  previousAttempts: z.number().int().nonnegative(),
  newMaxAttempts: z.number().int().positive(),
  /** Set when the caller raised budget limits so the retry could run. */
  limitsRaised: z
    .strictObject({
      from: BudgetLimits,
      to: BudgetLimits,
      /** The limitation that had stopped the run, which the raise cleared. */
      clearedExhaustion: BudgetLimitation.optional(),
    })
    .optional(),
  /**
   * Set when a PB-041 review's research correction asked for the retry. Only
   * such a retry may reopen a field that completed with a finding.
   */
  requestedBy: z
    .strictObject({
      kind: z.literal('audit-correction'),
      auditId: Id,
      reviewId: Id,
      correctionIds: z.array(Id).min(1),
    })
    .optional(),
  at: IsoDate,
});
export type LeadRetry = z.infer<typeof LeadRetry>;

/** `plan/lead-plan.json`. */
export const LeadPlan = z
  .strictObject({
    leadPlanVersion: z.literal(1),
    taskId: RequestId,
    revision: z.number().int().positive(),
    /** From the request's subject; `unresolved` when it names none. */
    jurisdictions: z.array(Jurisdiction).min(1),
    /** Document IDs the manifest marks available; specialists are pointed only at these. */
    availableDocumentIds: z.array(RequestId),
    /** Document IDs present in the request but not readable, with the manifest's status. */
    unavailableDocuments: z.array(z.strictObject({ documentId: RequestId, status: z.string() })),
    maxAttemptsPerField: z.number().int().positive(),
    /** Research round (pass over the plan) in progress; 0 before the first starts. */
    round: z.number().int().nonnegative(),
    limits: BudgetLimits,
    budget: z.strictObject({
      totals: BudgetUsageTotals,
      exhaustion: BudgetLimitation.optional(),
    }),
    /** One step per requested field, in request order. */
    steps: z.array(LeadStep).min(1),
    history: z.array(LeadPlanRevision).min(1),
    /** Every refused delegation (PB-017); plans saved before PB-017 have none. */
    delegationRejections: z.array(DelegationRejection).default([]),
    /** Every retry (PB-018); plans saved before PB-018 have none. */
    retries: z.array(LeadRetry).default([]),
  })
  .superRefine((plan, ctx) => {
    const seen = new Set<string>();
    plan.steps.forEach((step, index) => {
      if (seen.has(step.fieldId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['steps', index, 'fieldId'],
          message: `field ${step.fieldId} has more than one step`,
        });
      }
      seen.add(step.fieldId);
      const limit = stepMaxAttempts(step, plan);
      if (step.attempts > limit) {
        ctx.addIssue({
          code: 'custom',
          path: ['steps', index, 'attempts'],
          message: `field ${step.fieldId} has ${step.attempts} attempts, over the limit of ${limit}`,
        });
      }
    });
    const last = plan.history[plan.history.length - 1];
    if (last !== undefined && last.revision !== plan.revision) {
      ctx.addIssue({
        code: 'custom',
        path: ['history'],
        message: `the last history entry is revision ${last.revision}, but the plan is at ${plan.revision}`,
      });
    }
  });
export type LeadPlan = z.infer<typeof LeadPlan>;
