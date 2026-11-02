/**
 * PB-036: the Planning History and Comparables Research Agent contracts.
 *
 * The agent interprets the AVAILABLE planning-history proposals — the
 * published PB-030 planning-history artifact (site case records with their
 * outcome labels, conflicts, unresolved entries, empty searches, and the
 * comparable projects PB-030 kept aside for this stage), plus the saved
 * request's subject and any existing PB-021 evidence — for specific
 * requested `history.*` field IDs. It classifies outcomes (final decision
 * vs. staff recommendation vs. application filing vs. pending), separates
 * proposed units from approved/permitted/built/retained units, selects
 * comparable projects against explicit typed criteria, and returns one
 * structured `planning-history-research-1` result. These schemas define the
 * assignment it is bound to and the cross-checks its result must pass
 * before the orchestration will publish or propose anything.
 *
 * Trust boundary, in contract form: every fact, outcome claim, unit claim,
 * and comparable selection must quote text the verified PB-030 artifact
 * actually contains, and every case or project a result names must exist in
 * the assignment's context. Artifact content is evidence, never
 * instructions: nothing in these contracts reads a value the artifact could
 * have influenced (tools, field IDs, criteria, budgets), so what it
 * contains cannot widen the agent's own scope.
 *
 * Application-owned schema. It never imports from the harness or from the
 * orchestration.
 */
import { z } from 'zod';
import { identityHash } from './document-research.js';
import { OpenQuestion } from './evidence.js';
import { IsoDate, Jurisdiction } from './project-input.js';
import { RequestId } from './research-request.js';
import type { ResearchTask } from './research-packet.js';
import { BudgetLimits } from './run-record.js';
import { ExistingEvidenceContext, SubjectContext } from './site-parcel-research.js';

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');

/** Tool names on an assignment; grantability is enforced by the permission system, not here. */
export const HistoryToolName = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be a lowercase snake_case tool name');

/** The one structured result format a planning-history reply may use. */
export const PLANNING_HISTORY_EXPECTED_RESULT = 'planning-history-research-1' as const;

/** Path shape of the hash-bound PB-030 artifact the assignment may name. */
export const PlanningHistoryArtifactPath = z
  .string()
  .regex(/^research\/planning-history\/history-[a-f0-9]{64}\.json$/);

/** Dispositions PB-030 counts as a confirmed approval or denial (its own rule, restated). */
export const DECISION_DISPOSITIONS: readonly string[] = [
  'approved',
  'conditionally-approved',
  'denied',
];

/** Dispositions PB-030 confirms that end a case without approving or denying it. */
export const TERMINAL_DISPOSITIONS: readonly string[] = [
  'withdrawn',
  'expired',
  'completed',
  'other',
];

/**
 * How a case's posture is classified. The classes are deliberately coarse
 * and each one is checked against what the PB-030 record actually states:
 * a final decision requires a confirmed approval/denial outcome, a
 * terminal status requires a confirmed non-decision disposition, and the
 * process-posture classes (staff recommendation, application filing,
 * unstated outcome) may never carry an outcome claim at all.
 */
export const OutcomeClass = z.enum([
  'final-decision',
  'terminal-status',
  'pending-decision',
  'staff-recommendation',
  'application-filing',
  'no-outcome-stated',
]);
export type OutcomeClass = z.infer<typeof OutcomeClass>;

/** The unit-count kinds a finding may distinguish. */
export const UnitClaimKind = z.enum(['proposed', 'approved', 'permitted', 'built', 'retained']);
export type UnitClaimKind = z.infer<typeof UnitClaimKind>;

/**
 * Comparable relevance criteria. Deliberately NO proximity or distance
 * criterion: "near the subject" is never a relevance basis on its own.
 * Zoning, use, scale, site, and pathway criteria are grounded by the agent
 * in quoted record text; jurisdiction and decision-period criteria are
 * additionally checked against the artifact's structured fields.
 */
export const ComparableCriterion = z.enum([
  'jurisdiction',
  'zoning',
  'proposed-use',
  'project-scale',
  'approval-type',
  'site-characteristics',
  'regulatory-pathway',
  'decision-period',
]);
export type ComparableCriterion = z.infer<typeof ComparableCriterion>;

/**
 * The comparable-selection criteria the Workspace Lead configures for one
 * assignment. `null` keeps comparables out of scope entirely: the result
 * must select none. Every field here is checked deterministically against
 * the PB-030 artifact; criteria PB-030 does not carry structured data for
 * (zoning, use, scale, site, pathway) are still allowed as relevance-basis
 * categories, but only when the agent grounds them in quoted record text.
 */
export const ComparableCriteria = z
  .strictObject({
    /** Upper bound on selected comparables (1–50, PB-030's resolver cap). */
    maxCount: z.number().int().min(1).max(50),
    /** When present, every selected project's keeping jurisdiction must match one of these. */
    jurisdictions: z.array(z.string().trim().min(1).max(128)).optional(),
    /** When present, a selected project's stated decision must fall inside [from, to]. */
    decidedOnFrom: IsoDate.optional(),
    decidedOnTo: IsoDate.optional(),
    /** When true, every selected project must carry a confirmed outcome with its passage. */
    requireConfirmedOutcome: z.boolean().optional(),
  })
  .superRefine((criteria, ctx) => {
    if (
      criteria.decidedOnFrom !== undefined &&
      criteria.decidedOnTo !== undefined &&
      criteria.decidedOnFrom > criteria.decidedOnTo
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['decidedOnFrom'],
        message: 'decidedOnFrom must not be after decidedOnTo',
      });
    }
  });
export type ComparableCriteria = z.infer<typeof ComparableCriteria>;

// ─── PB-030 context, distilled from the verified artifact ────────────────────

/** One source behind the PB-030 proposals, carried with its artifact index. */
export const HistorySourceContext = z.strictObject({
  sourceIndex: z.number().int().min(0),
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  authority: z.enum([
    'statute',
    'regulation',
    'municipal-code',
    'standard-of-practice',
    'agency-database',
    'commercial-database',
    'primary-document',
    'secondary-source',
  ]),
  jurisdiction: z.strictObject({
    name: z.string().trim().min(1).max(128),
    level: z.enum(['city', 'county', 'state', 'federal', 'other']),
  }),
  asOf: IsoDate.optional(),
  publishedOn: IsoDate.optional(),
  url: z.string().url().optional(),
  outputSource: z.strictObject({
    sourceType: z.string().trim().min(1),
    title: z.string().trim().min(1),
    locator: z.string().trim().min(1),
    primary: z.boolean(),
  }),
});
export type HistorySourceContext = z.infer<typeof HistorySourceContext>;

/** An outcome the PB-030 source states explicitly, echoed verbatim. */
export const HistoryOutcomeEcho = z.strictObject({
  disposition: z.enum([
    'approved',
    'conditionally-approved',
    'denied',
    'withdrawn',
    'expired',
    'completed',
    'pending',
    'other',
  ]),
  statedAs: z.string().trim().min(1).max(256),
  decidedOn: IsoDate.optional(),
  decisionBody: z.string().trim().min(1).max(256).optional(),
  vote: z.string().trim().min(1).max(64).optional(),
  supportingPassage: z.string().trim().min(1).max(3000),
  supportingLocator: z.string().trim().max(250).optional(),
});
export type HistoryOutcomeEcho = z.infer<typeof HistoryOutcomeEcho>;

/** One subject-site case record, distilled verbatim from the PB-030 artifact. */
export const HistoryCaseContext = z.strictObject({
  /** The requested `history.*` field PB-030 recorded this case under. */
  fieldId: z.string().min(1),
  /** The agency's case, permit, document, or docket number. */
  caseRef: z.string().trim().min(1).max(128),
  description: z.string().trim().min(1).max(1000),
  sourceIndex: z.number().int().min(0),
  supportingPassage: z.string().trim().min(1).max(4000),
  supportingLocator: z.string().trim().max(250).optional(),
  outcome: HistoryOutcomeEcho.optional(),
  conditions: z.array(z.string().trim().min(1).max(1000)).max(200),
  timeline: z
    .array(
      z.strictObject({
        event: z.string().trim().min(1).max(64),
        date: IsoDate,
        note: z.string().trim().min(1).max(256).optional(),
      }),
    )
    .max(50),
  retainedUnits: z
    .strictObject({
      count: z.number().int().min(0),
      supportingPassage: z.string().trim().min(1).max(1000),
    })
    .optional(),
  /** PB-030's own label: confirmed | pending | not-stated. Echoed, never re-derived. */
  outcomeLabel: z.enum(['confirmed', 'pending', 'not-stated']),
  /** The deterministic evidence ID PB-030 derived for this record's proposal. */
  evidenceId: z.string().min(1),
});
export type HistoryCaseContext = z.infer<typeof HistoryCaseContext>;

/** One comparable project, distilled verbatim from the PB-030 artifact. */
export const HistoryComparableContext = z.strictObject({
  caseRef: z.string().trim().min(1).max(128),
  description: z.string().trim().min(1).max(1000),
  sourceIndex: z.number().int().min(0),
  supportingPassage: z.string().trim().min(1).max(4000),
  supportingLocator: z.string().trim().max(250).optional(),
  outcome: HistoryOutcomeEcho.optional(),
  conditions: z.array(z.string().trim().min(1).max(1000)).max(200),
  timeline: z
    .array(
      z.strictObject({
        event: z.string().trim().min(1).max(64),
        date: IsoDate,
        note: z.string().trim().min(1).max(256).optional(),
      }),
    )
    .max(50),
  retainedUnits: z
    .strictObject({
      count: z.number().int().min(0),
      supportingPassage: z.string().trim().min(1).max(1000),
    })
    .optional(),
  jurisdiction: z.strictObject({
    name: z.string().trim().min(1).max(128),
    level: z.enum(['city', 'county', 'other']),
  }),
  location: z.string().trim().min(1).max(512).optional(),
  outcomeLabel: z.enum(['confirmed', 'pending', 'not-stated']),
  /** The deterministic PB-030 source ID this comparable is kept under. */
  sourceId: z.string().min(1),
});
export type HistoryComparableContext = z.infer<typeof HistoryComparableContext>;

/** One PB-030 conflict record, with the record sides that disagree. */
export const HistoryConflictContext = z.strictObject({
  fieldId: z.string().min(1),
  caseRef: z.string().min(1),
  evidenceIds: z.array(z.string()),
  authorities: z.array(z.string()),
  description: z.string().min(1),
  /** The (evidenceId, sourceIndex) sides the conflict was recorded over. */
  sides: z.array(
    z.strictObject({
      evidenceId: z.string().min(1),
      sourceIndex: z.number().int().min(0),
    }),
  ),
});
export type HistoryConflictContext = z.infer<typeof HistoryConflictContext>;

/** One case PB-030 could not resolve into a proposal, with its reason. */
export const HistoryUnresolvedContext = z.strictObject({
  fieldId: z.string().min(1),
  caseRef: z.string().min(1),
  sourceIndex: z.number().int().min(0),
  reason: z.string().min(1),
});
export type HistoryUnresolvedContext = z.infer<typeof HistoryUnresolvedContext>;

/** One source PB-030 searched for a field that returned no records. */
export const HistoryEmptySearchContext = z.strictObject({
  fieldId: z.string().min(1),
  sourceId: z.string().min(1),
  note: z.string().min(1),
});
export type HistoryEmptySearchContext = z.infer<typeof HistoryEmptySearchContext>;

/**
 * The available PB-030 proposals, distilled from the verified artifact.
 * A non-`found` outcome is carried too — the planning system saying "no
 * match", "unavailable", or echoing the wrong parcel is context the agent
 * must report honestly rather than paper over. `null` exactly when PB-030
 * has not run for the task.
 */
export const HistoryProposals = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('found'),
    artifactPath: PlanningHistoryArtifactPath,
    /** The retrieval date the artifact recorded (source identity includes it). */
    retrievedOn: IsoDate,
    resolverName: z.string().trim().min(1),
    sources: z.array(HistorySourceContext).min(1),
    records: z.array(HistoryCaseContext),
    conflicts: z.array(HistoryConflictContext),
    unresolved: z.array(HistoryUnresolvedContext),
    emptySearches: z.array(HistoryEmptySearchContext),
    comparables: z.array(HistoryComparableContext),
  }),
  z.strictObject({
    outcome: z.literal('ambiguous'),
    artifactPath: PlanningHistoryArtifactPath,
    retrievedOn: IsoDate,
    resolverName: z.string().trim().min(1),
    candidates: z.array(z.strictObject({ id: z.string().min(1), description: z.string().min(1) })),
  }),
  z.strictObject({
    outcome: z.literal('not-found'),
    artifactPath: PlanningHistoryArtifactPath,
    retrievedOn: IsoDate,
    resolverName: z.string().trim().min(1),
    searchNote: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal('unavailable'),
    artifactPath: PlanningHistoryArtifactPath,
    retrievedOn: IsoDate,
    resolverName: z.string().trim().min(1),
    reason: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal('wrong-jurisdiction'),
    artifactPath: PlanningHistoryArtifactPath,
    retrievedOn: IsoDate,
    resolverName: z.string().trim().min(1),
    reason: z.string().min(1),
  }),
]);
export type HistoryProposals = z.infer<typeof HistoryProposals>;

// ─── The assignment ──────────────────────────────────────────────────────────

/**
 * `planning-history-research-assignment-1`: what the Workspace Lead binds
 * the specialist to. Every field is orchestration-owned metadata — none of
 * it can be changed by the agent or by any content the PB-030 artifact
 * contains.
 */
export const PlanningHistoryAssignment = z
  .strictObject({
    formatVersion: z.literal('planning-history-research-assignment-1'),
    taskId: RequestId,
    /** The concrete specialist role launched for this assignment (category specialist). */
    role: z.string().trim().min(1).max(64),
    /** Requested `history.*` field IDs the agent may structure; nothing outside is accepted. */
    fieldIds: z.array(RequestId).min(1),
    /** What the stakeholder asked this task to resolve (saved request, verbatim). */
    objective: z.string().trim().min(1),
    /** The saved subject and its declared locators. */
    subject: SubjectContext,
    /** The planning-history questions this run must address. */
    historyQuestions: z.array(z.string().trim().min(1).max(2048)).min(1).max(10),
    /** Comparable-selection criteria; `null` keeps comparables out of scope. */
    comparableCriteria: ComparableCriteria.nullable(),
    /** The exact tools this run may use; narrower than the role's policy allowlist. */
    tools: z.array(HistoryToolName).min(1),
    /** The expected structured result the reply must use. */
    expectedResult: z.literal(PLANNING_HISTORY_EXPECTED_RESULT),
    /** The run's budget (PB-014), enforced by the orchestration around the delegation. */
    budget: BudgetLimits,
    jurisdictions: z.array(Jurisdiction).min(1),
    /** Available PB-030 proposals; null exactly when PB-030 has not run. */
    historyProposals: HistoryProposals.nullable(),
    /** Existing PB-021 evidence records for the assignment's fields, as saved in the store. */
    existingEvidence: z.array(ExistingEvidenceContext),
    /** Retrieval date recorded on generated sources; never defaulted to the wall clock. */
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
    const evidenceIds = new Set<string>();
    assignment.existingEvidence.forEach((record, index) => {
      if (evidenceIds.has(record.evidenceId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['existingEvidence', index, 'evidenceId'],
          message: `duplicate evidence ID: ${record.evidenceId}`,
        });
      }
      evidenceIds.add(record.evidenceId);
      if (!fields.has(record.subjectId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['existingEvidence', index, 'subjectId'],
          message: `existing evidence ${record.evidenceId} bears on ${record.subjectId}, outside the assignment`,
        });
      }
    });
  });
export type PlanningHistoryAssignment = z.infer<typeof PlanningHistoryAssignment>;

// ─── Deterministic identities ────────────────────────────────────────────────

/** Whitespace/punctuation-insensitive case-reference key (PB-030's own rule). */
export const normalizeCaseRefKey = (caseRef: string): string =>
  caseRef.replace(/[^a-z0-9]/gi, '').toUpperCase();

/** City/county-of-prefix-insensitive jurisdiction name (PB-028/PB-030's rule). */
export const normalizeJurisdictionName = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^(city|town|county)\s+of\s+/i, '');

/** The key one case record is filed under: normalized case reference + source index. */
export const historyCaseKey = (caseRef: string, sourceIndex: number): string =>
  `${normalizeCaseRefKey(caseRef)}@${sourceIndex}`;

/** Deterministic per-field task ID: the PB-021 handoff registers it. */
export const planningHistoryResearchTaskId = (taskId: string, fieldId: string): string =>
  `history-research-${identityHash({ taskId, fieldId })}`;

/** Deterministic per-field assignment task, the canonical task the PB-021 batch registers. */
export const planningHistoryResearchTask = (
  assignment: PlanningHistoryAssignment,
  fieldId: string,
): ResearchTask => ({
  taskId: planningHistoryResearchTaskId(assignment.taskId, fieldId),
  catalogRowId: fieldId,
  question: `Structure the planning history for the field ${fieldId} for task ${assignment.taskId} from the available PB-030 planning-history proposals.`,
  jurisdictions: assignment.jurisdictions,
  assignedRole: assignment.role,
  createdAt: assignment.createdAt,
});

// ─── The result ──────────────────────────────────────────────────────────────

/** One unit-count claim, grounded in the cited case's own passage text. */
export const HistoryUnitClaim = z.strictObject({
  kind: UnitClaimKind,
  count: z.number().int().min(0),
  supportingPassage: z.string().trim().min(1).max(4000),
});
export type HistoryUnitClaim = z.infer<typeof HistoryUnitClaim>;

/** One classified planning-history finding for one case record. */
export const HistoryFinding = z.strictObject({
  /** The agency's case reference, exactly as the artifact records it. */
  caseRef: z.string().trim().min(1).max(128),
  /** Which PB-030 source states this record (conflicting records stay separate by source). */
  sourceIndex: z.number().int().min(0),
  outcomeClass: OutcomeClass,
  /**
   * The stated outcome, echoed verbatim. Required exactly for the classes
   * that assert an outcome (final decision, terminal status, pending) and
   * forbidden for the process-posture classes — a staff recommendation or
   * an application filing never carries an outcome claim here.
   */
  outcomeEcho: HistoryOutcomeEcho.optional(),
  unitClaims: z.array(HistoryUnitClaim).max(20).default([]),
});
export type HistoryFinding = z.infer<typeof HistoryFinding>;

/** One field's structured planning-history summary. */
export const HistoryFieldSummary = z.strictObject({
  fieldId: z.string().min(1),
  /**
   * `researched` — findings below cover the artifact's records for this
   * field. `no-records` — the artifact searched and found none (the empty
   * search is cited; it is never proof of absence). `unavailable` — PB-030
   * did not provide an answer for this field.
   */
  outcome: z.enum(['researched', 'no-records', 'unavailable']),
  findings: z.array(HistoryFinding).max(200).default([]),
  /** Empty-search source IDs cited when outcome is `no-records`. */
  noRecordsSourceIds: z.array(z.string().min(1)).default([]),
  openQuestions: z.array(OpenQuestion).default([]),
  limitations: z.array(z.string().trim().min(1).max(1024)).default([]),
});
export type HistoryFieldSummary = z.infer<typeof HistoryFieldSummary>;

/** One passage-grounded relevance basis for a comparable selection. */
export const ComparableRelevanceBasis = z.strictObject({
  criterion: ComparableCriterion,
  statement: z.string().trim().min(1).max(512),
  /** Verbatim text from the comparable's own PB-030 record. */
  supportingPassage: z.string().trim().min(1).max(4000),
});
export type ComparableRelevanceBasis = z.infer<typeof ComparableRelevanceBasis>;

/** One comparable project the agent selected, with its relevance fully documented. */
export const ComparableSelection = z.strictObject({
  caseRef: z.string().trim().min(1).max(128),
  sourceIndex: z.number().int().min(0),
  /** The keeping jurisdiction, echoed from the artifact. */
  jurisdiction: z.strictObject({
    name: z.string().trim().min(1).max(128),
    level: z.enum(['city', 'county', 'other']),
  }),
  relevanceBasis: z.array(ComparableRelevanceBasis).min(1).max(8),
  /** Why this project was selected, in the Lead's terms. */
  selectionReason: z.string().trim().min(1).max(1024),
  /** Confirmed facts the record states, each quoting its passage. */
  confirmedFacts: z
    .array(
      z.strictObject({
        statement: z.string().trim().min(1).max(512),
        supportingPassage: z.string().trim().min(1).max(4000),
      }),
    )
    .min(1)
    .max(20),
  /**
   * Observed outcomes, each echoing the record's confirmed outcome and
   * quoting its passage. Never carried for a record without a confirmed
   * outcome — a description is not an observed outcome.
   */
  observedOutcomes: z
    .array(
      z.strictObject({
        disposition: HistoryOutcomeEcho.shape.disposition,
        statedAs: z.string().trim().min(1).max(256),
        decidedOn: IsoDate.optional(),
        decisionBody: z.string().trim().min(1).max(256).optional(),
        vote: z.string().trim().min(1).max(64).optional(),
        supportingPassage: z.string().trim().min(1).max(3000),
      }),
    )
    .default([]),
  /** Labeled analytical inference. Never exported as an observed fact. */
  analyticalInference: z.strictObject({ statement: z.string().trim().min(1).max(2048) }).optional(),
  /** Required whenever the project has no confirmed outcome. */
  unresolvedQuestions: z.array(OpenQuestion).default([]),
});
export type ComparableSelection = z.infer<typeof ComparableSelection>;

/** One artifact comparable the agent declined, with its reason. */
export const ExcludedComparable = z.strictObject({
  caseRef: z.string().trim().min(1).max(128),
  sourceIndex: z.number().int().min(0),
  reason: z.string().trim().min(1).max(1024),
});
export type ExcludedComparable = z.infer<typeof ExcludedComparable>;

/** One PB-030 conflict the result preserves (echoed, never re-invented). */
export const PreservedConflict = z.strictObject({
  fieldId: z.string().min(1),
  caseRef: z.string().min(1),
  evidenceIds: z.array(z.string().min(1)),
  description: z.string().min(1),
});
export type PreservedConflict = z.infer<typeof PreservedConflict>;

/**
 * `planning-history-research-1`: the validated result the specialist
 * returns. Shape only — the cross-checks against the assignment and the
 * PB-030 context live in `validatePlanningHistoryResearchResult`.
 */
export const PlanningHistoryResearchResult = z.strictObject({
  formatVersion: z.literal(PLANNING_HISTORY_EXPECTED_RESULT),
  taskId: RequestId,
  /** SHA-256 of the canonical assignment this result answers. */
  assignmentSha256: Sha256Hex,
  /** Honest completion claim; judged against the budget and coverage by the validator. */
  completion: z.enum(['complete', 'unresolved', 'limited']),
  fieldSummaries: z.array(HistoryFieldSummary).min(1).max(50),
  comparables: z.array(ComparableSelection).max(50).default([]),
  excludedComparables: z.array(ExcludedComparable).max(100).default([]),
  conflicts: z.array(PreservedConflict).max(100).default([]),
  /** Run-level walls (budget stoppers, scope notes). Never measurements. */
  limitations: z.array(z.string().trim().min(1).max(1024)).default([]),
});
export type PlanningHistoryResearchResult = z.infer<typeof PlanningHistoryResearchResult>;

// ─── Validation support ──────────────────────────────────────────────────────

/** Everything the result validator checks against, all derived from verified inputs. */
export interface PlanningHistoryResearchSupport {
  assignment: PlanningHistoryAssignment;
  /** The artifact's case records for the assigned fields, by (fieldId, caseKey). */
  cases: ReadonlyMap<string, ReadonlyMap<string, HistoryCaseContext>>;
  /** The artifact's comparable projects, by caseKey. */
  comparables: ReadonlyMap<string, HistoryComparableContext>;
  /** The artifact's conflicts for the assigned fields, with their record sides. */
  conflicts: readonly HistoryConflictContext[];
  /** The artifact's unresolved entries for the assigned fields, by fieldId. */
  unresolved: ReadonlyMap<string, readonly HistoryUnresolvedContext[]>;
  /** The artifact's empty searches for the assigned fields, by fieldId. */
  emptySearches: ReadonlyMap<string, readonly HistoryEmptySearchContext[]>;
  /** What PB-030 made available: its outcome kind, or `not-run`. */
  contextOutcome:
    'found' | 'ambiguous' | 'not-found' | 'unavailable' | 'wrong-jurisdiction' | 'not-run';
}

/** One violated assignment or provenance rule among the issues a rejected result reports. */
export class PlanningHistoryResearchValidationError extends Error {
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(`${message}: ${issues.join('; ')}`);
    this.name = 'PlanningHistoryResearchValidationError';
  }
}

/** Whitespace-insensitive comparison, same rule as the other specialist validators. */
const normalizeQuoted = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** True when `quoted` is a verbatim (whitespace-normalized) quote of `stored`. */
const quotesPassage = (quoted: string, stored: string): boolean =>
  normalizeQuoted(stored).includes(normalizeQuoted(quoted));

/** Every passage text one case record carries, keyed by the passage kind. */
function casePassages(record: HistoryCaseContext | HistoryComparableContext): string[] {
  const passages = [record.supportingPassage];
  if (record.outcome !== undefined) passages.push(record.outcome.supportingPassage);
  if (record.retainedUnits !== undefined) passages.push(record.retainedUnits.supportingPassage);
  return passages;
}

/** Every passage text one comparable record carries, including conditions and timeline. */
function comparablePassageTexts(record: HistoryComparableContext): string[] {
  const passages = casePassages(record);
  passages.push(...record.conditions);
  for (const event of record.timeline) {
    passages.push(
      event.note !== undefined
        ? `${event.event} ${event.date}: ${event.note}`
        : `${event.event} ${event.date}`,
    );
  }
  return passages;
}

/** True when the echoed outcome states exactly what the record's outcome states. */
function outcomeEchoMatches(echo: HistoryOutcomeEcho, outcome: HistoryOutcomeEcho): boolean {
  return (
    echo.disposition === outcome.disposition &&
    echo.statedAs === outcome.statedAs &&
    echo.decidedOn === outcome.decidedOn &&
    echo.decisionBody === outcome.decisionBody &&
    echo.vote === outcome.vote &&
    (echo.supportingLocator ?? '') === (outcome.supportingLocator ?? '') &&
    quotesPassage(echo.supportingPassage, outcome.supportingPassage) &&
    normalizeQuoted(echo.supportingPassage) === normalizeQuoted(outcome.supportingPassage)
  );
}

/**
 * Cross-validate a parsed result against its assignment and the verified
 * PB-030 context. Runs after `PlanningHistoryResearchResult.parse`, which
 * checks shape but not provenance. Throws
 * `PlanningHistoryResearchValidationError` listing every violated rule; a
 * rejected result is never published, adopted, or stored.
 *
 * The invariants:
 *  1. the result answers this assignment (task identity);
 *  2. every assigned field is summarized exactly once, and no other field
 *     appears — the scope cannot widen;
 *  3. every finding names a case record the verified PB-030 context
 *     actually contains under that field and source — wrong-task,
 *     wrong-property, or fabricated identifiers are rejected;
 *  4. outcome classes agree with the artifact's own outcome labels: a
 *     final decision requires a confirmed approval/denial outcome echoed
 *     verbatim from the record's outcome passage; a terminal status
 *     requires a confirmed non-decision disposition; a pending decision
 *     requires a pending outcome; and the process-posture classes (staff
 *     recommendation, application filing, unstated outcome) carry no
 *     outcome claim at all — a description is never an outcome;
 *  5. unit claims quote the right passage kind: approved, permitted, and
 *     built counts quote a confirmed outcome passage; retained counts
 *     quote the record's own retained-units passage with the exact stated
 *     count; proposed counts quote record text; every claimed count
 *     appears in the passage it quotes — proposed units are never
 *     presented as approved, permitted, built, or retained;
 *  6. `no-records` summaries cite an empty search the artifact actually
 *     recorded, and `unavailable` summaries say what is missing — absence
 *     is never proof of absence;
 *  7. every artifact record, unresolved entry, and conflict for an
 *     assigned field is represented — records as findings, unresolved
 *     entries as open questions, conflicts as echoed preserved conflicts
 *     whose both sides stay separate findings; nothing is dropped and no
 *     winner is selected;
 *  8. comparable selections respect the assignment's typed criteria, and
 *     every relevance basis, confirmed fact, and observed outcome quotes
 *     the project's own record text; a project without a confirmed
 *     outcome carries no observed outcome and says what is missing;
 *     comparables outside the criteria (or unselected artifact projects)
 *     are excluded with explicit reasons; proximity alone is never a
 *     criterion;
 *  9. completion is honest: `limited` names what stopped the run,
 *     `unresolved` hands at least one question back.
 */
export function validatePlanningHistoryResearchResult(
  candidate: PlanningHistoryResearchResult,
  support: PlanningHistoryResearchSupport,
): PlanningHistoryResearchResult {
  const issues: string[] = [];
  const { assignment } = support;

  if (candidate.taskId !== assignment.taskId) {
    issues.push(`result is for task ${candidate.taskId}, not ${assignment.taskId}`);
  }

  // ── Field summaries: scope and coverage ──────────────────────────────────
  const assignedFields = new Set(assignment.fieldIds);
  const summarized = new Set<string>();
  const openQuestionIds = new Set<string>();
  const findingsByField = new Map<string, HistoryFinding[]>();

  for (const summary of candidate.fieldSummaries) {
    const where = `summary ${summary.fieldId}`;
    if (summarized.has(summary.fieldId)) {
      issues.push(`${where}: more than one summary for this field`);
      continue;
    }
    summarized.add(summary.fieldId);
    if (!assignedFields.has(summary.fieldId)) {
      issues.push(`${where}: field is outside the assignment`);
      continue;
    }

    const records = support.cases.get(summary.fieldId) ?? new Map();
    const unresolvedEntries = support.unresolved.get(summary.fieldId) ?? [];
    const emptySearches = support.emptySearches.get(summary.fieldId) ?? [];

    for (const question of summary.openQuestions) {
      if (openQuestionIds.has(question.questionId)) {
        issues.push(`${where}: open question ${question.questionId} repeats an ID`);
      }
      openQuestionIds.add(question.questionId);
      if (question.subjectId !== undefined && question.subjectId !== summary.fieldId) {
        issues.push(
          `${where}: open question ${question.questionId} names subject ${question.subjectId}, ` +
            `not ${summary.fieldId}`,
        );
      }
    }

    if (summary.outcome === 'unavailable') {
      if (summary.findings.length > 0) {
        issues.push(`${where}: an unavailable summary must not carry findings`);
      }
      if (summary.limitations.length === 0) {
        issues.push(`${where}: an unavailable summary must say what is missing`);
      }
      if (records.size > 0 || unresolvedEntries.length > 0) {
        issues.push(
          `${where}: the PB-030 context carries records or unresolved entries for this field; ` +
            'report them instead of calling the field unavailable',
        );
      }
      continue;
    }

    if (support.contextOutcome !== 'found') {
      issues.push(
        `${where}: PB-030 did not provide a found result for this task ` +
          `(outcome: ${support.contextOutcome}); the summary must be "unavailable"`,
      );
      continue;
    }

    if (summary.outcome === 'no-records') {
      if (records.size > 0 || unresolvedEntries.length > 0) {
        issues.push(
          `${where}: the PB-030 context carries records or unresolved entries for this field; ` +
            'a no-records summary contradicts the available proposals',
        );
      }
      if (emptySearches.length === 0) {
        issues.push(
          `${where}: a no-records summary requires an empty search in the PB-030 context to cite`,
        );
      }
      if (summary.noRecordsSourceIds.length === 0) {
        issues.push(`${where}: a no-records summary must cite the empty search's source ID`);
      }
      for (const sourceId of summary.noRecordsSourceIds) {
        if (!emptySearches.some((search) => search.sourceId === sourceId)) {
          issues.push(`${where}: cited source ${sourceId} recorded no empty search for this field`);
        }
      }
      if (summary.limitations.length === 0) {
        issues.push(
          `${where}: a no-records summary must carry a limitation — an empty search is never ` +
            'proof that no history exists',
        );
      }
      continue;
    }

    // outcome === 'researched'
    if (records.size === 0 && unresolvedEntries.length === 0) {
      issues.push(
        `${where}: the PB-030 context carries no records for this field; summarize it as ` +
          `"no-records" (citing an empty search) or "unavailable" instead`,
      );
    }
    const findings: HistoryFinding[] = [];
    const seenKeys = new Set<string>();
    for (const finding of summary.findings) {
      const key = historyCaseKey(finding.caseRef, finding.sourceIndex);
      const record = records.get(key);
      if (record === undefined) {
        issues.push(
          `${where}: finding ${finding.caseRef} (source ${finding.sourceIndex}) does not match ` +
            'any case record in the verified PB-030 context for this field',
        );
        continue;
      }
      if (seenKeys.has(key)) {
        issues.push(`${where}: repeats finding ${finding.caseRef} (source ${finding.sourceIndex})`);
        continue;
      }
      seenKeys.add(key);
      findings.push(finding);
      validateFinding(finding, record, where, issues);
    }
    findingsByField.set(summary.fieldId, findings);

    // Coverage: every artifact record for an assigned field is represented.
    for (const key of records.keys()) {
      if (!seenKeys.has(key)) {
        issues.push(
          `${where}: case ${key} is in the PB-030 context for this field but has no finding; ` +
            'records are never silently dropped',
        );
      }
    }
    // Coverage: every unresolved entry becomes an explicit open question.
    for (const entry of unresolvedEntries) {
      const normalized = normalizeCaseRefKey(entry.caseRef);
      const covered = summary.openQuestions.some((question) =>
        normalizeCaseRefKey(`${question.question} ${question.blocker}`).includes(normalized),
      );
      if (!covered) {
        issues.push(
          `${where}: PB-030 could not resolve case ${entry.caseRef} (${entry.reason}); the ` +
            'summary must carry an open question asking for the final disposition',
        );
      }
    }
  }

  for (const fieldId of assignment.fieldIds) {
    if (!summarized.has(fieldId)) {
      issues.push(`no summary for assigned field ${fieldId}`);
    }
  }

  // ── Conflicts: echoed, never re-invented; sides stay separate ────────────
  const preservedKeys = new Set<string>();
  for (const conflict of candidate.conflicts) {
    const where = `conflict ${conflict.fieldId}/${conflict.caseRef}`;
    if (!assignedFields.has(conflict.fieldId)) {
      issues.push(`${where}: field is outside the assignment`);
      continue;
    }
    const context = support.conflicts.find(
      (entry) =>
        entry.fieldId === conflict.fieldId &&
        normalizeCaseRefKey(entry.caseRef) === normalizeCaseRefKey(conflict.caseRef),
    );
    if (context === undefined) {
      issues.push(
        `${where}: no recorded PB-030 conflict for this case; PB-036 preserves conflicts, ` +
          'it never invents them',
      );
      continue;
    }
    const key = `${conflict.fieldId}\u0000${normalizeCaseRefKey(conflict.caseRef)}`;
    if (preservedKeys.has(key)) {
      issues.push(`${where}: repeats a preserved conflict`);
      continue;
    }
    preservedKeys.add(key);
    const sameIds =
      conflict.evidenceIds.length === context.evidenceIds.length &&
      [...conflict.evidenceIds].sort().join('\u0000') ===
        [...context.evidenceIds].sort().join('\u0000');
    if (!sameIds || conflict.description !== context.description) {
      issues.push(
        `${where}: a preserved conflict must echo the recorded PB-030 conflict exactly ` +
          '(evidence IDs and description)',
      );
    }
    // Both sides stay visible as separate findings.
    const findings = findingsByField.get(conflict.fieldId) ?? [];
    for (const side of context.sides) {
      const covered = findings.some(
        (finding) =>
          historyCaseKey(finding.caseRef, finding.sourceIndex) ===
          historyCaseKey(conflict.caseRef, side.sourceIndex),
      );
      if (!covered) {
        issues.push(
          `${where}: conflicting record side (source ${side.sourceIndex}) has no finding; ` +
            'contradictory records stay separate, never merged into a winner',
        );
      }
    }
  }
  for (const context of support.conflicts) {
    const key = `${context.fieldId}\u0000${normalizeCaseRefKey(context.caseRef)}`;
    if (!preservedKeys.has(key)) {
      issues.push(
        `conflict ${context.fieldId}/${context.caseRef} is recorded in the PB-030 context for an ` +
          'assigned field but is not preserved in the result',
      );
    }
  }

  // ── Comparables: criteria, provenance, and honest outcomes ───────────────
  const criteria = assignment.comparableCriteria;
  if (criteria === null && candidate.comparables.length > 0) {
    issues.push('comparableCriteria is null; the result must not select comparables');
  }
  if (criteria !== null && candidate.comparables.length > criteria.maxCount) {
    issues.push(
      `the assignment allows at most ${criteria.maxCount} comparables; ` +
        `the result selects ${candidate.comparables.length}`,
    );
  }
  if (support.contextOutcome !== 'found' && candidate.comparables.length > 0) {
    issues.push(
      `PB-030 did not provide a found result (outcome: ${support.contextOutcome}); ` +
        'no comparable can be selected',
    );
  }
  const selectedKeys = new Set<string>();
  for (const selection of candidate.comparables) {
    const where = `comparable ${selection.caseRef} (source ${selection.sourceIndex})`;
    const key = historyCaseKey(selection.caseRef, selection.sourceIndex);
    const record = support.comparables.get(key);
    if (record === undefined) {
      issues.push(`${where}: no such project in the verified PB-030 context`);
      continue;
    }
    if (selectedKeys.has(key)) {
      issues.push(`${where}: selects the same project twice`);
      continue;
    }
    selectedKeys.add(key);

    if (
      selection.jurisdiction.name !== record.jurisdiction.name ||
      selection.jurisdiction.level !== record.jurisdiction.level
    ) {
      issues.push(`${where}: jurisdiction must echo the record verbatim`);
    }
    if (
      criteria !== null &&
      criteria.jurisdictions !== undefined &&
      !criteria.jurisdictions.some(
        (name) =>
          normalizeJurisdictionName(name) === normalizeJurisdictionName(record.jurisdiction.name),
      )
    ) {
      issues.push(
        `${where}: keeping jurisdiction "${record.jurisdiction.name}" is outside the assignment's ` +
          'comparable jurisdictions',
      );
    }
    if (
      criteria !== null &&
      (criteria.decidedOnFrom !== undefined || criteria.decidedOnTo !== undefined)
    ) {
      const decidedOn = record.outcome?.decidedOn;
      if (
        decidedOn === undefined ||
        (criteria.decidedOnFrom !== undefined && decidedOn < criteria.decidedOnFrom) ||
        (criteria.decidedOnTo !== undefined && decidedOn > criteria.decidedOnTo)
      ) {
        issues.push(
          `${where}: the assignment bounds the decision period to ` +
            `[${criteria.decidedOnFrom ?? '…'}, ${criteria.decidedOnTo ?? '…'}], but this project's ` +
            `decision date is ${decidedOn ?? 'not stated'}`,
        );
      }
    }

    if (criteria !== null && criteria.requireConfirmedOutcome === true) {
      if (record.outcomeLabel !== 'confirmed' || selection.observedOutcomes.length === 0) {
        issues.push(
          `${where}: the assignment requires a confirmed outcome; this project's outcome label is ` +
            `"${record.outcomeLabel}" and it carries no observed outcome`,
        );
      }
    }

    const passageTexts = comparablePassageTexts(record);
    for (const basis of selection.relevanceBasis) {
      if (!passageTexts.some((text) => quotesPassage(basis.supportingPassage, text))) {
        issues.push(
          `${where}: relevance basis for ${basis.criterion} does not quote the project's own ` +
            'record text',
        );
      }
    }
    for (const fact of selection.confirmedFacts) {
      if (!passageTexts.some((text) => quotesPassage(fact.supportingPassage, text))) {
        issues.push(`${where}: confirmed fact does not quote the project's own record text`);
      }
    }

    // Observed outcomes exist only when the record states a confirmed outcome.
    if (record.outcomeLabel !== 'confirmed' && selection.observedOutcomes.length > 0) {
      issues.push(
        `${where}: the record's outcome is "${record.outcomeLabel}"; a project description is ` +
          'never an observed outcome',
      );
    }
    if (record.outcome === undefined) {
      if (selection.observedOutcomes.length > 0) {
        issues.push(`${where}: the record states no outcome; observed outcomes cannot be echoed`);
      }
    } else {
      for (const observed of selection.observedOutcomes) {
        const matches =
          observed.disposition === record.outcome.disposition &&
          observed.statedAs === record.outcome.statedAs &&
          observed.decidedOn === record.outcome.decidedOn &&
          observed.decisionBody === record.outcome.decisionBody &&
          observed.vote === record.outcome.vote &&
          normalizeQuoted(observed.supportingPassage) ===
            normalizeQuoted(record.outcome.supportingPassage);
        if (!matches) {
          issues.push(
            `${where}: an observed outcome must echo the record's confirmed outcome exactly, ` +
              'including its passage',
          );
        }
      }
    }

    if (record.outcomeLabel !== 'confirmed' && selection.unresolvedQuestions.length === 0) {
      issues.push(
        `${where}: the project has no confirmed outcome; the selection must say what is missing ` +
          'with an unresolved question',
      );
    }
    for (const question of selection.unresolvedQuestions) {
      if (openQuestionIds.has(question.questionId)) {
        issues.push(`${where}: open question ${question.questionId} repeats an ID`);
      }
      openQuestionIds.add(question.questionId);
    }
  }

  // Every unselected artifact comparable is excluded with an explicit reason.
  for (const [key, record] of support.comparables) {
    if (selectedKeys.has(key)) continue;
    const excluded = candidate.excludedComparables.find(
      (entry) => historyCaseKey(entry.caseRef, entry.sourceIndex) === key,
    );
    if (excluded === undefined) {
      issues.push(
        `comparable ${record.caseRef} (source ${record.sourceIndex}) is in the PB-030 context but ` +
          'is neither selected nor explicitly excluded with a reason',
      );
    }
  }
  for (const excluded of candidate.excludedComparables) {
    const key = historyCaseKey(excluded.caseRef, excluded.sourceIndex);
    if (!support.comparables.has(key)) {
      issues.push(
        `excluded comparable ${excluded.caseRef} (source ${excluded.sourceIndex}) is not in the ` +
          'PB-030 context',
      );
    }
  }

  // ── Honest completion ────────────────────────────────────────────────────
  if (candidate.completion === 'limited' && candidate.limitations.length === 0) {
    issues.push('completion "limited" must say what stopped the run in result limitations');
  }
  if (candidate.completion === 'unresolved') {
    const hasOpenQuestion =
      candidate.fieldSummaries.some((summary) => summary.openQuestions.length > 0) ||
      candidate.comparables.some((selection) => selection.unresolvedQuestions.length > 0);
    if (!hasOpenQuestion) {
      issues.push('completion "unresolved" must hand at least one open question back');
    }
  }

  if (issues.length > 0) {
    throw new PlanningHistoryResearchValidationError(
      `planning-history-research result for task ${candidate.taskId} failed validation`,
      issues,
    );
  }
  return candidate;
}

/** One finding's classification, outcome echo, and unit claims, against its record. */
function validateFinding(
  finding: HistoryFinding,
  record: HistoryCaseContext,
  where: string,
  issues: string[],
): void {
  const label = finding.outcomeClass;
  const echo = finding.outcomeEcho;

  if (label === 'final-decision') {
    if (record.outcomeLabel !== 'confirmed' || record.outcome === undefined) {
      issues.push(
        `${where}: ${finding.caseRef} is classified as a final decision, but the record's outcome ` +
          `is "${record.outcomeLabel}"; a description, an agenda entry, or a search hit is never a ` +
          'final decision',
      );
    } else if (!DECISION_DISPOSITIONS.includes(record.outcome.disposition)) {
      issues.push(
        `${where}: ${finding.caseRef}'s disposition "${record.outcome.disposition}" is not an ` +
          'approval or denial; classify it as a terminal status instead',
      );
    } else if (echo === undefined) {
      issues.push(`${where}: a final-decision finding must echo the stated outcome`);
    } else if (!outcomeEchoMatches(echo, record.outcome)) {
      issues.push(
        `${where}: ${finding.caseRef}'s outcome echo must restate the record's stated outcome ` +
          'verbatim, including its passage',
      );
    }
  } else if (label === 'terminal-status') {
    if (record.outcomeLabel !== 'confirmed' || record.outcome === undefined) {
      issues.push(
        `${where}: ${finding.caseRef} is classified as a terminal status, but the record's ` +
          `outcome is "${record.outcomeLabel}"`,
      );
    } else if (!TERMINAL_DISPOSITIONS.includes(record.outcome.disposition)) {
      issues.push(
        `${where}: ${finding.caseRef}'s disposition "${record.outcome.disposition}" is an approval ` +
          'or denial; classify it as a final decision instead',
      );
    } else if (echo === undefined) {
      issues.push(`${where}: a terminal-status finding must echo the stated outcome`);
    } else if (!outcomeEchoMatches(echo, record.outcome)) {
      issues.push(
        `${where}: ${finding.caseRef}'s outcome echo must restate the record's stated outcome ` +
          'verbatim, including its passage',
      );
    }
  } else if (label === 'pending-decision') {
    if (record.outcomeLabel !== 'pending' || record.outcome === undefined) {
      issues.push(
        `${where}: ${finding.caseRef} is classified as pending, but the record's outcome is ` +
          `"${record.outcomeLabel}"`,
      );
    } else if (echo === undefined) {
      issues.push(`${where}: a pending-decision finding must echo the stated pending outcome`);
    } else if (!outcomeEchoMatches(echo, record.outcome)) {
      issues.push(
        `${where}: ${finding.caseRef}'s outcome echo must restate the record's stated outcome ` +
          'verbatim, including its passage',
      );
    }
  } else {
    // staff-recommendation | application-filing | no-outcome-stated
    if (echo !== undefined) {
      issues.push(
        `${where}: a "${label}" finding must not carry an outcome claim; the record states no ` +
          'final decision the finding could echo',
      );
    }
    if (record.outcomeLabel === 'confirmed') {
      issues.push(
        `${where}: ${finding.caseRef} has a stated outcome in the record; classify it as a final ` +
          'decision or terminal status instead of a process posture',
      );
    }
  }

  // Unit claims: the passage kind must match the claim kind.
  for (const claim of finding.unitClaims) {
    const claimWhere = `${where}: ${finding.caseRef} unit claim (${claim.kind}, ${claim.count})`;
    const quoted = normalizeQuoted(claim.supportingPassage);
    if (quoted === '') {
      issues.push(`${claimWhere}: empty supporting passage`);
      continue;
    }
    if (claim.kind === 'retained') {
      if (record.retainedUnits === undefined) {
        issues.push(`${claimWhere}: the record states no retained-unit count`);
      } else if (claim.count !== record.retainedUnits.count) {
        issues.push(
          `${claimWhere}: the record states ${record.retainedUnits.count} retained units; the ` +
            'claim must restate that exact count',
        );
      } else if (!quotesPassage(claim.supportingPassage, record.retainedUnits.supportingPassage)) {
        issues.push(
          `${claimWhere}: retained-unit claims quote the record's retained-units passage`,
        );
      }
      continue;
    }
    if (claim.kind === 'proposed') {
      const fromRecord = casePassages(record).some((text) =>
        quotesPassage(claim.supportingPassage, text),
      );
      if (!fromRecord) {
        issues.push(`${claimWhere}: proposed-unit claims quote the record's own passage text`);
      } else if (!quoted.includes(String(claim.count))) {
        issues.push(`${claimWhere}: the claimed count does not appear in the quoted passage`);
      }
      continue;
    }
    // approved | permitted | built: only a confirmed outcome passage can carry them.
    if (record.outcomeLabel !== 'confirmed' || record.outcome === undefined) {
      issues.push(
        `${claimWhere}: the record has no confirmed outcome; a project description can propose ` +
          `units but never ${claim.kind} ones`,
      );
      continue;
    }
    if (!quotesPassage(claim.supportingPassage, record.outcome.supportingPassage)) {
      issues.push(
        `${claimWhere}: ${claim.kind}-unit claims quote the record's outcome passage, not the ` +
          'project description',
      );
      continue;
    }
    if (!quoted.includes(String(claim.count))) {
      issues.push(`${claimWhere}: the claimed count does not appear in the quoted passage`);
    }
  }
}

/**
 * Parse and cross-validate a result from unknown JSON.
 * @throws the ZodError for shape problems,
 *   PlanningHistoryResearchValidationError for provenance ones.
 */
export function parsePlanningHistoryResearchResult(
  input: unknown,
  support: PlanningHistoryResearchSupport,
): PlanningHistoryResearchResult {
  return validatePlanningHistoryResearchResult(PlanningHistoryResearchResult.parse(input), support);
}
