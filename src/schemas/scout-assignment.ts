/**
 * PB-037: the Case Scout assignment contract.
 *
 * A Case Scout resolves ONE narrow question for a declared set of requested
 * field IDs. The Workspace Lead builds the assignment from verified workspace
 * metadata only — the saved request, the plan's jurisdictions, and the
 * caller's narrow configuration — and binds the scout to it by hash: the task
 * letter states the assignment's sha256 and the reply must echo it. The
 * assignment carries everything the scout may do (question, field IDs, tool
 * allowlist, budget, expected structured result), so there is nothing for the
 * scout to negotiate: a reply that widens any of it is rejected whole.
 *
 * The assignment is also the deterministic identity of the work: the same
 * taskId, role, question, and field set always produce the same findings ID,
 * per-field task IDs, and per-candidate source IDs, so repeated or resumed
 * runs collapse onto prior records instead of accumulating duplicates.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { identityHash } from './document-research.js';
import { IsoDate, Jurisdiction } from './project-input.js';
import type { ResearchTask } from './research-packet.js';
import { BudgetLimits } from './run-record.js';
import { RequestId } from './research-request.js';
import {
  parseScoutFindings,
  type ScoutFindings,
  type ScoutSourceCandidate,
} from './scout-findings.js';

/**
 * Tool names on an assignment. Same shape rule as the policy layer's
 * `HarnessToolName` (schemas never import from src/harness/); whether a tool
 * is grantable to the assigned role is enforced by the permission system at
 * the launch and tool-call boundaries, not by this schema.
 */
export const ScoutToolName = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be a lowercase snake_case tool name');

/** The one structured result format a Case Scout reply may use. */
export const SCOUT_EXPECTED_RESULT = 'scout-findings-1' as const;

/**
 * `case-scout-assignment-1`: what the Workspace Lead binds one scout to.
 * Every field is orchestration-owned metadata — none of it can be changed by
 * the scout or by any content the scout reads.
 */
export const CaseScoutAssignment = z
  .strictObject({
    formatVersion: z.literal('case-scout-assignment-1'),
    taskId: RequestId,
    /** The concrete scout role launched for this assignment (category case-scout). */
    role: z.string().trim().min(1).max(64),
    /** The ONE question this assignment may resolve; the reply must restate it exactly. */
    question: z.string().trim().min(1).max(4096),
    /** Requested catalog field IDs the answer may bear on; the reply may not widen this set. */
    fieldIds: z.array(RequestId).min(1),
    /** The exact tools the scout may use; narrower than the role's policy allowlist. */
    tools: z.array(ScoutToolName).min(1),
    /** The expected structured result the reply must use. */
    expectedResult: z.literal(SCOUT_EXPECTED_RESULT),
    /** The scout's own budget (PB-014), enforced by the orchestration around the delegation. */
    budget: BudgetLimits,
    jurisdictions: z.array(Jurisdiction).min(1),
    /** Retrieval date recorded on eligible source candidates; never defaulted to the wall clock. */
    retrievedOn: IsoDate,
    createdAt: IsoDate,
  })
  .superRefine((assignment, ctx) => {
    const fields = new Set<string>();
    assignment.fieldIds.forEach((fieldId, index) => {
      if (fields.has(fieldId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['fieldIds', index],
          message: `duplicate field ID: ${fieldId}`,
        });
      }
      fields.add(fieldId);
    });
    const tools = new Set<string>();
    assignment.tools.forEach((tool, index) => {
      if (tools.has(tool)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', index],
          message: `duplicate tool: ${tool}`,
        });
      }
      tools.add(tool);
    });
  });
export type CaseScoutAssignment = z.infer<typeof CaseScoutAssignment>;

/** Deterministic findings ID: same task, role, and question => same record identity. */
export const scoutFindingsId = (taskId: string, role: string, question: string): string =>
  `scout-${identityHash({ taskId, role, question })}`;

/**
 * Deterministic per-field assignment task for the PB-021 handoff: the store
 * records which scout asked which question for which requested field. Same
 * inputs => same assignment identity, so repeats collapse instead of
 * accumulating duplicate assignments.
 */
export const scoutAssignmentTaskId = (
  taskId: string,
  fieldId: string,
  role: string,
  question: string,
): string => `scout-task-${identityHash({ taskId, fieldId, role, question })}`;

/** The per-field ResearchTask the handoff registers for one scout assignment. */
export function scoutAssignmentTask(
  assignment: CaseScoutAssignment,
  fieldId: string,
): ResearchTask {
  return {
    taskId: scoutAssignmentTaskId(assignment.taskId, fieldId, assignment.role, assignment.question),
    catalogRowId: fieldId,
    question: assignment.question,
    jurisdictions: assignment.jurisdictions,
    assignedRole: assignment.role,
    createdAt: assignment.createdAt,
  };
}

/**
 * Deterministic source ID for one proposed candidate. The candidate's own
 * content is the identity: the same candidate content proposed twice collapses
 * onto one source record, different content never collides. Fields are
 * enumerated explicitly so the hash cannot depend on key order or on absent
 * optional fields.
 */
export const scoutSourceId = (taskId: string, candidate: ScoutSourceCandidate): string =>
  `scoutsrc-${identityHash({
    taskId,
    candidateId: candidate.candidateId,
    citation: candidate.citation,
    publisher: candidate.publisher,
    url: candidate.url,
    authority: candidate.authority,
    jurisdiction: candidate.jurisdiction,
    relevance: candidate.relevance,
    retrievedOn: candidate.retrievedOn,
  })}`;

/**
 * Which required provenance fields a source candidate is missing — the single
 * eligibility predicate shared by result validation (a `complete` claim must
 * rest on a storable candidate) and the PB-021 handoff (only complete
 * candidates become store records). Empty means eligible.
 */
export function candidateProvenanceGaps(candidate: ScoutSourceCandidate): string[] {
  const missing: string[] = [];
  if (candidate.publisher === undefined) missing.push('publisher');
  if (candidate.authority === undefined) missing.push('authority');
  if (candidate.retrievedOn === undefined) missing.push('retrievedOn');
  return missing;
}

/** One violated assignment rule among the issues a rejected result reports. */
export class ScoutFindingsValidationError extends Error {
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(`${message}: ${issues.join('; ')}`);
    this.name = 'ScoutFindingsValidationError';
  }
}

/**
 * Cross-validate a parsed ScoutFindings record against the assignment it
 * answers, and against its own completion claim. Runs after
 * `parseScoutFindings`, which checks shape but not the assignment binding.
 * Throws `ScoutFindingsValidationError` listing every violated rule; a
 * rejected result is never published, adopted, or stored.
 *
 * The invariants:
 *  1. the findings answer THIS task, restate the assigned question EXACTLY
 *     (a scout may not widen or change its question), and carry the
 *     deterministic findingsId the assignment derives;
 *  2. the record names the launched role and echoes the assignment hash and
 *     the assignment's createdAt (so stored identity is deterministic);
 *  3. the record binds to at least one field, and every field ID is one the
 *     assignment declared (a scout may not add requested fields), with no
 *     duplicates;
 *  4. the completion claim is honest: `complete` requires at least one source
 *     candidate with complete provenance — a candidate the handoff could
 *     actually store — `unresolved` requires at least one open question
 *     handing the question back, and `limited` must say what stopped it.
 *
 * Budget honesty is checked by the orchestration on top of this: measured
 * usage that crossed a limit rejects a `complete` claim (see
 * `runCaseScout`), because a record cannot claim completeness its own
 * budget says it cannot have.
 */
export function validateScoutFindingsForAssignment(
  findings: ScoutFindings,
  assignment: CaseScoutAssignment,
  assignmentSha256: string,
): ScoutFindings {
  const issues: string[] = [];
  const deterministicFindingsId = scoutFindingsId(
    assignment.taskId,
    assignment.role,
    assignment.question,
  );
  if (findings.taskId !== assignment.taskId) {
    issues.push(`findings are for task ${findings.taskId}, not ${assignment.taskId}`);
  }
  if (findings.question !== assignment.question) {
    issues.push(
      'findings restate a different question than assigned; a scout may not widen or change its question',
    );
  }
  if (findings.findingsId !== deterministicFindingsId) {
    issues.push(
      `findingsId must be the assignment's ${deterministicFindingsId}, not "${findings.findingsId}"`,
    );
  }
  if (findings.scoutedBy !== assignment.role) {
    issues.push(
      `findings claim scoutedBy "${findings.scoutedBy}", but the assignment launched "${assignment.role}"`,
    );
  }
  if (findings.assignmentSha256 !== assignmentSha256) {
    issues.push(
      `findings echo assignment ${findings.assignmentSha256 ?? '(none)'}, not this assignment ${assignmentSha256}`,
    );
  }
  if (findings.fieldIds.length === 0) {
    issues.push('findings must echo at least one assigned field ID');
  }
  if (new Set(findings.fieldIds).size !== findings.fieldIds.length) {
    issues.push('findings repeat a field ID');
  }
  const outside = findings.fieldIds.filter((fieldId) => !assignment.fieldIds.includes(fieldId));
  if (outside.length > 0) {
    issues.push(`field IDs outside the assignment: ${outside.join(', ')}`);
  }
  if (findings.createdAt !== assignment.createdAt) {
    issues.push(
      `createdAt must be the assignment createdAt (${assignment.createdAt}), so stored identity stays deterministic`,
    );
  }
  if (findings.completion === 'complete') {
    const eligible = findings.sourceCandidates.filter(
      (candidate) => candidateProvenanceGaps(candidate).length === 0,
    );
    if (findings.sourceCandidates.length === 0) {
      issues.push('completion "complete" requires at least one source candidate');
    } else if (eligible.length === 0) {
      issues.push(
        'completion "complete" requires at least one candidate with complete provenance ' +
          '(publisher, authority, retrievedOn); candidates without it cannot be stored',
      );
    }
  }
  if (findings.completion === 'unresolved' && findings.openQuestions.length === 0) {
    issues.push(
      'completion "unresolved" requires at least one open question handing the question back',
    );
  }
  if (
    findings.completion === 'limited' &&
    findings.limitations.length === 0 &&
    findings.openQuestions.length === 0
  ) {
    issues.push('completion "limited" must say what stopped it (a limitation or an open question)');
  }
  if (issues.length > 0) {
    throw new ScoutFindingsValidationError(
      `scout findings ${findings.findingsId} failed the case-scout assignment checks`,
      issues,
    );
  }
  return findings;
}

/**
 * Parse and cross-validate a scout reply from unknown JSON.
 * @throws the ZodError for shape problems, ScoutFindingsValidationError for assignment ones.
 */
export function parseScoutFindingsForAssignment(
  input: unknown,
  assignment: CaseScoutAssignment,
  assignmentSha256: string,
): ScoutFindings {
  return validateScoutFindingsForAssignment(
    parseScoutFindings(input),
    assignment,
    assignmentSha256,
  );
}
