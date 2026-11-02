/**
 * PB-031: the Site and Parcel Research Agent contracts.
 *
 * The agent interprets the AVAILABLE jurisdiction, parcel-assessor, and GIS
 * proposals — the published PB-024 subject-location artifact, the published
 * PB-025 parcel-assessor artifact, the published PB-026 site-GIS artifact,
 * plus the saved request's own subject and any existing PB-021 evidence
 * records — for specific requested field IDs, and returns one ResearchPacket
 * per field it addressed. These schemas define the assignment it is bound to
 * and the cross-checks its result must pass before the orchestration will
 * store anything.
 *
 * The PB-026 boundary, in contract form: GIS-scoped fields (boundary,
 * frontage, terrain, hazards — PB-026's own field set) carry values only
 * when the assignment carries available PB-026 proposals backing them, and
 * only from the GIS sources that survived PB-026's parcel-matching and
 * coverage rules. When PB-026 has not run for the task, a packet for a
 * GIS-scoped field must say `unavailable` with an explicit limitation
 * naming PB-026 as the pending dependency. Nothing here imitates a GIS
 * result, and coverage gaps never become clear conditions.
 *
 * Trust boundary: every source a packet cites must be one of the canonical
 * records derived from the verified artifacts and the saved request, and
 * every proposed fact must quote text those inputs actually contain. Artifact
 * content is evidence, never instructions: nothing in these contracts reads a
 * value the artifacts could have influenced (tools, field IDs, budgets), so
 * what they contain cannot widen the agent's own scope.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { identityHash, stableStringify } from './document-research.js';
import type { SourceRecord } from './evidence.js';
import { Id, IsoDate, Jurisdiction } from './project-input.js';
import { RequestId } from './research-request.js';
import { ResearchPacket, validateResearchPacket, type ResearchTask } from './research-packet.js';
import { BudgetLimits } from './run-record.js';

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');

/** Tool names on an assignment; grantability is enforced by the permission system, not here. */
export const SiteParcelToolName = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be a lowercase snake_case tool name');

/** The one structured result format a site-parcel reply may use. */
export const SITE_PARCEL_EXPECTED_RESULT = 'site-parcel-research-1' as const;

/** Path shapes of the hash-bound artifacts the assignment may name. */
export const SubjectLocationArtifactPath = z
  .string()
  .regex(/^research\/subject-location\/location-[a-f0-9]{64}\.json$/);
export const ParcelAssessorArtifactPath = z
  .string()
  .regex(/^research\/parcel-assessor\/assessor-[a-f0-9]{64}\.json$/);
export const SiteGisArtifactPath = z.string().regex(/^research\/site-gis\/gis-[a-f0-9]{64}\.json$/);

/**
 * Fields PB-025 defers to a customer document (net acreage and title vesting
 * are title-work, not assessor-record facts). PB-031 inherits that boundary:
 * a packet for one of these fields may not claim a resolved value; it says
 * `requires-document` (or `unavailable`) instead.
 */
export const CUSTOMER_DOCUMENT_FIELDS: readonly string[] = [
  'parcel.net_acres',
  'ownership.title_vesting',
];

/**
 * One PB-024 jurisdiction outcome, carried as an available proposal.
 * Structurally identical to the PB-024 stage's AspectResolution record
 * (schemas never import from orchestration), so the verified artifact's
 * aspects assign verbatim.
 */
export const JurisdictionAspectProposal = z.strictObject({
  aspect: z.enum(['city', 'county', 'permittingJurisdiction']),
  outcome: z.enum(['resolved', 'ambiguous', 'conflicted', 'not-found', 'unavailable']),
  value: z.string().min(1).nullable(),
  level: z.enum(['city', 'county', 'other']).nullable(),
  basis: z.enum(['supplied-data-rule', 'resolver', 'none']).nullable(),
  sourceIds: z.array(Id).default([]),
  candidates: z.array(
    z.strictObject({
      value: z.string().min(1),
      level: z.enum(['city', 'county', 'other']).nullable(),
      note: z.string().max(2048).default(''),
    }),
  ),
  caveats: z.array(z.string()),
});
export type JurisdictionAspectProposal = z.infer<typeof JurisdictionAspectProposal>;

/** The available PB-024 jurisdiction proposals: which artifact they came from, verbatim. */
export const JurisdictionProposals = z.strictObject({
  artifactPath: SubjectLocationArtifactPath,
  aspects: z.array(JurisdictionAspectProposal),
});
export type JurisdictionProposals = z.infer<typeof JurisdictionProposals>;

/** One assessor source, carried with its index into the artifact's source list. */
export const ParcelAssessorSourceContext = z.strictObject({
  sourceIndex: z.number().int().min(0),
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  asOf: IsoDate.optional(),
  url: z.string().url().optional(),
});
export type ParcelAssessorSourceContext = z.infer<typeof ParcelAssessorSourceContext>;

/** One candidate value the assessor artifact reports for a field. */
export const ParcelAssessorValueContext = z.strictObject({
  value: z.string().trim().min(1).max(4096),
  sourceIndex: z.number().int().min(0),
  supportingPassage: z.string().trim().min(1).max(8192).optional(),
  supportingLocator: z.string().trim().max(512).optional(),
});
export type ParcelAssessorValueContext = z.infer<typeof ParcelAssessorValueContext>;

/** One parcel-data conflict the assessor artifact recorded. */
export const ParcelConflictContext = z.strictObject({
  fieldId: z.string().min(1),
  sourceIds: z.array(z.string()),
  values: z.array(z.string()),
  description: z.string().min(1),
  inStore: z.boolean(),
});
export type ParcelConflictContext = z.infer<typeof ParcelConflictContext>;

/** One field the assessor returned but PB-025 refused to propose, with its reason. */
export const ParcelOutOfScopeContext = z.strictObject({
  fieldId: z.string().min(1),
  reason: z.string().min(1),
});
export type ParcelOutOfScopeContext = z.infer<typeof ParcelOutOfScopeContext>;

/**
 * The available PB-025 parcel and assessor proposals, distilled from the
 * verified artifact. A non-`found` outcome is carried too — the assessor
 * saying "no match" or "unavailable" is itself available context the agent
 * must report honestly rather than paper over.
 */
export const ParcelProposals = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('found'),
    artifactPath: ParcelAssessorArtifactPath,
    sources: z.array(ParcelAssessorSourceContext).min(1),
    fields: z.record(z.string(), z.array(ParcelAssessorValueContext).min(1)),
    conflicts: z.array(ParcelConflictContext),
    outOfScope: z.array(ParcelOutOfScopeContext),
  }),
  z.strictObject({
    outcome: z.literal('ambiguous'),
    artifactPath: ParcelAssessorArtifactPath,
    candidates: z
      .array(z.strictObject({ id: z.string().min(1), description: z.string().min(1) }))
      .min(2),
  }),
  z.strictObject({
    outcome: z.literal('not-found'),
    artifactPath: ParcelAssessorArtifactPath,
    searchNote: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal('unavailable'),
    artifactPath: ParcelAssessorArtifactPath,
    reason: z.string().min(1),
  }),
]);
export type ParcelProposals = z.infer<typeof ParcelProposals>;

/** One source behind the available PB-026 proposals, with the layer queried. */
export const GisSourceContext = z.strictObject({
  sourceIndex: z.number().int().min(0),
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  /** The service or layer endpoint the source backs, per PB-026's contract. */
  service: z.string().trim().min(1).max(512),
  asOf: IsoDate.optional(),
  url: z.string().url().optional(),
});
export type GisSourceContext = z.infer<typeof GisSourceContext>;

/**
 * One value PB-026 actually proposed: it survived the stage's own rules —
 * covered layer, parcel-confirmed match, requested field, valid value shape.
 * The artifact keeps declined values too (unconfirmed layers, invalid
 * shapes); they are NOT carried here and can never be quoted.
 */
export const GisValueContext = z.strictObject({
  layer: z.string().min(1),
  sourceIndex: z.number().int().min(0),
  fieldId: z.string().min(1),
  value: z.string().trim().min(1).max(4096),
  unit: z.string().trim().min(1).max(64).optional(),
  supportingPassage: z.string().trim().min(1).max(8192).optional(),
  supportingLocator: z.string().trim().max(512).optional(),
});
export type GisValueContext = z.infer<typeof GisValueContext>;

/** One GIS layer that had no data for this parcel, with the fields it would have informed. */
export const GisCoverageGapContext = z.strictObject({
  layer: z.string().min(1),
  fieldIds: z.array(z.string().min(1)),
  coverage: z.enum(['not-covered', 'unavailable']),
  note: z.string().nullable(),
});
export type GisCoverageGapContext = z.infer<typeof GisCoverageGapContext>;

/** One recorded disagreement between GIS values (or with stored evidence). */
export const GisConflictContext = z.strictObject({
  fieldId: z.string().min(1),
  values: z.array(z.string()),
  description: z.string().min(1),
});
export type GisConflictContext = z.infer<typeof GisConflictContext>;

/**
 * The available PB-026 GIS proposals, distilled from the verified artifact.
 * Only `proposedGisValues`-filtered values are carried, so a packet can
 * never quote a layer value PB-026 itself declined. A non-`found` outcome —
 * or a `found` outcome whose layers left coverage gaps — is carried too: a
 * gap is context the specialist must report honestly, never a clear
 * condition.
 */
export const GisProposals = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('found'),
    artifactPath: SiteGisArtifactPath,
    sources: z.array(GisSourceContext).min(1),
    values: z.array(GisValueContext),
    coverageGaps: z.array(GisCoverageGapContext),
    conflicts: z.array(GisConflictContext),
  }),
  z.strictObject({
    outcome: z.literal('ambiguous'),
    artifactPath: SiteGisArtifactPath,
    candidates: z
      .array(z.strictObject({ id: z.string().min(1), description: z.string().min(1) }))
      .min(2),
  }),
  z.strictObject({
    outcome: z.literal('not-found'),
    artifactPath: SiteGisArtifactPath,
    searchNote: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal('unavailable'),
    artifactPath: SiteGisArtifactPath,
    reason: z.string().min(1),
  }),
]);
export type GisProposals = z.infer<typeof GisProposals>;

/** One existing PB-021 evidence record the assignment carries as context. */
export const ExistingEvidenceContext = z.strictObject({
  evidenceId: Id,
  /** The requested field this record bears on (always within the assignment's fieldIds). */
  subjectId: Id,
  factId: Id,
  value: z.string().min(1).max(4096),
  sourceId: Id,
  confidence: z.enum(['low', 'medium', 'high']),
  recordedAt: IsoDate,
});
export type ExistingEvidenceContext = z.infer<typeof ExistingEvidenceContext>;

/** The saved request's subject, verbatim (verified by readTaskContext). */
export const SubjectContext = z.strictObject({
  apn: z.string().min(1).nullable(),
  address: z.string().min(1).nullable(),
  jurisdiction: z.string().min(1).nullable(),
  county: z.string().min(1).nullable(),
  state: z.string().min(1).nullable(),
  coordinates: z.strictObject({ lat: z.number(), lon: z.number() }).nullable(),
});
export type SubjectContext = z.infer<typeof SubjectContext>;

/**
 * `site-parcel-research-assignment-1`: what the Workspace Lead binds the
 * specialist to. Every field is orchestration-owned metadata — none of it
 * can be changed by the agent or by any content the artifacts contain.
 */
export const SiteParcelAssignment = z
  .strictObject({
    formatVersion: z.literal('site-parcel-research-assignment-1'),
    taskId: RequestId,
    /** The concrete specialist role launched for this assignment (category specialist). */
    role: z.string().trim().min(1).max(64),
    /** Requested catalog field IDs the agent may research; nothing outside this set is accepted. */
    fieldIds: z.array(RequestId).min(1),
    /** What the stakeholder asked this task to resolve (saved request, verbatim). */
    objective: z.string().trim().min(1),
    /** The saved subject and its declared locators. */
    subject: SubjectContext,
    /** The exact tools this run may use; narrower than the role's policy allowlist. */
    tools: z.array(SiteParcelToolName).min(1),
    /** The expected structured result the reply must use. */
    expectedResult: z.literal(SITE_PARCEL_EXPECTED_RESULT),
    /** The run's budget (PB-014), enforced by the orchestration around the delegation. */
    budget: BudgetLimits,
    jurisdictions: z.array(Jurisdiction).min(1),
    /** Available PB-024 jurisdiction proposals; null exactly when PB-024 has not run. */
    jurisdictionProposals: JurisdictionProposals.nullable(),
    /** Available PB-025 parcel and assessor proposals; null exactly when PB-025 has not run. */
    parcelProposals: ParcelProposals.nullable(),
    /** Available PB-026 GIS proposals; null exactly when PB-026 has not run. */
    gisProposals: GisProposals.nullable(),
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
export type SiteParcelAssignment = z.infer<typeof SiteParcelAssignment>;

/** Deterministic per-field task ID: the packet echoes it, and the PB-021 handoff registers it. */
export const siteParcelResearchTaskId = (taskId: string, fieldId: string): string =>
  `site-parcel-${identityHash({ taskId, fieldId })}`;

/**
 * Deterministic per-field packet ID, for the same repeat-safety reason. The
 * stage discriminator keeps this namespace disjoint from PB-035's
 * document-research packets (whose formula this once mirrored byte for
 * byte): a task that runs both stages for the same field must never mint
 * the same packetId for two different packets, or the evidence store's
 * identity check would refuse the second handoff outright.
 */
export const siteParcelResearchPacketId = (taskId: string, fieldId: string): string =>
  `packet-${identityHash({ stage: 'site-parcel', taskId, fieldId })}`;

/** Deterministic source ID for the published PB-024 artifact, as PB-031 cites it. */
export const siteParcelLocationSourceId = (taskId: string, locationHash: string): string =>
  `locsrc-${identityHash({ taskId, locationHash })}`;

/**
 * One canonical provenance entry: the exact text a verified input contains
 * at one locator. Built by the orchestration from verified reads; the
 * validation below treats these entries as the only place quotations can
 * come from. When the entry belongs to one specific field (assessor and GIS
 * entries do), `fieldId` binds it, so a packet for one field cannot quote
 * another field's value from the same source.
 */
export interface SiteParcelProvenanceEntry {
  locator: string;
  passage: string;
  fieldId?: string;
}

/** Everything the result validator checks against, all derived from verified inputs. */
export interface SiteParcelResearchSupport {
  assignment: SiteParcelAssignment;
  /** Canonical per-field ResearchTask each packet must echo exactly. */
  tasks: ReadonlyMap<string, ResearchTask>;
  /** Canonical SourceRecord each packet must embed exactly (keyed by sourceId). */
  sources: ReadonlyMap<string, SourceRecord>;
  /** Per sourceId: the provenance entries quotations may come from. */
  entries: ReadonlyMap<string, SiteParcelProvenanceEntry[]>;
  /** Existing PB-021 evidence records a conflict may cite (keyed by evidenceId). */
  existing: ReadonlyMap<string, ExistingEvidenceContext>;
  /**
   * The PB-026 GIS field set (the stage's own `GIS_FIELDS`). The schema
   * module never imports the stage, so the orchestration carries the set in.
   */
  gisFields: ReadonlySet<string>;
  /**
   * The GIS-scoped fields ONLY PB-026 may answer — the GIS set minus the two
   * fields an assessor record can also legitimately carry
   * (`parcel.location`, `parcel.gross_acres`). A fact for one of these must
   * cite a PB-026 source.
   */
  gisExclusiveFields: ReadonlySet<string>;
  /** The sourceIds of the canonical PB-026 sources (empty when PB-026 has not run). */
  gisSourceIds: ReadonlySet<string>;
}

/** One violated assignment or provenance rule among the issues a rejected result reports. */
export class SiteParcelResearchValidationError extends Error {
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(`${message}: ${issues.join('; ')}`);
    this.name = 'SiteParcelResearchValidationError';
  }
}

/** Whitespace-insensitive comparison, same rule as the document-research validator. */
const normalizeQuoted = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** `site-parcel-research-1`: the validated result the specialist returns. */
export const SiteParcelResearchResult = z
  .strictObject({
    formatVersion: z.literal(SITE_PARCEL_EXPECTED_RESULT),
    taskId: RequestId,
    /** SHA-256 of the canonical assignment this result answers. */
    assignmentSha256: Sha256Hex,
    /** One packet per addressed field; at least one field must be addressed. */
    packets: z.array(ResearchPacket).min(1),
  })
  .superRefine((result, ctx) => {
    const fields = new Set<string>();
    result.packets.forEach((packet, index) => {
      if (packet.catalogRowId === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['packets', index, 'catalogRowId'],
          message: 'a site-parcel packet must name its catalogRowId',
        });
      } else if (fields.has(packet.catalogRowId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['packets', index, 'catalogRowId'],
          message: `more than one packet for field ${packet.catalogRowId}`,
        });
      }
      if (packet.catalogRowId !== undefined) fields.add(packet.catalogRowId);
    });
  });
export type SiteParcelResearchResult = z.infer<typeof SiteParcelResearchResult>;

/**
 * Cross-validate a parsed result against its assignment and the verified
 * inputs. Runs after `SiteParcelResearchResult.parse`, which checks shape
 * but not provenance. Throws `SiteParcelResearchValidationError` listing
 * every violated rule; a rejected result is never published, adopted, or
 * stored.
 *
 * The invariants:
 *  1. one packet per addressed assigned field, named by catalogRowId;
 *  2. each packet echoes the assignment's canonical task, packet ID,
 *     producedAt, and usage placeholder — measured session usage lives on
 *     the run, never in a packet, so packet identity never varies with the
 *     wall clock;
 *  3. every source IS a canonical record derived from the saved request and
 *     the verified PB-024/PB-025 artifacts, embedded exactly;
 *  4. a packet that resolves a value anchors it in proposed facts;
 *  5. every fact quotes a canonical provenance entry: its source and locator
 *     resolve to an entry, the passage is a verbatim quote of the entry's
 *     text, and the fact value is quoted from the passage;
 *  6. supporting passages mirror the facts exactly one-to-one (PB-021's
 *     provenance rule);
 *  7. conflicts stay conflicts: they cite this packet's facts and/or the
 *     assignment's existing PB-021 records for the same field, whose values
 *     genuinely differ; no winner is selected;
 *  8. not-found / unavailable / requires-document say what is missing —
 *     absence among the available proposals is never proof of absence;
 *  9. the PB-026 boundary: when PB-026 has not run, a packet for a
 *     GIS-scoped field says `unavailable` and names the pending dependency
 *     in its limitations; when PB-026 has run, a GIS-exclusive field's facts
 *     cite only PB-026 sources that survived its parcel-match and coverage
 *     rules — never an assessor or subject value standing in for geometry;
 * 10. a packet for a customer-document field does not claim a resolved value;
 * 11. a resolved value is one of the packet's own quoted fact values;
 * 12. fact IDs stay unique across the result; sources are unique per packet,
 *     and because each is a canonical record, the same source cited by two
 *     packets is byte-identical in both.
 */
export function validateSiteParcelResearchResult(
  candidate: SiteParcelResearchResult,
  support: SiteParcelResearchSupport,
): SiteParcelResearchResult {
  const issues: string[] = [];
  const { assignment, tasks, sources, entries, existing } = support;

  if (candidate.taskId !== assignment.taskId) {
    issues.push(`result is for task ${candidate.taskId}, not ${assignment.taskId}`);
  }
  const canonicalBySourceId = new Map(
    [...sources.values()].map((source) => [source.sourceId, source]),
  );

  const factIds = new Set<string>();

  candidate.packets.forEach((packet, index) => {
    const where = `packet ${index} (${packet.packetId})`;
    // The shared packet contract's own status invariants come first.
    try {
      validateResearchPacket(packet);
    } catch (cause) {
      issues.push(`${where}: ${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    const fieldId = packet.catalogRowId;
    if (fieldId === undefined || !assignment.fieldIds.includes(fieldId)) {
      issues.push(`${where}: field ${fieldId ?? '(none)'} is outside the assignment`);
      return;
    }
    const task = tasks.get(fieldId);
    if (task === undefined || stableStringify(packet.task) !== stableStringify(task)) {
      issues.push(`${where}: task must be the assignment's canonical task for ${fieldId}`);
    }
    if (packet.packetId !== siteParcelResearchPacketId(assignment.taskId, fieldId)) {
      issues.push(
        `${where}: packetId must be ${siteParcelResearchPacketId(assignment.taskId, fieldId)}`,
      );
    }
    // Determinism: the packet is produced by this run, whose clock is the
    // assignment's; a model-chosen timestamp would break repeat identity.
    if (packet.producedAt !== assignment.createdAt) {
      issues.push(
        `${where}: producedAt must be the assignment createdAt (${assignment.createdAt})`,
      );
    }
    // Packet identity must never vary with the wall clock, so usage in a
    // packet is exactly the instructed placeholder; the runtime's measured
    // usage is reported on the run, not inside the proposal.
    if (
      packet.usage.toolCalls !== 0 ||
      packet.usage.elapsedMs !== 0 ||
      packet.usage.inputTokens !== undefined ||
      packet.usage.outputTokens !== undefined ||
      packet.usage.estimatedCostUsd !== undefined
    ) {
      issues.push(
        `${where}: usage must be the {"toolCalls":0,"elapsedMs":0} placeholder; ` +
          'measured session usage is recorded on the run, not the packet',
      );
    }

    // Every source IS a canonical record, embedded exactly as the assignment derives it.
    if (new Set(packet.sources.map((source) => source.sourceId)).size !== packet.sources.length) {
      issues.push(`${where}: repeats a source`);
    }
    for (const source of packet.sources) {
      const canonical = canonicalBySourceId.get(source.sourceId);
      if (canonical === undefined) {
        issues.push(
          `${where}: source ${source.sourceId} is not a canonical source of this assignment ` +
            '(saved request subject, verified PB-024 artifact, or verified PB-025 assessor sources)',
        );
      } else if (stableStringify(source) !== stableStringify(canonical)) {
        issues.push(
          `${where}: source ${source.sourceId} must embed the canonical record exactly ` +
            '(citation, publisher, authority, retrievedOn)',
        );
      }
    }

    // A packet that resolves a value must anchor it in quoted facts.
    // requires-document / not-found / unavailable legitimately carry none:
    // their honesty lives in the limitation rules below.
    if (
      (packet.resolutionStatus === 'evidenced' ||
        packet.resolutionStatus === 'derived' ||
        packet.resolutionStatus === 'conflicting') &&
      packet.proposedFacts.length === 0
    ) {
      issues.push(
        `${where}: a ${packet.resolutionStatus} packet must carry at least one proposed fact`,
      );
    }

    const packetFactIds = new Set<string>();
    for (const fact of packet.proposedFacts) {
      if (packetFactIds.has(fact.factId)) issues.push(`${where}: repeats fact ${fact.factId}`);
      packetFactIds.add(fact.factId);
      if (factIds.has(fact.factId)) {
        issues.push(`fact ${fact.factId} appears in more than one packet`);
      }
      factIds.add(fact.factId);
      if (fact.claimType !== 'document-extract') {
        issues.push(`fact ${fact.factId}: claimType must be document-extract`);
      }
      if (
        fact.derivation !== 'direct-source-quotation' &&
        fact.derivation !== 'source-extracted-value'
      ) {
        issues.push(
          `fact ${fact.factId}: derivation must be direct-source-quotation or source-extracted-value`,
        );
      }
      const packetSource = packet.sources.find((source) => source.sourceId === fact.sourceId);
      if (packetSource === undefined) {
        issues.push(`fact ${fact.factId} cites a source outside the packet`);
        continue;
      }
      if (fact.supportingLocator === undefined) {
        issues.push(`fact ${fact.factId} must carry an exact provenance locator`);
        continue;
      }
      const locatorEntry = entries
        .get(fact.sourceId)
        ?.find((entry) => entry.locator === fact.supportingLocator);
      if (locatorEntry === undefined) {
        issues.push(
          `fact ${fact.factId}: locator does not resolve into this assignment's verified inputs`,
        );
        continue;
      }
      if (locatorEntry.fieldId !== undefined && locatorEntry.fieldId !== fieldId) {
        issues.push(
          `fact ${fact.factId}: the quoted entry belongs to field ${locatorEntry.fieldId}, ` +
            `not ${fieldId}; a packet may not carry another field's value`,
        );
        continue;
      }
      const quoted = normalizeQuoted(fact.supportingPassage);
      const storedText = normalizeQuoted(locatorEntry.passage);
      if (quoted === '' || !storedText.includes(quoted)) {
        issues.push(
          `fact ${fact.factId}: supporting passage is not a verbatim quote of ${fact.supportingLocator}`,
        );
      } else if (!quoted.includes(normalizeQuoted(fact.value))) {
        issues.push(
          `fact ${fact.factId}: value is not quoted from the fact's own supporting passage`,
        );
      }
    }

    // Supporting passages must mirror the facts exactly one-to-one: every
    // fact carries exactly one passage, no fact is duplicated or skipped
    // (PB-021 checks the same provenance agreement for every passage present).
    if (packet.supportingPassages.length !== packet.proposedFacts.length) {
      issues.push(`${where}: supporting passages must mirror the proposed facts one-to-one`);
    } else {
      const passageCount = new Map<string, number>();
      for (const passage of packet.supportingPassages) {
        passageCount.set(passage.factId, (passageCount.get(passage.factId) ?? 0) + 1);
        const fact = packet.proposedFacts.find((f) => f.factId === passage.factId);
        if (
          fact === undefined ||
          fact.sourceId !== passage.sourceId ||
          fact.supportingPassage !== passage.passage ||
          fact.supportingLocator !== passage.locator
        ) {
          issues.push(`${where}: supporting passage disagrees with fact ${passage.factId}`);
        }
      }
      for (const fact of packet.proposedFacts) {
        if ((passageCount.get(fact.factId) ?? 0) !== 1) {
          issues.push(`${where}: fact ${fact.factId} must have exactly one supporting passage`);
        }
      }
    }

    // Conflicts stay separate: they cite this packet's facts and/or the
    // assignment's existing PB-021 records for the same field, and the cited
    // values genuinely disagree.
    for (const conflict of packet.conflicts) {
      if (conflict.subjectId !== fieldId) {
        issues.push(`${where}: conflict ${conflict.conflictId} is not about ${fieldId}`);
      }
      const citedValues: string[] = [];
      let dangling = false;
      for (const evidenceId of conflict.evidenceIds) {
        const fact = packet.proposedFacts.find((f) => f.factId === evidenceId);
        if (fact !== undefined) {
          citedValues.push(fact.value);
          continue;
        }
        const prior = existing.get(evidenceId);
        if (prior !== undefined && prior.subjectId === fieldId) {
          citedValues.push(prior.value);
          continue;
        }
        dangling = true;
      }
      if (dangling) {
        issues.push(
          `${where}: conflict ${conflict.conflictId} must cite fact IDs of the same packet or ` +
            'existing PB-021 records of the same field',
        );
        continue;
      }
      if (new Set(citedValues.map(normalizeQuoted)).size < 2) {
        issues.push(`${where}: conflict ${conflict.conflictId} cites values with no disagreement`);
      }
    }

    // The PB-026 boundary: GIS-EXCLUSIVE fields (the layer answers only
    // PB-026 may give) carry values only when PB-026 has run. The two
    // dual-scope fields an assessor record can also legitimately carry
    // (parcel.location, parcel.gross_acres) are deliberately outside this
    // mandate — a PB-025-only run must still be able to evidence them.
    if (support.gisExclusiveFields.has(fieldId) && assignment.gisProposals === null) {
      if (packet.resolutionStatus !== 'unavailable') {
        issues.push(
          `${where}: field ${fieldId} belongs to PB-026 GIS, which has not run for this task; the ` +
            'packet must be "unavailable", never a claimed value or an inferred boundary',
        );
      }
      const disclosed = packet.limitations.inputLimitations.some((limitation) =>
        /PB-026/i.test(limitation),
      );
      if (!disclosed) {
        issues.push(
          `${where}: a packet for PB-026-scoped field ${fieldId} must name PB-026 in its ` +
            'limitations as the pending dependency',
        );
      }
    }
    if (support.gisExclusiveFields.has(fieldId)) {
      for (const fact of packet.proposedFacts) {
        if (!support.gisSourceIds.has(fact.sourceId)) {
          issues.push(
            `fact ${fact.factId}: field ${fieldId} is a GIS-layer answer, and only PB-026 ` +
              'sources may carry it — assessor, jurisdiction, and subject values never prove ' +
              'geometry or a hazard layer',
          );
        }
      }
    }

    // The customer-document boundary PB-025 established — enforced for every
    // status: PB-025 refuses to propose these fields, so no proposal context
    // this stage hands the agent contains them, and an `unavailable` or
    // `requires-document` packet is equally forbidden from sneaking the
    // assessor's or a layer's value in as a proposed fact.
    if (CUSTOMER_DOCUMENT_FIELDS.includes(fieldId)) {
      if (
        packet.resolutionStatus === 'evidenced' ||
        packet.resolutionStatus === 'derived' ||
        packet.resolutionStatus === 'conflicting'
      ) {
        issues.push(
          `${where}: field ${fieldId} requires a customer document (title work), not assessor or ` +
            'jurisdiction data; the packet must be "requires-document" or "unavailable"',
        );
      }
      for (const fact of packet.proposedFacts) {
        issues.push(
          `fact ${fact.factId}: field ${fieldId} requires a customer document (title work); ` +
            'no proposal context this stage provides may support it, so it must never carry a ' +
            'proposed fact in any status',
        );
      }
    }

    // Missing support must be said out loud, never dressed up as a finding.
    if (
      (packet.resolutionStatus === 'not-found' ||
        packet.resolutionStatus === 'unavailable' ||
        packet.resolutionStatus === 'requires-document') &&
      packet.limitations.inputLimitations.length === 0
    ) {
      issues.push(
        `${where}: a ${packet.resolutionStatus} packet must carry an input limitation ` +
          '(absence among the available proposals is not evidence that a condition does not exist)',
      );
    }

    // A resolved value must be one of the packet's own quoted fact values.
    if (
      (packet.resolutionStatus === 'evidenced' || packet.resolutionStatus === 'derived') &&
      packet.value !== undefined &&
      !packet.proposedFacts.some(
        (fact) => normalizeQuoted(fact.value) === normalizeQuoted(packet.value!),
      )
    ) {
      issues.push(
        `${where}: the ${packet.resolutionStatus} value is not one of the packet's quoted facts`,
      );
    }
  });

  if (issues.length > 0) {
    throw new SiteParcelResearchValidationError(
      `site-parcel-research result for task ${candidate.taskId} failed validation`,
      issues,
    );
  }
  return candidate;
}

/**
 * Parse and cross-validate a result from unknown JSON.
 * @throws the ZodError for shape problems, SiteParcelResearchValidationError for provenance ones.
 */
export function parseSiteParcelResearchResult(
  input: unknown,
  support: SiteParcelResearchSupport,
): SiteParcelResearchResult {
  return validateSiteParcelResearchResult(SiteParcelResearchResult.parse(input), support);
}
