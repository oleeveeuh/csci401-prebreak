/**
 * Evidence-ledger contracts: the durable research vocabulary shared by
 * Research Packets, the evidence store, and (later) the deterministic
 * evidence services that own the canonical ledger.
 *
 * Agents may propose facts; these schemas define what a proposal must carry.
 */
import { z } from 'zod';
import { Id, IsoDate, Jurisdiction } from './project-input.js';
import { FINDING_STATUSES } from './field-catalog.js';

/**
 * How a researched value was resolved: the catalog's finding statuses, plus
 * `not-researched` for internal workspace state. `not-researched` is never
 * returned as a finding status; the output reports it via `remainingFieldIds`.
 */
export const ResolutionStatus = z.enum([...FINDING_STATUSES, 'not-researched']);
export type ResolutionStatus = z.infer<typeof ResolutionStatus>;

/** What kind of claim a proposed fact makes. */
export const ClaimType = z.enum([
  'regulatory-standard',
  'measured-quantity',
  'calculated-quantity',
  'document-extract',
  'site-observation',
  'assertion',
]);
export type ClaimType = z.infer<typeof ClaimType>;

/**
 * How the value was derived. Deterministic derivations (arithmetic over
 * cited inputs) are distinguishable from researched or reported values so
 * later verification can re-run them.
 */
export const DerivationMethod = z.enum([
  'direct-source-quotation',
  'source-extracted-value',
  'arithmetic-from-cited-inputs',
  'computed-by-tool',
  'customer-provided',
  'unknown',
]);
export type DerivationMethod = z.infer<typeof DerivationMethod>;

/**
 * Authority classification for a source: how binding it is for the
 * jurisdiction it governs.
 */
export const AuthorityClassification = z.enum([
  'statute',
  'regulation',
  'municipal-code',
  'standard-of-practice',
  'agency-database',
  'commercial-database',
  'primary-document',
  'secondary-source',
]);
export type AuthorityClassification = z.infer<typeof AuthorityClassification>;

/** A source consulted or cited during research. */
export const SourceRecord = z.strictObject({
  sourceId: Id,
  /** Human-readable citation of the source. */
  citation: z.string().trim().min(1).max(2048),
  /** Publisher or custodian of the source. */
  publisher: z.string().trim().min(1).max(256),
  /** URL when the source was retrieved online. */
  url: z.string().url().optional(),
  /** Classification of the authority behind the source. */
  authority: AuthorityClassification,
  /** Jurisdiction the source governs, when it is jurisdictional. */
  jurisdiction: Jurisdiction.optional(),
  /** When the source's content was published or last revised, when known. */
  publishedOn: IsoDate.optional(),
  /** When we retrieved it. */
  retrievedOn: IsoDate,
  /** The as-of date of the value the source supports (may differ from retrieval). */
  asOf: IsoDate.optional(),
  /**
   * SHA-256 of the source's content bytes, when the source was captured
   * during the run (PB-064): the hash the run-time store recorded. Absent
   * for caller-supplied sources whose provenance is the input bundle.
   */
  contentSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256')
    .optional(),
  /** Byte size of the captured content, when known (PB-064). */
  sizeBytes: z.number().int().positive().optional(),
  /** A licence note for the captured content, when recorded (PB-064). */
  licence: z.string().trim().min(1).max(1024).optional(),
});
export type SourceRecord = z.infer<typeof SourceRecord>;

/** One proposed fact with its exact support. */
export const ProposedFact = z.strictObject({
  factId: Id,
  /** The proposed value, verbatim from the source or extracted as stated. */
  value: z.string().trim().min(1).max(4096),
  /** Normalized form of the value when it has one (number + unit). */
  normalizedValue: z
    .strictObject({
      numeric: z.number(),
      unit: z.string().trim().min(1).max(64),
    })
    .optional(),
  /** The exact supporting passage or the exact extracted value. */
  supportingPassage: z.string().trim().min(1).max(8192),
  /** Where in the source the passage was found (page, section, table). */
  supportingLocator: z.string().trim().max(512).optional(),
  /** The source that supports the fact. */
  sourceId: Id,
  claimType: ClaimType,
  derivation: DerivationMethod,
  /** Assumptions the derivation relied on; present only for calculated facts. */
  assumptions: z.array(z.string().trim().min(1).max(1024)).optional(),
  /** Version string identifying the calculation formula used. */
  calculationVersion: z.string().trim().min(1).max(64).optional(),
});
export type ProposedFact = z.infer<typeof ProposedFact>;

/** One item in the evidence ledger. */
export const EvidenceItem = z.strictObject({
  evidenceId: Id,
  /** The catalog row or question this evidence bears on. */
  subjectId: Id,
  fact: ProposedFact,
  /** Confidence the researcher assigns, with reason. */
  confidence: z.enum(['low', 'medium', 'high']),
  confidenceRationale: z.string().trim().max(2048),
  recordedAt: IsoDate,
});
export type EvidenceItem = z.infer<typeof EvidenceItem>;

/** Two or more evidence items that disagree on the same subject. */
export const ConflictRecord = z
  .strictObject({
    conflictId: Id,
    subjectId: Id,
    /** The evidence ids in conflict. */
    evidenceIds: z.array(Id).min(2),
    /** Description of the disagreement. */
    description: z.string().trim().min(1).max(4096),
    /** How the conflict could be resolved, when known. */
    suggestedResolution: z.string().trim().max(4096).optional(),
    recordedAt: IsoDate,
    /** Id of the agent or rule that resolved this conflict. */
    resolvedBy: z.string().trim().min(1).max(256).optional(),
    /** Reasoning behind the resolution decision. */
    decisionBasis: z.string().trim().min(1).max(4096).optional(),
    /** When the conflict was resolved. */
    resolvedAt: IsoDate.optional(),
    /** Evidence items retained after resolution (min 1 when present). */
    retainedCandidateIds: z.array(Id).min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (
      val.resolvedAt !== undefined &&
      (val.resolvedBy === undefined || val.decisionBasis === undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'resolvedBy and decisionBasis are required when resolvedAt is present',
        path: ['resolvedAt'],
      });
    }
  });
export type ConflictRecord = z.infer<typeof ConflictRecord>;

/** A question that research could not answer and a human must resolve. */
export const OpenQuestion = z.strictObject({
  questionId: Id,
  subjectId: Id.optional(),
  question: z.string().trim().min(1).max(4096),
  /** Why the pipeline could not resolve it. */
  blocker: z.string().trim().min(1).max(4096),
  /** Customer documents that would unblock it, when applicable. */
  requestedDocuments: z.array(z.string().trim().min(1).max(256)).default([]),
  raisedAt: IsoDate,
});
export type OpenQuestion = z.infer<typeof OpenQuestion>;

/** JSONL-friendly envelope helpers for the workspace evidence files. */
export const EvidenceItemLine = EvidenceItem;
export const SourceLine = SourceRecord;
export const ConflictLine = ConflictRecord;
