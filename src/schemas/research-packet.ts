/**
 * ResearchPacket: the structured result a specialist agent returns for one
 * assigned research task. This is the primary contract between agents and
 * the rest of the pipeline, so it carries everything downstream consumers
 * need without re-reading the agent transcript.
 */
import { z } from 'zod';
import { Id, IsoDate, Jurisdiction } from './project-input.js';
import {
  AuthorityClassification,
  ClaimType,
  ConflictRecord,
  DerivationMethod,
  OpenQuestion,
  ProposedFact,
  ResolutionStatus,
  SourceRecord,
} from './evidence.js';

/** One research task assigned to a specialist agent. */
export const ResearchTask = z.strictObject({
  taskId: Id,
  /** The catalog row this task researches (when the task is catalog-driven). */
  catalogRowId: Id.optional(),
  /** Natural-language statement of what must be resolved. */
  question: z.string().trim().min(1).max(4096),
  /** Jurisdictions whose authorities govern this task. */
  jurisdictions: z.array(Jurisdiction).min(1),
  /** Role expected to execute the task (see src/agents). */
  assignedRole: z.string().trim().min(1).max(64),
  createdAt: IsoDate,
});
export type ResearchTask = z.infer<typeof ResearchTask>;

/** Usage measurements bounding one packet's production. */
export const UsageMeasurements = z.strictObject({
  /** Model tokens reported for the run, when the runtime surfaces them. */
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  /** Number of tool calls the agent made. */
  toolCalls: z.number().int().nonnegative(),
  /** Wall-clock production time in milliseconds. */
  elapsedMs: z.number().int().nonnegative(),
  /** Estimated cost in US dollars, when computable. */
  estimatedCostUsd: z.number().nonnegative().optional(),
});
export type UsageMeasurements = z.infer<typeof UsageMeasurements>;

/** Limitations the researcher wants downstream consumers to know. */
export const PacketLimitations = z.strictObject({
  /** Tools that were unavailable or too limited to fully resolve the task. */
  toolLimitations: z.array(z.string().trim().min(1).max(1024)).default([]),
  /** Input limitations (missing documents, ambiguous input, stale data). */
  inputLimitations: z.array(z.string().trim().min(1).max(1024)).default([]),
});
export type PacketLimitations = z.infer<typeof PacketLimitations>;

/**
 * The complete research result for one task.
 */
export const ResearchPacket = z.strictObject({
  /** Schema/version tag for forward compatibility. */
  packetVersion: z.literal(1),
  packetId: Id,
  /** The task this packet answers. */
  task: ResearchTask,
  /** The catalog row the task researched, when catalog-driven. */
  catalogRowId: Id.optional(),

  /** The resolved value. Required unless the status says why there is none. */
  value: z.string().trim().max(4096).optional(),
  resolutionStatus: ResolutionStatus,

  /** Facts proposed by the agent. Canonical adoption is a later, deterministic step. */
  proposedFacts: z.array(ProposedFact).default([]),
  /** Sources consulted or cited. */
  sources: z.array(SourceRecord).default([]),
  /** Exact supporting passages or extracted values, keyed to their sources. */
  supportingPassages: z
    .array(
      z.strictObject({
        factId: Id,
        sourceId: Id,
        passage: z.string().trim().min(1).max(8192),
        locator: z.string().trim().max(512).optional(),
      }),
    )
    .default([]),

  /** Conflicting evidence observed for this task. */
  conflicts: z.array(ConflictRecord).default([]),

  /** Authorities and databases searched (including ones that came up empty). */
  authoritiesSearched: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(256),
        authority: AuthorityClassification,
        jurisdiction: Jurisdiction.optional(),
        /** The query or lookup performed. */
        query: z.string().trim().min(1).max(1024),
        found: z.boolean(),
      }),
    )
    .default([]),

  /** Questions requiring human or customer resolution. */
  openQuestions: z.array(OpenQuestion).default([]),
  limitations: PacketLimitations.default({
    toolLimitations: [],
    inputLimitations: [],
  }),

  /** How the (optional) value was derived. */
  derivation: DerivationMethod.optional(),
  claimType: ClaimType.optional(),

  /** Retrieval and as-of dates: when evidence was fetched and what time it speaks for. */
  retrievedOn: IsoDate.optional(),
  asOf: IsoDate.optional(),

  /** Jurisdiction and authority classification of the resolved value. */
  jurisdiction: Jurisdiction.optional(),
  authority: AuthorityClassification.optional(),

  usage: UsageMeasurements,
  /** ISO timestamp when the packet was produced. */
  producedAt: IsoDate,
});
export type ResearchPacket = z.infer<typeof ResearchPacket>;

/**
 * Cross-field validation for a packet: statuses and values must agree.
 * Separate from the base schema so callers can distinguish shape errors
 * from semantic errors.
 */
export class PacketValidationError extends Error {
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(`${message}: ${issues.join('; ')}`);
    this.name = 'PacketValidationError';
  }
}

/**
 * Validate a packet's shape and its status/value invariants.
 * @param candidate the parsed-by-Zod packet to validate.
 * @returns the same packet, typed.
 * @throws PacketValidationError when semantic invariants are violated.
 */
export function validateResearchPacket(candidate: ResearchPacket): ResearchPacket {
  const issues: string[] = [];
  const status = candidate.resolutionStatus;

  if (status === 'evidenced') {
    if (candidate.value === undefined) {
      issues.push('status "evidenced" requires a value');
    }
    if (candidate.proposedFacts.length === 0) {
      issues.push('status "evidenced" requires at least one proposed fact');
    }
    if (candidate.sources.length === 0) {
      issues.push('status "evidenced" requires at least one source');
    }
  }
  if (status === 'derived' && candidate.value === undefined) {
    issues.push('status "derived" requires a value');
  }
  if (status === 'conflicting' && candidate.conflicts.length === 0) {
    issues.push('status "conflicting" requires at least one conflict record');
  }
  if (status === 'not-found' && candidate.value !== undefined) {
    issues.push('status "not-found" must not carry a value');
  }
  if (status === 'not-applicable' && candidate.value !== undefined) {
    issues.push('status "not-applicable" must not carry a value');
  }
  if (status === 'requires-document' && candidate.openQuestions.length === 0) {
    issues.push('status "requires-document" requires at least one open question');
  }
  if (status === 'not-researched' && candidate.proposedFacts.length > 0) {
    issues.push('status "not-researched" must not carry proposed facts');
  }

  // Every supporting passage must reference known facts and sources.
  const factIds = new Set(candidate.proposedFacts.map((f) => f.factId));
  const sourceIds = new Set(candidate.sources.map((s) => s.sourceId));
  for (const passage of candidate.supportingPassages) {
    if (!factIds.has(passage.factId)) {
      issues.push(`supporting passage references unknown fact ${passage.factId}`);
    }
    if (!sourceIds.has(passage.sourceId)) {
      issues.push(`supporting passage references unknown source ${passage.sourceId}`);
    }
  }
  // Every proposed fact must cite a known source.
  for (const fact of candidate.proposedFacts) {
    if (!sourceIds.has(fact.sourceId)) {
      issues.push(`fact ${fact.factId} cites unknown source ${fact.sourceId}`);
    }
  }
  // Conflicts must reference known evidence-bearing facts via their records.
  const conflictIds = new Set(candidate.conflicts.map((c) => c.conflictId));
  for (const conflict of candidate.conflicts) {
    if (new Set(conflict.evidenceIds).size !== conflict.evidenceIds.length) {
      issues.push(`conflict ${conflict.conflictId} repeats an evidence id`);
    }
  }
  if (conflictIds.size !== candidate.conflicts.length) {
    issues.push('conflict ids must be unique');
  }

  if (issues.length > 0) {
    throw new PacketValidationError(
      `research packet ${candidate.packetId} failed validation`,
      issues,
    );
  }
  return candidate;
}

/** Parse and validate a packet from unknown JSON. */
export function parseResearchPacket(input: unknown): ResearchPacket {
  return validateResearchPacket(ResearchPacket.parse(input));
}
